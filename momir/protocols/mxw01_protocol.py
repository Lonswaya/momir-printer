"""MXW01 printer protocol over BLE."""

import asyncio

from PIL import Image

from momir.printer_profiles import PrinterProfile

MXW01_SERVICE_UUID = "0000ae30-0000-1000-8000-00805f9b34fb"
MXW01_CONTROL_UUID = "0000ae01-0000-1000-8000-00805f9b34fb"
MXW01_NOTIFY_UUID = "0000ae02-0000-1000-8000-00805f9b34fb"
MXW01_DATA_UUID = "0000ae03-0000-1000-8000-00805f9b34fb"

MXW01_WIDTH = 384
MXW01_BYTES_PER_LINE = MXW01_WIDTH // 8
MXW01_DATA_CHUNK_LIMIT = 182
MXW01_DATA_CHUNK_DELAY = 0.025
MXW01_RESPONSE_TIMEOUT = 5.0

CMD_GET_STATUS = 0xA1
CMD_SET_INTENSITY = 0xA2
CMD_PRINT_REQUEST = 0xA9
CMD_PRINT_COMPLETE = 0xAA
CMD_FLUSH_DATA = 0xAD

PROFILE_MXW01 = PrinterProfile(
    name="MXW01",
    print_width=384,
    init_commands=b"",
    finalize_commands=b"",
    protocol="mxw01",
)
DEVICE_NAMES = ("MXW01",)


def crc8(data: bytes) -> int:
    """Return the MXW01 CRC-8 checksum (polynomial 0x07, initial value 0)."""
    crc = 0
    for byte in data:
        crc ^= byte
        for _ in range(8):
            if crc & 0x80:
                crc = ((crc << 1) ^ 0x07) & 0xFF
            else:
                crc = (crc << 1) & 0xFF
    return crc


def build_control_packet(command: int, payload: bytes) -> bytes:
    """Build an MXW01 control packet; the checksum covers the payload only."""
    if not 0 <= command <= 0xFF:
        raise ValueError("command must fit in one byte")
    if len(payload) > 0xFFFF:
        raise ValueError("payload exceeds the MXW01 packet length limit")
    return (
        b"\x22\x21"
        + bytes((command, 0x00))
        + len(payload).to_bytes(2, "little")
        + payload
        + bytes((crc8(payload), 0xFF))
    )


def parse_notification(data: bytes) -> tuple[int, bytes] | None:
    """Parse an MXW01 reply, which may omit the command packet trailer."""
    if len(data) < 6 or data[:2] != b"\x22\x21":
        return None
    payload_length = int.from_bytes(data[4:6], "little")
    payload_end = 6 + payload_length
    if len(data) < payload_end:
        return None
    return data[2], data[6:payload_end]


def encode_image(img: Image.Image) -> tuple[bytes, int]:
    """Encode a 384-dot monochrome image, packing leftmost pixels into LSBs."""
    if img.width != MXW01_WIDTH:
        raise ValueError(f"MXW01 images must be {MXW01_WIDTH} pixels wide")
    if img.height < 1:
        raise ValueError("MXW01 images must contain at least one row")
    if img.height > 0xFFFF:
        raise ValueError("MXW01 images cannot exceed 65535 rows")

    monochrome = img if img.mode == "1" else img.convert("1")
    raster = bytearray()
    for y in range(monochrome.height):
        for byte_index in range(MXW01_BYTES_PER_LINE):
            value = 0
            for bit_index in range(8):
                if monochrome.getpixel((byte_index * 8 + bit_index, y)) == 0:
                    value |= 1 << bit_index
            raster.append(value)

    return bytes(raster), img.height


class MXW01Protocol:
    """Implements the MXW01 command and raster transfer protocol over Bleak."""

    supports_raw_commands = False

    @classmethod
    def detect_profile(cls, device_name: str | None) -> PrinterProfile | None:
        if device_name and "MXW01" in device_name.upper():
            return PROFILE_MXW01
        return None

    @classmethod
    def get_device_names(cls) -> tuple[str, ...]:
        return DEVICE_NAMES

    def __init__(self, client):
        self._client = client
        self._pending_responses: dict[int, asyncio.Future[bytes]] = {}
        self._print_complete = asyncio.Event()
        self._notifications_started = False

    async def start(self) -> None:
        await self.start_notifications()

    async def stop(self) -> None:
        await self.stop_notifications()

    async def send_raw_commands(self, commands: bytes) -> None:
        raise NotImplementedError("MXW01 does not support raw command sending")

    async def start_notifications(self) -> None:
        await self._client.start_notify(MXW01_NOTIFY_UUID, self._handle_notification)
        self._notifications_started = True

    async def stop_notifications(self) -> None:
        if self._notifications_started:
            self._notifications_started = False
            await self._client.stop_notify(MXW01_NOTIFY_UUID)

    def _handle_notification(self, _sender, data: bytearray) -> None:
        parsed = parse_notification(bytes(data))
        if parsed is None:
            return

        command, payload = parsed
        if command == CMD_PRINT_COMPLETE:
            self._print_complete.set()

        future = self._pending_responses.get(command)
        if future is not None and not future.done():
            future.set_result(payload)

    async def _send_control(
        self,
        command: int,
        payload: bytes,
        *,
        response_command: int | None = None,
        timeout: float = MXW01_RESPONSE_TIMEOUT,
    ) -> bytes | None:
        future: asyncio.Future[bytes] | None = None
        if response_command is not None:
            if response_command in self._pending_responses:
                raise RuntimeError(
                    f"Already waiting for MXW01 response 0x{response_command:02x}"
                )
            future = asyncio.get_running_loop().create_future()
            self._pending_responses[response_command] = future

        try:
            packet = build_control_packet(command, payload)
            await self._client.write_gatt_char(
                MXW01_CONTROL_UUID, packet, response=False
            )
            if future is None:
                return None
            return await asyncio.wait_for(future, timeout)
        finally:
            if future is not None and response_command is not None:
                self._pending_responses.pop(response_command, None)

    def _data_chunk_size(self) -> int:
        services = getattr(self._client, "services", None)
        if services is None:
            return 20

        for service in services:
            if service.uuid.lower() != MXW01_SERVICE_UUID:
                continue
            for characteristic in service.characteristics:
                if characteristic.uuid.lower() == MXW01_DATA_UUID:
                    size = getattr(
                        characteristic, "max_write_without_response_size", 20
                    )
                    if callable(size):
                        size = size()
                    return max(1, min(int(size), MXW01_DATA_CHUNK_LIMIT))
        raise RuntimeError(f"MXW01 data characteristic {MXW01_DATA_UUID} was not found")

    async def _send_image_data(self, data: bytes) -> None:
        chunk_size = self._data_chunk_size()
        for offset in range(0, len(data), chunk_size):
            await self._client.write_gatt_char(
                MXW01_DATA_UUID,
                data[offset:offset + chunk_size],
                response=False,
            )
            await asyncio.sleep(MXW01_DATA_CHUNK_DELAY)

    async def print_image(self, img: Image.Image, intensity: int = 0x5D) -> None:
        data, line_count = encode_image(img)
        await self._send_control(CMD_SET_INTENSITY, bytes((intensity,)))
        await asyncio.sleep(0.05)

        status = await self._send_control(
            CMD_GET_STATUS,
            b"\x00",
            response_command=CMD_GET_STATUS,
        )
        if status is None:
            raise RuntimeError("MXW01 did not return a printer status")
        if len(status) < 8:
            raise RuntimeError(
                f"MXW01 returned a short status payload ({len(status)} bytes)"
            )
        if status[6] != 0:
            error_code = status[7]
            raise RuntimeError(f"MXW01 reports printer error {error_code}")

        self._print_complete.clear()
        ack = await self._send_control(
            CMD_PRINT_REQUEST,
            line_count.to_bytes(2, "little") + b"\x30\x00",
            response_command=CMD_PRINT_REQUEST,
        )
        if not ack or ack[0] != 0:
            raise RuntimeError("MXW01 rejected the print request")

        await self._send_image_data(data)
        await self._send_control(CMD_FLUSH_DATA, b"\x00")
        try:
            timeout = 30.0 + line_count * 0.1
            await asyncio.wait_for(self._print_complete.wait(), timeout)
        except asyncio.TimeoutError as exc:
            raise TimeoutError("MXW01 did not report print completion") from exc
