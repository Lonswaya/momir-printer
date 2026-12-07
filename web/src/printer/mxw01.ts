import { canvasToPackedBytes } from '../renderer';
import type { GattCharacteristic, GattServer } from './gatt';
import type { PrinterProfile, PrinterProtocol } from './profile-types';

export const MXW01_SERVICE_UUID = '0000ae30-0000-1000-8000-00805f9b34fb';
export const MXW01_CONTROL_UUID = '0000ae01-0000-1000-8000-00805f9b34fb';
export const MXW01_NOTIFY_UUID = '0000ae02-0000-1000-8000-00805f9b34fb';
export const MXW01_DATA_UUID = '0000ae03-0000-1000-8000-00805f9b34fb';
export const MXW01_WIDTH = 384;

const DATA_CHUNK_SIZE = MXW01_WIDTH / 8;
const DATA_CHUNK_DELAY = 50;
const RESPONSE_TIMEOUT = 5000;
const CMD_GET_STATUS = 0xa1;
const CMD_SET_INTENSITY = 0xa2;
const CMD_PRINT_REQUEST = 0xa9;
const CMD_PRINT_COMPLETE = 0xaa;
const CMD_FLUSH_DATA = 0xad;

interface PendingResponse {
  resolve(value: Uint8Array): void;
  reject(error: Error): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function crc8(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

function buildControlPacket(command: number, payload: Uint8Array): Uint8Array {
  const packet = new Uint8Array(payload.length + 8);
  packet.set([0x22, 0x21, command, 0x00, payload.length & 0xff, (payload.length >> 8) & 0xff]);
  packet.set(payload, 6);
  packet[6 + payload.length] = crc8(payload);
  packet[7 + payload.length] = 0xff;
  return packet;
}

function parseNotification(data: Uint8Array): { command: number; payload: Uint8Array } | null {
  if (data.length < 6 || data[0] !== 0x22 || data[1] !== 0x21) return null;
  const payloadLength = data[4]! | (data[5]! << 8);
  const payloadEnd = 6 + payloadLength;
  if (data.length < payloadEnd) return null;
  return { command: data[2]!, payload: data.slice(6, payloadEnd) };
}

export class MXW01Protocol implements PrinterProtocol {
  static readonly profiles = {
    MXW01: {
      family: 'MXW01',
      printWidth: MXW01_WIDTH,
      initCommands: new Uint8Array(),
      finishCommands: new Uint8Array(),
      sendProfile: null,
    },
  } satisfies Record<string, PrinterProfile>;

  static readonly deviceNamePrefixes = ['MXW01'] as const;
  static readonly optionalServices = [MXW01_SERVICE_UUID] as const;

  static detectProfile(deviceName: string): PrinterProfile | null {
    return deviceName.toUpperCase().includes('MXW01')
      ? this.profiles.MXW01
      : null;
  }

  static createProtocol(profile: PrinterProfile): MXW01Protocol {
    return new MXW01Protocol(profile);
  }

  private control: GattCharacteristic | null = null;
  private notifications: GattCharacteristic | null = null;
  private imageData: GattCharacteristic | null = null;
  private readonly pendingResponses = new Map<number, PendingResponse>();
  private printCompleteReceived = false;
  private printCompleteWaiter: { resolve(): void; reject(error: Error): void } | null = null;
  private notificationsStarted = false;

  constructor(readonly profile: PrinterProfile) {}

  async connect(server: GattServer): Promise<void> {
    const service = await server.getPrimaryService(MXW01_SERVICE_UUID);
    const control = await service.getCharacteristic(MXW01_CONTROL_UUID);
    const notifications = await service.getCharacteristic(MXW01_NOTIFY_UUID);
    const imageData = await service.getCharacteristic(MXW01_DATA_UUID);
    if (!control.properties.writeWithoutResponse
      || !notifications.properties.notify
      || !imageData.properties.writeWithoutResponse) {
      throw new Error('MXW01 is missing a required BLE characteristic property');
    }

    this.control = control;
    this.notifications = notifications;
    this.imageData = imageData;
    await this.start();
  }

  private readonly handleNotification = (event: Event): void => {
    const target = event.target as GattCharacteristic;
    const value = target.value;
    if (!value) return;
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const notification = parseNotification(bytes);
    if (!notification) return;

    if (notification.command === CMD_PRINT_COMPLETE) {
      this.printCompleteReceived = true;
      this.printCompleteWaiter?.resolve();
    }

    this.pendingResponses.get(notification.command)?.resolve(notification.payload);
  };

  async start(): Promise<void> {
    const notifications = this.notifications;
    if (!notifications) throw new Error('MXW01 notifications are not connected');
    notifications.addEventListener('characteristicvaluechanged', this.handleNotification);
    try {
      await notifications.startNotifications();
      this.notificationsStarted = true;
    } catch (error) {
      notifications.removeEventListener('characteristicvaluechanged', this.handleNotification);
      throw error;
    }
  }

  async stop(): Promise<void> {
    const notifications = this.notifications;
    this.handleDisconnect();
    notifications?.removeEventListener('characteristicvaluechanged', this.handleNotification);
    if (this.notificationsStarted && notifications) {
      this.notificationsStarted = false;
      await notifications.stopNotifications();
    }
  }

  async disconnect(): Promise<void> {
    try {
      await this.stop();
    } finally {
      this.control = null;
      this.notifications = null;
      this.imageData = null;
    }
  }

  handleDisconnect(): void {
    const error = new Error('MXW01 printer disconnected');
    for (const waiter of this.pendingResponses.values()) waiter.reject(error);
    this.pendingResponses.clear();
    this.notifications?.removeEventListener(
      'characteristicvaluechanged',
      this.handleNotification,
    );
    const printCompleteWaiter = this.printCompleteWaiter;
    this.printCompleteWaiter = null;
    printCompleteWaiter?.reject(error);
  }

  private async sendControl(
    command: number,
    payload: Uint8Array,
    responseCommand: number | null = null,
    timeout = RESPONSE_TIMEOUT,
  ): Promise<Uint8Array | null> {
    const control = this.control;
    if (!control) throw new Error('MXW01 printer connection is not ready');

    let responsePromise: Promise<Uint8Array> | null = null;
    let waiter: PendingResponse | null = null;

    if (responseCommand !== null) {
      if (this.pendingResponses.has(responseCommand)) {
        throw new Error(`Already waiting for MXW01 response 0x${responseCommand.toString(16)}`);
      }
      responsePromise = new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`Timed out waiting for MXW01 response 0x${responseCommand.toString(16)}`));
        }, timeout);
        waiter = {
          resolve: value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          reject: error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          },
        };
        this.pendingResponses.set(responseCommand, waiter);
      });
    }

    try {
      await control.writeValueWithoutResponse(buildControlPacket(command, payload));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(
        `MXW01 GATT control write failed for command 0x${command.toString(16)} (${payload.length}-byte payload)`,
        error,
      );
      if (responseCommand !== null) {
        this.pendingResponses.get(responseCommand)?.reject(error instanceof Error ? error : new Error(detail));
      }
      if (responsePromise) await responsePromise.catch(() => {});
      if (responseCommand !== null) this.pendingResponses.delete(responseCommand);
      throw new Error(`MXW01 control write failed for command 0x${command.toString(16)}: ${detail}`);
    }

    try {
      return responsePromise ? await responsePromise : null;
    } finally {
      if (responseCommand !== null) this.pendingResponses.delete(responseCommand);
    }
  }

  private waitForPrintComplete(timeout: number): Promise<void> {
    if (this.printCompleteReceived) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.printCompleteWaiter === waiter) this.printCompleteWaiter = null;
        waiter.reject(new Error('MXW01 did not report print completion'));
      }, timeout);
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          if (this.printCompleteWaiter === waiter) this.printCompleteWaiter = null;
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          if (this.printCompleteWaiter === waiter) this.printCompleteWaiter = null;
          reject(error);
        },
      };
      this.printCompleteWaiter = waiter;
    });
  }

  private async sendImageData(data: Uint8Array): Promise<void> {
    const imageData = this.imageData;
    if (!imageData) throw new Error('MXW01 printer connection is not ready');

    const reportedLimit = Number(imageData.maxWriteValueLength);
    const chunkSize = Number.isFinite(reportedLimit) && reportedLimit > 0
      ? Math.min(Math.floor(reportedLimit), DATA_CHUNK_SIZE)
      : DATA_CHUNK_SIZE;
    const transferStartedAt = Date.now();

    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const chunk = data.slice(offset, offset + chunkSize);
      try {
        await imageData.writeValueWithoutResponse(chunk);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const elapsedSeconds = ((Date.now() - transferStartedAt) / 1000).toFixed(1);
        console.error(
          `MXW01 GATT image write failed at byte ${offset} (${chunk.length}-byte chunk of ${data.length}, after ${elapsedSeconds}s)`,
          error,
        );
        throw new Error(`MXW01 image write failed at byte ${offset} (${chunk.length}-byte chunk, after ${elapsedSeconds}s): ${detail}`);
      }
      await sleep(DATA_CHUNK_DELAY);
    }
  }

  async printImage(image: HTMLCanvasElement): Promise<void> {
    await this.printPackedImage(canvasToPackedBytes(image, true), image.height);
  }

  private async printPackedImage(data: Uint8Array, lineCount: number): Promise<void> {
    if (!lineCount || lineCount > 0xffff || data.length !== (MXW01_WIDTH / 8) * lineCount) {
      throw new Error('MXW01 image data has an invalid width or height');
    }

    await this.sendControl(CMD_SET_INTENSITY, Uint8Array.of(0x5d));
    await sleep(50);

    const status = await this.sendControl(
      CMD_GET_STATUS,
      Uint8Array.of(0x00),
      CMD_GET_STATUS,
    );
    if (!status || status.length < 8) {
      throw new Error(`MXW01 returned a short status payload (${status?.length ?? 0} bytes)`);
    }
    if (status[6] !== 0) {
      throw new Error(`MXW01 reports printer error ${status[7]}`);
    }

    this.printCompleteReceived = false;
    const ack = await this.sendControl(
      CMD_PRINT_REQUEST,
      Uint8Array.of(lineCount & 0xff, (lineCount >> 8) & 0xff, 0x30, 0x00),
      CMD_PRINT_REQUEST,
    );
    if (!ack || !ack.length || ack[0] !== 0) {
      throw new Error('MXW01 rejected the print request');
    }

    await this.sendImageData(data);
    await this.sendControl(CMD_FLUSH_DATA, Uint8Array.of(0x00));
    await this.waitForPrintComplete(30000 + lineCount * 100);
  }
}
