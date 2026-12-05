from PIL import Image

from momir.ble_printer import BLEPrinter, DEVICE_NAMES, PrinterState
from momir.protocols import DEFAULT_PROFILE, detect_profile
from momir.protocols.mxw01_protocol import (
    CMD_FLUSH_DATA,
    CMD_GET_STATUS,
    CMD_PRINT_COMPLETE,
    CMD_PRINT_REQUEST,
    MXW01_CONTROL_UUID,
    MXW01_DATA_UUID,
    MXW01_NOTIFY_UUID,
    MXW01_SERVICE_UUID,
    MXW01Protocol,
    PROFILE_MXW01,
    build_control_packet,
    crc8,
    encode_image,
    parse_notification,
)
from momir.protocols.phomemo_protocol import (
    PROFILE_M02,
    PROFILE_M02S,
    PROFILE_M04S,
)


def _notification(command: int, payload: bytes = b"") -> bytes:
    return (
        b"\x22\x21"
        + bytes((command, 0x03))
        + len(payload).to_bytes(2, "little")
        + payload
    )


def test_build_control_packet_uses_payload_crc():
    assert crc8(b"\x5d") == 0x94
    assert build_control_packet(0xA2, b"\x5d") == bytes.fromhex(
        "22 21 a2 00 01 00 5d 94 ff"
    )


def test_parse_notification_accepts_replies_without_a_trailer():
    assert parse_notification(_notification(CMD_PRINT_REQUEST, b"\x00")) == (
        CMD_PRINT_REQUEST,
        b"\x00",
    )
    assert parse_notification(
        _notification(CMD_PRINT_REQUEST, b"\x00") + b"\xff"
    ) == (CMD_PRINT_REQUEST, b"\x00")
    assert parse_notification(b"\x00\x00") is None
    assert parse_notification(b"\x22\x21\xa9\x03\x02\x00\x00") is None


def test_encode_image_uses_lsb_first_and_minimum_raster_size():
    image = Image.new("1", (384, 1), 1)
    image.putpixel((0, 0), 0)

    data, lines = encode_image(image)

    assert lines == 1
    assert len(data) == 48
    assert data[0] == 0x01
    assert data[1:] == bytes(47)


def test_detect_profile_selects_mxw01():
    assert detect_profile("MXW01") is PROFILE_MXW01
    assert PROFILE_MXW01.print_width == 384
    assert PROFILE_MXW01.protocol == "mxw01"


def test_protocols_detect_profiles_and_aggregate_supported_device_names():
    assert detect_profile("M04AS") is PROFILE_M04S
    assert detect_profile("M02 Pro") is PROFILE_M02S
    assert detect_profile("M02") is PROFILE_M02
    assert detect_profile(None) is DEFAULT_PROFILE
    assert set(DEVICE_NAMES) == {
        "M04S",
        "M04AS",
        "M02S",
        "M02 Pro",
        "M02",
        "T02",
        "Mr.in_",
        "MXW01",
    }


async def test_mxw01_protocol_uses_control_notify_and_data_channels(monkeypatch):
    async def no_sleep(_delay):
        return None

    monkeypatch.setattr("momir.protocols.mxw01_protocol.asyncio.sleep", no_sleep)

    class Characteristic:
        uuid = MXW01_DATA_UUID
        max_write_without_response_size = 180

    class Service:
        uuid = MXW01_SERVICE_UUID
        characteristics = [Characteristic()]

    class Client:
        services = [Service()]

        def __init__(self):
            self.writes = []
            self.notify_callback = None

        async def start_notify(self, characteristic, callback):
            assert characteristic == MXW01_NOTIFY_UUID
            self.notify_callback = callback

        async def stop_notify(self, characteristic):
            assert characteristic == MXW01_NOTIFY_UUID

        async def write_gatt_char(self, characteristic, data, response):
            assert response is False
            self.writes.append((characteristic, bytes(data)))
            if characteristic != MXW01_CONTROL_UUID:
                return

            command = data[2]
            if command == CMD_GET_STATUS:
                status = bytearray(13)
                self.notify_callback(None, _notification(command, status))
            elif command == CMD_PRINT_REQUEST:
                self.notify_callback(None, _notification(command, b"\x00"))
            elif command == CMD_FLUSH_DATA:
                self.notify_callback(None, _notification(CMD_PRINT_COMPLETE))

    client = Client()
    protocol = MXW01Protocol(client)
    await protocol.start_notifications()

    image = Image.new("1", (384, 90), 1)
    image.putpixel((0, 0), 0)
    await protocol.print_image(image)

    data_writes = [
        payload for characteristic, payload in client.writes
        if characteristic == MXW01_DATA_UUID
    ]
    assert data_writes
    assert all(len(payload) <= 180 for payload in data_writes)
    assert b"".join(data_writes)[:1] == b"\x01"
    assert any(
        characteristic == MXW01_CONTROL_UUID and payload[2] == CMD_PRINT_REQUEST
        for characteristic, payload in client.writes
    )
    await protocol.stop_notifications()


async def test_ble_printer_dispatches_mxw01_to_separate_protocol():
    class Protocol:
        def __init__(self):
            self.images = []

        async def print_image(self, image):
            self.images.append(image.copy())

    printer = BLEPrinter()
    printer._state = PrinterState.READY
    printer._profile = PROFILE_MXW01
    printer._protocol = Protocol()
    image = Image.new("1", (384, 10), 1)

    assert await printer.print_image(image)
    assert printer.state == PrinterState.READY
    assert printer._protocol.images[0].size == (384, 10)


async def test_ble_printer_starts_and_stops_mxw01_through_shared_protocol_lifecycle(
    monkeypatch,
):
    class Device:
        address = "AA:BB:CC:DD:EE:FF"
        name = "MXW01"

    device = Device()

    class Scanner:
        @staticmethod
        async def discover(timeout):
            return [device]

    class Client:
        def __init__(self, _address, disconnected_callback):
            self.disconnected_callback = disconnected_callback
            self.is_connected = False
            self.started_notifications = []
            self.stopped_notifications = []

        async def connect(self):
            self.is_connected = True

        async def disconnect(self):
            self.is_connected = False

        async def start_notify(self, characteristic, callback):
            self.started_notifications.append((characteristic, callback))

        async def stop_notify(self, characteristic):
            self.stopped_notifications.append(characteristic)

    clients = []

    def create_client(*args, **kwargs):
        client = Client(*args, **kwargs)
        clients.append(client)
        return client

    monkeypatch.setattr("momir.ble_printer.BleakScanner", Scanner)
    monkeypatch.setattr("momir.ble_printer.BleakClient", create_client)

    printer = BLEPrinter()
    assert await printer.connect()
    assert isinstance(printer._protocol, MXW01Protocol)
    assert clients[0].started_notifications[0][0] == MXW01_NOTIFY_UUID
    assert not await printer.send_raw_commands(b"unsupported")

    await printer.disconnect()
    assert clients[0].stopped_notifications == [MXW01_NOTIFY_UUID]
