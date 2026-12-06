import {
  getRandomCreature,
  loadCreatures,
  searchScryfallCards,
  scryfallImageUrl,
  type ScryfallSearchResult,
} from './cardData';
import { PrinterController } from './printer/controller';
import { loadSettings, saveSettings } from './settings';
import type { Creature, CreatureBuckets, PrintableCard, PrinterState } from './types';
import './style.css';

function getElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing page element: ${id}`);
  return element as T;
}

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const infoButton = getElement<HTMLButtonElement>('infoButton');
const infoOverlay = getElement<HTMLDivElement>('infoOverlay');
const infoPanel = getElement<HTMLDivElement>('infoPanel');
const infoClose = getElement<HTMLButtonElement>('infoClose');
const iosWarning = getElement<HTMLDivElement>('iosWarning');
const statusDot = getElement<HTMLDivElement>('statusDot');
const statusText = getElement<HTMLSpanElement>('statusText');
const connectButton = getElement<HTMLButtonElement>('connectBtn');
const toolTabs = [
  getElement<HTMLButtonElement>('momir-tab'),
  getElement<HTMLButtonElement>('card-search-tab'),
];
const toolPanels = [
  getElement<HTMLElement>('momir-tool'),
  getElement<HTMLElement>('card-search-tool'),
];
const loading = getElement<HTMLDivElement>('loading');
const mvPicker = getElement<HTMLDivElement>('mvPicker');
const cardArea = getElement<HTMLDivElement>('cardArea');
const rollButton = getElement<HTMLButtonElement>('rollBtn');
const printButton = getElement<HTMLButtonElement>('printBtn');
const scryfallSearchForm = getElement<HTMLFormElement>('scryfallSearchForm');
const scryfallQuery = getElement<HTMLInputElement>('scryfallQuery');
const scryfallSearchButton = getElement<HTMLButtonElement>('scryfallSearchButton');
const scryfallMessage = getElement<HTMLDivElement>('scryfallMessage');
const scryfallResults = getElement<HTMLUListElement>('scryfallResults');
const scryfallCardArea = getElement<HTMLDivElement>('scryfallCardArea');
const scryfallPrintButton = getElement<HTMLButtonElement>('scryfallPrintButton');
const autoPrintInput = getElement<HTMLInputElement>('autoPrint');
const includeFunnyInput = getElement<HTMLInputElement>('includeFunny');
const includeAlchemyInput = getElement<HTMLInputElement>('includeAlchemy');
const printArtInput = getElement<HTMLInputElement>('printArt');
const hidePreviewInput = getElement<HTMLInputElement>('hidePreview');
const message = getElement<HTMLDivElement>('message');

const settings = loadSettings();
autoPrintInput.checked = settings.autoPrint;
includeFunnyInput.checked = settings.includeFunny;
includeAlchemyInput.checked = settings.includeAlchemy;
printArtInput.checked = settings.printArt;
hidePreviewInput.checked = settings.hidePreview;

let creaturesDB: CreatureBuckets | null = null;
let selectedManaValue: number | null = null;
let currentCard: Creature | null = null;
let selectedScryfallCard: PrintableCard | null = null;
let searchAbortController: AbortController | null = null;

function showMessage(text: string): void {
  message.textContent = text;
}

function updatePrinterUI(state: PrinterState): void {
  statusDot.className = `status-dot ${state}`;
  statusText.textContent = state.charAt(0).toUpperCase() + state.slice(1);
  connectButton.disabled = isIOS || state === 'connecting';
  printButton.disabled = isIOS || !currentCard || state !== 'ready';
  scryfallPrintButton.disabled = isIOS || !selectedScryfallCard || state !== 'ready';
}

const printer = new PrinterController({
  onMessage: showMessage,
  onStateChange: updatePrinterUI,
});

function activateTool(index: number, focusTab = false): void {
  toolTabs.forEach((tab, tabIndex) => {
    const active = tabIndex === index;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    toolPanels[tabIndex].hidden = !active;
  });
  if (focusTab) toolTabs[index].focus();
}

function toggleInfo(): void {
  infoPanel.classList.toggle('open');
  infoOverlay.classList.toggle('open');
}

function showCard(
  card: PrintableCard | null,
  target: HTMLDivElement = cardArea,
  emptyText = 'No creatures at this mana value',
): void {
  target.replaceChildren();
  if (!card) {
    const emptyMessage = document.createElement('p');
    emptyMessage.className = 'empty-state';
    emptyMessage.textContent = emptyText;
    target.append(emptyMessage);
    return;
  }

  const image = document.createElement('img');
  image.className = 'card-img';
  image.alt = card.n;
  image.crossOrigin = 'anonymous';
  image.src = card.imageUrl ?? scryfallImageUrl(card.n);
  image.addEventListener('error', () => {
    image.style.display = 'none';
  }, { once: true });

  const name = document.createElement('div');
  name.className = 'card-name';
  name.textContent = card.n;

  const type = document.createElement('div');
  type.className = 'card-type';
  type.textContent = card.t;

  target.append(image, name, type);
  if (card.x) {
    const rulesText = document.createElement('div');
    rulesText.className = 'card-text';
    rulesText.textContent = card.x;
    target.append(rulesText);
  }

  if (card.p && card.h) {
    const powerToughness = document.createElement('div');
    powerToughness.className = 'card-pt';
    powerToughness.textContent = `${card.p} / ${card.h}`;
    target.append(powerToughness);
  }
}

function saveCurrentSettings(): void {
  settings.autoPrint = autoPrintInput.checked;
  settings.includeFunny = includeFunnyInput.checked;
  settings.includeAlchemy = includeAlchemyInput.checked;
  settings.printArt = printArtInput.checked;
  settings.hidePreview = hidePreviewInput.checked;
  saveSettings(settings);
}

function selectManaValue(manaValue: number, button: HTMLButtonElement): void {
  selectedManaValue = manaValue;
  mvPicker.querySelectorAll('.mv-btn').forEach(element => {
    element.classList.remove('selected');
  });
  button.classList.add('selected');
  rollButton.disabled = !creaturesDB;
}

async function roll(): Promise<void> {
  if (selectedManaValue === null || !creaturesDB) return;
  rollButton.disabled = true;
  showMessage('Rolling...');

  try {
    const creature = getRandomCreature(
      creaturesDB,
      selectedManaValue,
      settings.includeFunny,
      settings.includeAlchemy,
    );
    if (!creature) {
      currentCard = null;
      showCard(null);
      showMessage('No creatures at this mana value');
      updatePrinterUI(printer.state);
      return;
    }

    currentCard = creature;
    if (settings.hidePreview) {
      const hiddenMessage = document.createElement('p');
      hiddenMessage.className = 'hidden-preview';
      hiddenMessage.textContent = 'Card rolled! (preview hidden)';
      cardArea.replaceChildren(hiddenMessage);
    } else {
      showCard(creature);
    }
    showMessage('');
    updatePrinterUI(printer.state);

    if (settings.autoPrint && printer.state === 'ready') {
      await printer.printCard(creature, settings);
    }
  } finally {
    rollButton.disabled = false;
  }
}

function displayScryfallResults(results: ScryfallSearchResult[]): void {
  scryfallResults.replaceChildren();
  for (const result of results) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.className = 'search-result';
    const setDetails = [result.setName, result.collectorNumber]
      .filter(Boolean)
      .join(' · ');
    button.textContent = setDetails ? `${result.card.n} — ${setDetails}` : result.card.n;
    button.addEventListener('click', () => {
      selectedScryfallCard = result.card;
      showCard(result.card, scryfallCardArea);
      scryfallMessage.textContent = `Selected ${result.card.n}`;
      updatePrinterUI(printer.state);
    });
    item.append(button);
    scryfallResults.append(item);
  }
}

async function searchScryfall(): Promise<void> {
  searchAbortController?.abort();
  searchAbortController = null;

  const query = scryfallQuery.value.trim();
  scryfallResults.replaceChildren();
  selectedScryfallCard = null;
  showCard(null, scryfallCardArea, 'Select a search result to preview');
  updatePrinterUI(printer.state);

  if (!query) {
    scryfallMessage.textContent = 'Enter a card name or Scryfall query.';
    scryfallSearchButton.disabled = false;
    return;
  }

  const controller = new AbortController();
  searchAbortController = controller;
  scryfallSearchButton.disabled = true;
  scryfallMessage.textContent = 'Searching Scryfall...';

  try {
    const results = await searchScryfallCards(query, controller.signal);
    if (searchAbortController !== controller) return;
    displayScryfallResults(results);
    scryfallMessage.textContent = results.length
      ? `${results.length} results. Select a card to preview it.`
      : 'No matching cards found.';
  } catch (error) {
    if (controller.signal.aborted) return;
    scryfallMessage.textContent = `Search failed: ${error instanceof Error ? error.message : String(error)}`;
    console.error('Scryfall search failed:', error);
  } finally {
    if (searchAbortController === controller) {
      searchAbortController = null;
      scryfallSearchButton.disabled = false;
    }
  }
}

for (let manaValue = 0; manaValue <= 16; manaValue++) {
  const button = document.createElement('button');
  button.className = 'mv-btn';
  button.textContent = String(manaValue);
  button.addEventListener('click', () => selectManaValue(manaValue, button));
  mvPicker.append(button);
}

infoButton.addEventListener('click', toggleInfo);
infoClose.addEventListener('click', toggleInfo);
infoOverlay.addEventListener('click', toggleInfo);
toolTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activateTool(index));
  tab.addEventListener('keydown', event => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (index + 1) % toolTabs.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (index - 1 + toolTabs.length) % toolTabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = toolTabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    activateTool(nextIndex, true);
  });
});
connectButton.addEventListener('click', () => void printer.connect());
rollButton.addEventListener('click', () => void roll());
printButton.addEventListener('click', () => {
  if (currentCard) void printer.printCard(currentCard, settings);
});
scryfallSearchForm.addEventListener('submit', event => {
  event.preventDefault();
  void searchScryfall();
});
scryfallPrintButton.addEventListener('click', () => {
  if (selectedScryfallCard) void printer.printCard(selectedScryfallCard, settings);
});
for (const input of [
  autoPrintInput,
  includeFunnyInput,
  includeAlchemyInput,
  printArtInput,
  hidePreviewInput,
]) {
  input.addEventListener('change', saveCurrentSettings);
}

if (isIOS) iosWarning.style.display = 'block';
updatePrinterUI(printer.state);

void loadCreatures().then(creatures => {
  creaturesDB = creatures;
  loading.style.display = 'none';
  const total = Object.values(creatures).reduce((sum, bucket) => sum + bucket.length, 0);
  console.log(`Loaded ${total} creatures`);
  rollButton.disabled = selectedManaValue === null;
}).catch(error => {
  loading.textContent = 'Failed to load card database.';
  console.error('Failed to load creatures.json:', error);
});
