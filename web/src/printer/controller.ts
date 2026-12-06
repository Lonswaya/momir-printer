import { canvasToPackedBytes, prepareForPrinter, renderCardToCanvas } from '../renderer';
import { scryfallImageUrl } from '../cardData';
import type { AppSettings, Creature, PrinterState } from '../types';
import type {
  GattCharacteristic,
  WebBluetoothApi,
  WebBluetoothDevice,
} from './gatt';
import {
  MXW01Protocol,
  MXW01_CONTROL_UUID,
  MXW01_DATA_UUID,
  MXW01_NOTIFY_UUID,
  MXW01_SERVICE_UUID,
} from './mxw01';
import { buildPrintCommands, POST_PRINT_DELAY, sendPhomemoData } from './phomemo';
import { detectPrinterProfile, type PrinterProfile } from './profiles';

const SERVICE_UUID = '0000ff00-0000-1000-8000-00805f9b34fb';
const WRITE_UUID = '0000ff02-0000-1000-8000-00805f9b34fb';

export interface PrinterCallbacks {
  onMessage(message: string): void;
  onStateChange(state: PrinterState): void;
}

function isWebBluetoothApi(value: unknown): value is WebBluetoothApi {
  if (typeof value !== 'object' || value === null || !('requestDevice' in value)) return false;
  return typeof value.requestDevice === 'function';
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PrinterController {
  private currentState: PrinterState = 'disconnected';
  private device: WebBluetoothDevice | null = null;
  private characteristic: GattCharacteristic | null = null;
  private mxw01Protocol: MXW01Protocol | null = null;
  private writeWithoutResponse = true;
  private profile: PrinterProfile | null = null;

  constructor(private readonly callbacks: PrinterCallbacks) {}

  get state(): PrinterState {
    return this.currentState;
  }

  private setState(state: PrinterState): void {
    this.currentState = state;
    this.callbacks.onStateChange(state);
  }

  private readonly handleDisconnect = (): void => {
    this.mxw01Protocol?.handleDisconnect();
    this.mxw01Protocol = null;
    this.characteristic = null;
    this.setState('disconnected');
    this.callbacks.onMessage('Printer disconnected');
  };

  async connect(): Promise<void> {
    const bluetooth = (navigator as Navigator & { bluetooth?: unknown }).bluetooth;
    if (!isWebBluetoothApi(bluetooth)) {
      this.callbacks.onMessage('Web Bluetooth is not available in this browser');
      return;
    }

    this.setState('connecting');
    this.callbacks.onMessage('Connecting...');
    try {
      const device = await bluetooth.requestDevice({
        filters: [
          { namePrefix: 'MXW01' },
          { namePrefix: 'Mr.in_' },
          { namePrefix: 'M04' },
          { namePrefix: 'M02' },
          { namePrefix: 'T02' },
        ],
        optionalServices: [SERVICE_UUID, MXW01_SERVICE_UUID],
      });
      this.device = device;
      device.addEventListener('gattserverdisconnected', this.handleDisconnect);

      const server = await device.gatt?.connect();
      if (!server) throw new Error('The printer does not provide a GATT server');

      const profile = detectPrinterProfile(device.name ?? '');
      this.profile = profile;
      if (profile.family === 'MXW01') {
        const service = await server.getPrimaryService(MXW01_SERVICE_UUID);
        const control = await service.getCharacteristic(MXW01_CONTROL_UUID);
        const notifications = await service.getCharacteristic(MXW01_NOTIFY_UUID);
        const imageData = await service.getCharacteristic(MXW01_DATA_UUID);
        if (!control.properties.writeWithoutResponse
          || !notifications.properties.notify
          || !imageData.properties.writeWithoutResponse) {
          throw new Error('MXW01 is missing a required BLE characteristic property');
        }
        this.mxw01Protocol = new MXW01Protocol(control, notifications, imageData);
        await this.mxw01Protocol.start();
        this.characteristic = null;
      } else {
        const service = await server.getPrimaryService(SERVICE_UUID);
        const characteristic = await service.getCharacteristic(WRITE_UUID);
        this.writeWithoutResponse = characteristic.properties.writeWithoutResponse;
        if (!this.writeWithoutResponse && !characteristic.properties.write) {
          throw new Error('Printer characteristic does not support writes');
        }
        this.characteristic = characteristic;
        this.mxw01Protocol = null;
      }

      this.setState('ready');
      this.callbacks.onMessage(
        `Connected to ${device.name ?? 'printer'} (${profile.family}, ${profile.printWidth} dots)`,
      );
    } catch (error) {
      if (this.mxw01Protocol) {
        try {
          await this.mxw01Protocol.stop();
        } catch (stopError) {
          console.warn('Failed to stop MXW01 notifications:', stopError);
        }
        this.mxw01Protocol = null;
      }
      this.characteristic = null;
      this.setState('disconnected');
      this.callbacks.onMessage(`Connection failed: ${getErrorMessage(error)}`);
    }
  }

  async printCard(card: Creature, settings: AppSettings): Promise<void> {
    if (this.currentState !== 'ready' || (!this.characteristic && !this.mxw01Protocol)) return;
    if (!this.profile) throw new Error('Printer profile is not available');

    this.setState('printing');
    this.callbacks.onMessage('Printing...');
    let printStage = 'rendering card';

    try {
      let artImage: ImageBitmap | null = null;
      if (settings.printArt) {
        try {
          const artResponse = await fetch(scryfallImageUrl(card.n, 'art_crop'));
          artImage = await createImageBitmap(await artResponse.blob());
        } catch (error) {
          console.warn('Failed to fetch art:', error);
        }
      }

      const rendered = renderCardToCanvas(card, artImage);
      const canvas = prepareForPrinter(rendered, this.profile.printWidth);
      if (this.mxw01Protocol) {
        printStage = 'sending MXW01 print data';
        await this.mxw01Protocol.printImage(
          canvasToPackedBytes(canvas, true),
          canvas.height,
        );
      } else {
        const characteristic = this.characteristic;
        const sendProfile = this.profile.sendProfile;
        if (!characteristic || !sendProfile) {
          throw new Error('Phomemo printer connection is not ready');
        }
        printStage = 'sending printer data';
        const bytesPerLine = canvas.width / 8;
        const packed = canvasToPackedBytes(canvas);
        const commands = buildPrintCommands(
          packed,
          canvas.height,
          bytesPerLine,
          this.profile.initCommands,
          this.profile.finishCommands,
        );
        await sendPhomemoData(
          characteristic,
          commands,
          sendProfile,
          this.writeWithoutResponse,
          this.device?.name ?? 'printer',
        );
        await new Promise(resolve => setTimeout(resolve, POST_PRINT_DELAY));
      }

      this.setState('ready');
      this.callbacks.onMessage(`Printed: ${card.n}`);
    } catch (error) {
      console.error(
        `Print failed during ${printStage} for ${this.device?.name ?? 'printer'}`,
        error,
      );
      if (this.mxw01Protocol) {
        try {
          await this.mxw01Protocol.stop();
        } catch (stopError) {
          console.warn('Failed to stop MXW01 notifications:', stopError);
        }
        this.mxw01Protocol = null;
      }
      this.characteristic = null;
      this.setState('disconnected');
      this.callbacks.onMessage(`Print failed during ${printStage}: ${getErrorMessage(error)}`);
    }
  }
}
