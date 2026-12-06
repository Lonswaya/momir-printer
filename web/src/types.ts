export interface PrintableCard {
  n: string;
  t: string;
  p?: string | number;
  h?: string | number;
  x: string;
  m: string;
  imageUrl?: string;
  artCropUrl?: string;
}

export interface Creature extends PrintableCard {
  p: string | number;
  h: string | number;
  f?: boolean;
  a?: boolean;
}

export type CreatureBuckets = Record<string, Creature[]>;

export type PrinterState = 'disconnected' | 'connecting' | 'ready' | 'printing';

export interface AppSettings {
  autoPrint: boolean;
  includeFunny: boolean;
  includeAlchemy: boolean;
  printArt: boolean;
  hidePreview: boolean;
}
