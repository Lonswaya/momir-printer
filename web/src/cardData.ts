import creaturesUrl from '../creatures.json?url';
import type { Creature, CreatureBuckets, PrintableCard } from './types';

export interface ScryfallSearchResult {
  card: PrintableCard;
  setName: string;
  collectorNumber: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCreature(value: unknown): value is Creature {
  if (!isRecord(value)) return false;
  return typeof value.n === 'string'
    && typeof value.t === 'string'
    && (typeof value.p === 'string' || typeof value.p === 'number')
    && (typeof value.h === 'string' || typeof value.h === 'number')
    && typeof value.x === 'string'
    && typeof value.m === 'string'
    && (value.f === undefined || typeof value.f === 'boolean')
    && (value.a === undefined || typeof value.a === 'boolean');
}

function isCreatureBuckets(value: unknown): value is CreatureBuckets {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    bucket => Array.isArray(bucket) && bucket.every(isCreature),
  );
}

function getString(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function parseScryfallResult(value: unknown): ScryfallSearchResult {
  if (!isRecord(value)) throw new Error('Scryfall returned an invalid card');

  const faces = Array.isArray(value.card_faces) ? value.card_faces.filter(isRecord) : [];
  const firstFace = faces[0] ?? null;
  const name = getString(value, 'name');
  const typeLine = getString(value, 'type_line')
    ?? faces.map(face => getString(face, 'type_line')).filter(Boolean).join(' // ');
  if (!name || !typeLine) throw new Error('Scryfall returned a card with missing details');

  const imageUris = isRecord(value.image_uris)
    ? value.image_uris
    : firstFace && isRecord(firstFace.image_uris)
      ? firstFace.image_uris
      : null;
  const manaCost = getString(value, 'mana_cost')
    ?? faces.map(face => getString(face, 'mana_cost')).filter(Boolean).join(' // ');
  const oracleText = getString(value, 'oracle_text')
    ?? faces.map(face => getString(face, 'oracle_text')).filter(Boolean).join('\n//\n');
  const card: PrintableCard = {
    n: name,
    t: typeLine,
    x: oracleText,
    m: manaCost,
    imageUrl: getString(imageUris, 'normal') ?? scryfallImageUrl(name),
  };
  const power = getString(value, 'power') ?? getString(firstFace, 'power');
  const toughness = getString(value, 'toughness') ?? getString(firstFace, 'toughness');
  const artCropUrl = getString(imageUris, 'art_crop');
  if (power !== undefined) card.p = power;
  if (toughness !== undefined) card.h = toughness;
  if (artCropUrl !== undefined) card.artCropUrl = artCropUrl;

  return {
    card,
    setName: getString(value, 'set_name') ?? getString(value, 'set') ?? '',
    collectorNumber: getString(value, 'collector_number') ?? '',
  };
}

export async function searchScryfallCards(
  query: string,
  signal?: AbortSignal,
): Promise<ScryfallSearchResult[]> {
  const url = new URL('https://api.scryfall.com/cards/search');
  url.searchParams.set('q', query);
  const response = await fetch(url, { signal });
  if (response.status === 404) return [];
  if (!response.ok) {
    throw new Error(`Scryfall search failed (${response.status})`);
  }

  const data: unknown = await response.json();
  if (!isRecord(data) || !Array.isArray(data.data)) {
    throw new Error('Scryfall search returned an invalid response');
  }
  return data.data.map(parseScryfallResult);
}

export async function loadCreatures(): Promise<CreatureBuckets> {
  const response = await fetch(creaturesUrl);
  if (!response.ok) {
    throw new Error(`Card database request failed (${response.status})`);
  }

  const data: unknown = await response.json();
  if (!isCreatureBuckets(data)) {
    throw new Error('Card database has an invalid format');
  }
  return data;
}

export function getRandomCreature(
  creatures: CreatureBuckets,
  manaValue: number,
  includeFunny: boolean,
  includeAlchemy: boolean,
): Creature | null {
  const bucket = creatures[String(manaValue)] ?? [];
  const candidates = bucket.filter(creature =>
    (includeFunny || !creature.f) && (includeAlchemy || !creature.a),
  );
  if (candidates.length === 0) return null;
  return candidates[Math.floor(Math.random() * candidates.length)] ?? null;
}

export function scryfallImageUrl(name: string, version = 'normal'): string {
  return `https://api.scryfall.com/cards/named?exact=${encodeURIComponent(name)}&format=image&version=${version}`;
}
