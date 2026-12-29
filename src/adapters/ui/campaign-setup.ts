import { requireIndex } from '@/kernel/record-entry';
import type {
  BeastsMode,
  CustomCivDefinition,
  MapScript,
  StartPlacementMode,
  StartStyle,
} from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import { GameCreationError, MAP_DIMENSIONS } from '@/engine/setup/game-state';
import { createSetupStartFlight } from '@/adapters/ui/setup-start-flight';
import { createCivSelectPanel } from '@/adapters/ui/civ-select';
import { createCustomCivPanel } from '@/adapters/ui/custom-civ-panel';
import { buildCustomCivId, customCivDefinitionsEqual, getPlayableCivDefinitions, mergeCustomCivDefinitions } from '@/domain/civs';
import { createDefaultSettings } from '@/engine/setup/game-state';
import { createSetupSection, createSetupShell } from '@/adapters/ui/setup-shell';
import { markModal } from '@/adapters/ui/modal-contract';
import { createGameButton, setButtonDisabled } from '@/adapters/ui/ui-kit';
import { createOpponentChallengeSelector } from '@/adapters/ui/opponent-challenge-selector';
import { selectAIRoster } from '@/engine/setup/ai-roster-selection';
import { getMaxCivilizationsForSetup } from '@/domain/world';
import { START_STYLE_DESCRIPTIONS, START_STYLE_LABELS, START_STYLE_ORDER } from '@/adapters/ui/start-style-copy';
import type { CampaignSetupCallbacks, CampaignSetupOptions } from '@/application/campaign-entry-panel-views';
import { replaceSetupOverlay } from '@/adapters/ui/setup-overlays';
import { clamp } from '@/kernel/compare';

export type { CampaignSetupCallbacks, CampaignSetupOptions } from '@/application/campaign-entry-panel-views';



function createLabeledSelect(labelText: string, id: string): { wrapper: HTMLDivElement; select: HTMLSelectElement } {
  const wrapper = document.createElement('div');

  const label = document.createElement('label');
  label.htmlFor = id;
  label.textContent = labelText;
  wrapper.appendChild(label);

  const select = document.createElement('select');
  select.id = id;
  wrapper.appendChild(select);

  return { wrapper, select };
}

function createChoiceButton(label: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  Object.assign(button.style, {
    minHeight: '44px',
    minWidth: '44px',
    padding: '12px 16px',
    borderRadius: '12px',
    border: '1px solid rgba(255,255,255,0.18)',
    background: 'rgba(255,255,255,0.08)',
    color: '#f4f1e8',
    cursor: 'pointer',
    fontSize: '14px',
    textTransform: 'capitalize',
  });
  button.textContent = label;
  return button;
}

function syncChoiceButtonState(button: HTMLButtonElement, selected: boolean): void {
  button.dataset.selected = selected ? 'true' : 'false';
  // The gold border/fill is the only visual cue; expose the same state to assistive technology.
  button.setAttribute('aria-pressed', selected ? 'true' : 'false');
  button.style.borderColor = selected ? '#e8c170' : 'rgba(255,255,255,0.18)';
  button.style.background = selected ? 'rgba(232,193,112,0.16)' : 'rgba(255,255,255,0.08)';
  button.style.color = selected ? '#f7f1d7' : '#f4f1e8';
}

export function showCampaignSetup(container: HTMLElement, callbacks: CampaignSetupCallbacks, options?: CampaignSetupOptions): HTMLElement {
  container.querySelector('#campaign-setup')?.remove();
  document.getElementById('campaign-setup')?.remove();

  const shell = createSetupShell({
    panelId: 'campaign-setup',
    eyebrow: 'Solo Campaign',
    title: 'Build Your Campaign',
    subtitle: 'Choose your civilization, world size, and rival count before your people settle their first city.',
  });
  const panel = shell.surface;
  const setupSeed = `solo-setup-${Date.now()}`;
  type CampaignSetupState = 'active' | 'closed';
  let setupState: CampaignSetupState = 'active';
  let wasConnected = false;
  let startFlight: ReturnType<typeof createSetupStartFlight> | null = null;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  const isSetupActive = (): boolean => setupState === 'active' && isMounted();
  const canEditSetup = (): boolean => isSetupActive() && !startFlight?.isPending();

  const hero = document.createElement('div');
  hero.dataset.role = 'setup-hero';
  hero.style.display = 'flex';
  hero.style.flexDirection = 'column';
  hero.style.gap = '16px';
  shell.body.appendChild(hero);

  const titleSection = createSetupSection({
    title: 'Campaign Title',
    description: 'Name this campaign before your first settlers arrive.',
  });
  hero.appendChild(titleSection.section);

  const titleLabel = document.createElement('label');
  titleLabel.htmlFor = 'campaign-title';
  titleLabel.textContent = 'Campaign title';
  titleSection.content.appendChild(titleLabel);

  const titleInput = document.createElement('input');
  titleInput.id = 'campaign-title';
  titleInput.type = 'text';
  titleInput.value = callbacks.initialTitle ?? 'New Campaign';
  Object.assign(titleInput.style, {
    width: '100%',
    padding: '12px 14px',
    borderRadius: '12px',
    border: '1px solid rgba(255,255,255,0.18)',
    background: 'rgba(255,255,255,0.08)',
    color: '#f4f1e8',
    fontSize: '14px',
  });
  titleSection.content.appendChild(titleInput);

  const civSection = createSetupSection({
    title: 'Civilization',
    description: 'Pick the culture you want to lead into the first age.',
    role: 'selected-civ-summary',
  });
  hero.appendChild(civSection.section);

  const civSummary = document.createElement('div');
  // Announce the choice made in the picker once it closes and this screen is current again.
  civSummary.setAttribute('aria-live', 'polite');
  civSummary.textContent = 'No civilization selected yet';
  civSection.content.appendChild(civSummary);

  const chooseCivButton = createGameButton('Choose civilization', 'secondary');
  chooseCivButton.dataset.action = 'choose-civ';
  chooseCivButton.style.alignSelf = 'flex-start';
  civSection.content.appendChild(chooseCivButton);

  const mapSection = createSetupSection({
    title: 'Map',
    description: 'Choose your world and its size.',
  });
  hero.appendChild(mapSection.section);

  const MAP_SCRIPT_LABELS: Record<string, { emoji: string; label: string; description: string }> = {
    earth: {
      emoji: '🌍', label: 'Earth',
      description: 'Real-world geography. Start anywhere on good, separated land, or in your civilization\'s historical homeland.',
    },
    'old-world': {
      emoji: '🗺️', label: 'Old World',
      description: 'Europe, Asia, and Africa. Start anywhere on good land, or in your civilization\'s historical homeland.',
    },
    'new-world': {
      emoji: '🌎', label: 'New World',
      description: 'North and South America. Start anywhere on good land, or in your civilization\'s historical homeland.',
    },
    balanced: {
      emoji: '⚖️', label: 'Balanced',
      description: 'Procedurally generated. Each civilization receives an algorithmically fair share of terrain and resources. A cluster of luxury resources between civilizations creates a natural conflict hotspot.',
    },
    'single-continent': {
      emoji: '🏝️', label: 'Continent',
      description: 'One large connected landmass with small islands in the surrounding ocean. Fast early contact between civilizations; islands reward naval exploration with bonus resources.',
    },
  };

  const MAP_SCRIPT_ORDER = ['earth', 'old-world', 'new-world', 'balanced', 'single-continent'] as const;
  type MapScriptKey = typeof MAP_SCRIPT_ORDER[number];

  const mapScriptSelect = document.createElement('select');
  mapScriptSelect.hidden = true;
  mapScriptSelect.id = 'campaign-map-script';
  for (const script of MAP_SCRIPT_ORDER) {
    const opt = document.createElement('option');
    opt.value = script;
    mapScriptSelect.appendChild(opt);
  }
  mapScriptSelect.value = 'earth';
  mapSection.content.appendChild(mapScriptSelect);

  const mapTypeRow = document.createElement('div');
  Object.assign(mapTypeRow.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: '8px',
    marginBottom: '10px',
  });
  const mapTypeStyleTag = document.createElement('style');
  mapTypeStyleTag.textContent = `@media (min-width: 480px) { #map-type-row { grid-template-columns: repeat(5, minmax(0, 1fr)) !important; } }`;
  mapSection.content.appendChild(mapTypeStyleTag);
  mapTypeRow.id = 'map-type-row';
  mapSection.content.appendChild(mapTypeRow);

  const mapDescEl = document.createElement('p');
  mapDescEl.dataset.role = 'map-description';
  Object.assign(mapDescEl.style, {
    margin: '0 0 10px',
    fontSize: '12px',
    opacity: '0.82',
    lineHeight: '1.45',
  });
  mapSection.content.appendChild(mapDescEl);

  /** The placement the player chose; `selectedPlacementMode` is what the current map allows (design 2026-11-25). */
  let chosenPlacementMode: StartPlacementMode = 'balanced';
  let selectedPlacementMode: StartPlacementMode = 'balanced';
  const placementRow = document.createElement('div');
  placementRow.dataset.role = 'campaign-placement-options';
  placementRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin:0 0 8px;';
  const balancedPlacement = createChoiceButton('Anywhere (Recommended)');
  balancedPlacement.dataset.placementMode = 'balanced';
  const historicalPlacement = createChoiceButton('Homelands (True Start)');
  historicalPlacement.dataset.placementMode = 'historical';
  placementRow.append(balancedPlacement, historicalPlacement);
  mapSection.content.appendChild(placementRow);
  const placementHelp = document.createElement('p');
  placementHelp.dataset.role = 'campaign-placement-description';
  placementHelp.style.cssText = 'font-size:12px;opacity:0.82;margin:0 0 10px;line-height:1.45;';
  mapSection.content.appendChild(placementHelp);

  // Late-bound: the map-size control and the opponent list are built further down.
  let currentMapSize = (): 'small' | 'medium' | 'large' => 'medium';
  let onCivilizationLimitChanged = (): void => {};

  const syncPlacement = (): void => {
    const geographic = mapScriptSelect.value === 'earth'
      || mapScriptSelect.value === 'old-world'
      || mapScriptSelect.value === 'new-world';
    placementRow.hidden = !geographic;
    placementHelp.hidden = !geographic;
    // A real-world map that cannot hold two separated, livable starts offers Homelands (True Start) only (design 2026-11-25),
    // for as long as that map is selected; the player's own choice comes back with a map that fits.
    const anywhereFits = !geographic
      || getMaxCivilizationsForSetup(mapScriptSelect.value as MapScript, currentMapSize(), 'balanced') >= 2;
    setButtonDisabled(balancedPlacement, !anywhereFits);
    selectedPlacementMode = !geographic ? 'balanced' : anywhereFits ? chosenPlacementMode : 'historical';
    syncChoiceButtonState(balancedPlacement, selectedPlacementMode === 'balanced');
    syncChoiceButtonState(historicalPlacement, selectedPlacementMode === 'historical');
    placementHelp.textContent = selectedPlacementMode === 'balanced'
      ? 'Every civilization starts on good land, well apart from the others. Homelands are only a soft preference.'
      : 'Each civilization starts at its historical homeland, moved to the nearest livable land. Neighbors may start close together.';
    if (!anywhereFits) {
      placementHelp.textContent = `${MAP_SCRIPT_LABELS[mapScriptSelect.value as MapScriptKey]?.label ?? 'This map'} (${currentMapSize()}) is too small for separated starts, so Homelands (True Start) is used. Pick a larger size for Anywhere placement.`;
    }
    onCivilizationLimitChanged();
  };
  balancedPlacement.addEventListener('click', () => {
    if (!canEditSetup()) return;
    chosenPlacementMode = 'balanced';
    syncPlacement();
  });
  historicalPlacement.addEventListener('click', () => {
    if (!canEditSetup()) return;
    chosenPlacementMode = 'historical';
    syncPlacement();
  });

  const mapScriptCards = new Map<MapScriptKey, HTMLButtonElement>();

  const syncMapScriptCards = (): void => {
    const current = mapScriptSelect.value as MapScriptKey;
    for (const [script, btn] of mapScriptCards.entries()) {
      syncChoiceButtonState(btn, script === current);
    }
    mapDescEl.textContent = MAP_SCRIPT_LABELS[current]?.description ?? '';
    syncPlacement();
  };

  for (const script of MAP_SCRIPT_ORDER) {
    const info = requireIndex(MAP_SCRIPT_LABELS, script);
    const btn = createChoiceButton(`${info.emoji} ${info.label}`);
    btn.dataset.mapScript = script;
    btn.style.flexDirection = 'column';
    btn.style.gap = '2px';
    btn.style.fontSize = '12px';
    btn.addEventListener('click', () => {
      if (!canEditSetup()) return;
      mapScriptSelect.value = script;
      syncMapScriptCards();
      callbacks.onMapScriptChosen?.(script);
    });
    mapScriptCards.set(script, btn);
    mapTypeRow.appendChild(btn);
  }

  syncMapScriptCards();
  // The default map is already a choice: let the owner start any background preparation now.
  callbacks.onMapScriptChosen?.(mapScriptSelect.value as MapScript);

  const mapSizeCardRow = document.createElement('div');
  Object.assign(mapSizeCardRow.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: '10px',
  });
  mapSection.content.appendChild(mapSizeCardRow);

  const startSpacingNote = document.createElement('p');
  startSpacingNote.dataset.role = 'start-spacing-note';
  startSpacingNote.textContent = 'Anywhere placement guarantees separated starts. Homelands (True Start) uses historical homelands, moved to livable land, and may place neighbors close together.';
  Object.assign(startSpacingNote.style, {
    margin: '0',
    fontSize: '12px',
    opacity: '0.72',
    lineHeight: '1.45',
  });
  mapSection.content.appendChild(startSpacingNote);

  const mapSizeField = createLabeledSelect('Map size', 'campaign-map-size');
  mapSizeField.wrapper.hidden = true;
  for (const size of ['small', 'medium', 'large'] as const) {
    const option = document.createElement('option');
    option.value = size;
    option.textContent = size;
    mapSizeField.select.appendChild(option);
  }
  mapSizeField.select.value = 'medium';
  mapSection.content.appendChild(mapSizeField.wrapper);

  const mapSizeCards = new Map<'small' | 'medium' | 'large', HTMLButtonElement>();
  const syncMapSizeCards = (): void => {
    for (const [size, button] of mapSizeCards.entries()) {
      syncChoiceButtonState(button, mapSizeField.select.value === size);
    }
  };
  for (const size of ['small', 'medium', 'large'] as const) {
    const button = createChoiceButton(size);
    button.dataset.size = size;
    button.addEventListener('click', () => {
      if (!canEditSetup()) return;
      mapSizeField.select.value = size;
      syncPlacement();
      syncMapSizeCards();
    });
    mapSizeCards.set(size, button);
    mapSizeCardRow.appendChild(button);
  }

  const opponentSection = createSetupSection({
    title: 'Opponents',
    description: 'Decide how many rival civilizations share the world with you.',
  });
  hero.appendChild(opponentSection.section);

  const opponentCardRow = document.createElement('div');
  Object.assign(opponentCardRow.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: '10px',
  });
  opponentSection.content.appendChild(opponentCardRow);

  const capacityNote = document.createElement('p');
  capacityNote.dataset.role = 'campaign-capacity-note';
  capacityNote.style.cssText = 'font-size:12px;opacity:0.82;margin:0 0 8px;line-height:1.45;';
  capacityNote.hidden = true;
  opponentSection.content.appendChild(capacityNote);

  const opponentsField = createLabeledSelect('Opponents', 'campaign-opponents');
  opponentsField.wrapper.hidden = true;
  opponentSection.content.appendChild(opponentsField.wrapper);

  const syncOpponentCards = (): void => {
    for (const button of opponentCardRow.querySelectorAll('[data-opponent-count]')) {
      syncChoiceButtonState(
        button as HTMLButtonElement,
        (button as HTMLButtonElement).dataset.opponentCount === opponentsField.select.value,
      );
    }
  };

  const refreshOpponentOptions = (): void => {
    const mapSize = mapSizeField.select.value as 'small' | 'medium' | 'large';
    const maxCivilizations = getMaxCivilizationsForSetup(mapScriptSelect.value as MapScript, mapSize, selectedPlacementMode);
    const maxOpponents = Math.max(1, maxCivilizations - 1);
    capacityNote.textContent = maxCivilizations < MAP_DIMENSIONS[mapSize].maxPlayers
      ? `${MAP_SCRIPT_LABELS[mapScriptSelect.value as MapScriptKey]?.label ?? 'This map'} (${mapSize}) fits up to ${maxCivilizations} civilizations with separated starts.`
      : '';
    capacityNote.hidden = capacityNote.textContent === '';
    const currentValue = opponentsField.select.value;
    opponentsField.select.textContent = '';
    for (let count = 1; count <= maxOpponents; count++) {
      const option = document.createElement('option');
      option.value = String(count);
      option.textContent = String(count);
      opponentsField.select.appendChild(option);
    }

    const normalizedValue = !currentValue
      ? 1
      : clamp(Number(currentValue), 1, maxOpponents);
    opponentsField.select.value = String(normalizedValue);

    opponentCardRow.textContent = '';
    for (let count = 1; count <= maxOpponents; count++) {
      const button = createChoiceButton(String(count));
      button.dataset.opponentCount = String(count);
      button.addEventListener('click', () => {
        if (!canEditSetup()) return;
        opponentsField.select.value = String(count);
        syncOpponentCards();
      });
      opponentCardRow.appendChild(button);
    }
    syncOpponentCards();
  };

  currentMapSize = () => mapSizeField.select.value as 'small' | 'medium' | 'large';
  onCivilizationLimitChanged = refreshOpponentOptions;
  syncPlacement();
  syncMapSizeCards();
  mapSizeField.select.addEventListener('change', () => {
    if (!canEditSetup()) return;
    syncPlacement();
    syncMapSizeCards();
  });

  let selectedOpponentChallenge: OpponentChallenge = 'standard';
  const challengeSection = createSetupSection({
    title: 'Opponent Challenge',
    description: 'Choose how computer rivals and roaming threats plan and coordinate.',
  });
  challengeSection.section.dataset.opponentChallengeSection = '';
  hero.appendChild(challengeSection.section);
  challengeSection.content.appendChild(createOpponentChallengeSelector({
    selected: selectedOpponentChallenge,
    mode: 'new-game',
    onSelect: challenge => {
      if (!canEditSetup()) return;
      selectedOpponentChallenge = challenge;
    },
  }));

  // Legendary Beasts mode section
  let beastsModeSelected: BeastsMode = 'wild';

  const beastsSection = createSetupSection({
    title: 'Legendary Beasts',
    description: 'Powerful creatures that guard ancient lairs. Slay them to claim their gold hoard.',
  });
  hero.appendChild(beastsSection.section);

  const beastsModeCardRow = document.createElement('div');
  Object.assign(beastsModeCardRow.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: '10px',
  });
  beastsSection.content.appendChild(beastsModeCardRow);

  const beastsHelpText = document.createElement('p');
  Object.assign(beastsHelpText.style, {
    margin: '8px 0 0',
    fontSize: '12px',
    opacity: '0.72',
    lineHeight: '1.45',
  });
  beastsSection.content.appendChild(beastsHelpText);

  const BEASTS_MODE_DESCRIPTIONS: Record<BeastsMode, string> = {
    wild: 'Legendary beasts roam near their lairs and attack intruders.',
    calm: 'Beasts appear and can be hunted, but never attack first.',
    off: 'No legendary beasts this game.',
  };

  const beastsModeCards = new Map<BeastsMode, HTMLButtonElement>();
  const syncBeastsModeCards = (): void => {
    for (const [mode, button] of beastsModeCards.entries()) {
      syncChoiceButtonState(button, beastsModeSelected === mode);
    }
    beastsHelpText.textContent = BEASTS_MODE_DESCRIPTIONS[beastsModeSelected];
  };

  for (const mode of ['wild', 'calm', 'off'] as const) {
    const button = createChoiceButton(mode);
    button.dataset.beastsMode = mode;
    button.addEventListener('click', () => {
      if (!canEditSetup()) return;
      beastsModeSelected = mode;
      syncBeastsModeCards();
    });
    beastsModeCards.set(mode, button);
    beastsModeCardRow.appendChild(button);
  }
  syncBeastsModeCards();

  // City-state graduation (#497): a rare chance for a city-state to become a full civilization. Off unless chosen.
  let graduationSelected: 'off' | 'on' = 'off';
  const graduationSection = createSetupSection({
    title: 'City-State Graduation',
    description: 'City-states that thrive for a long time may rarely become full civilizations.',
  });
  hero.appendChild(graduationSection.section);
  const graduationRow = document.createElement('div');
  Object.assign(graduationRow.style, { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' });
  graduationSection.content.appendChild(graduationRow);
  const graduationHelp = document.createElement('p');
  Object.assign(graduationHelp.style, { margin: '8px 0 0', fontSize: '12px', opacity: '0.72', lineHeight: '1.45' });
  graduationSection.content.appendChild(graduationHelp);
  const GRADUATION_DESCRIPTIONS: Record<'off' | 'on', string> = {
    off: 'City-states stay city-states for the whole game.',
    on: 'Rarely, an old, well-developed, peaceful city-state becomes a new civilization with its own turns. At most one at a time, and a few per game.',
  };
  const graduationCards = new Map<'off' | 'on', HTMLButtonElement>();
  const syncGraduationCards = (): void => {
    for (const [value, button] of graduationCards.entries()) {
      syncChoiceButtonState(button, graduationSelected === value);
    }
    graduationHelp.textContent = GRADUATION_DESCRIPTIONS[graduationSelected];
  };
  for (const value of ['off', 'on'] as const) {
    const button = createChoiceButton(value);
    button.dataset.cityStateGraduation = value;
    button.addEventListener('click', () => {
      if (!canEditSetup()) return;
      graduationSelected = value;
      syncGraduationCards();
    });
    graduationCards.set(value, button);
    graduationRow.appendChild(button);
  }
  syncGraduationCards();

  // Turn-1 homeland choice (#1837): the player may pick between up to three good starting places. On unless switched off.
  let homelandSelected: 'off' | 'on' = 'on';
  const homelandSection = createSetupSection({
    title: 'Homeland Choice',
    description: 'On the first turn, choose where your civilization begins from a few good starting places.',
  });
  hero.appendChild(homelandSection.section);
  const homelandRow = document.createElement('div');
  Object.assign(homelandRow.style, { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' });
  homelandSection.content.appendChild(homelandRow);
  const homelandHelp = document.createElement('p');
  Object.assign(homelandHelp.style, { margin: '8px 0 0', fontSize: '12px', opacity: '0.72', lineHeight: '1.45' });
  homelandSection.content.appendChild(homelandHelp);
  const HOMELAND_DESCRIPTIONS: Record<'off' | 'on', string> = {
    off: 'You begin where the map places you.',
    on: 'You are offered up to three good places to begin and can pick one before founding your first city.',
  };
  const homelandCards = new Map<'off' | 'on', HTMLButtonElement>();
  const syncHomelandCards = (): void => {
    for (const [value, button] of homelandCards.entries()) {
      syncChoiceButtonState(button, homelandSelected === value);
    }
    homelandHelp.textContent = HOMELAND_DESCRIPTIONS[homelandSelected];
  };
  for (const value of ['off', 'on'] as const) {
    const button = createChoiceButton(value);
    button.dataset.homelandPicker = value;
    button.addEventListener('click', () => {
      if (!canEditSetup()) return;
      homelandSelected = value;
      syncHomelandCards();
    });
    homelandCards.set(value, button);
    homelandRow.appendChild(button);
  }
  syncHomelandCards();

  // Start style (design 2026-11-25, B3): how even the starting land is. Every start is livable in every style.
  let startStyleSelected: StartStyle = 'varied';
  const startStyleSection = createSetupSection({
    title: 'Start Style',
    description: 'How even the starting land is between civilizations. Every start is livable land in every style.',
  });
  hero.appendChild(startStyleSection.section);
  const startStyleRow = document.createElement('div');
  Object.assign(startStyleRow.style, { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '10px' });
  startStyleSection.content.appendChild(startStyleRow);
  const startStyleHelp = document.createElement('p');
  Object.assign(startStyleHelp.style, { margin: '8px 0 0', fontSize: '12px', opacity: '0.72', lineHeight: '1.45' });
  startStyleSection.content.appendChild(startStyleHelp);
  const startStyleCards = new Map<StartStyle, HTMLButtonElement>();
  const syncStartStyleCards = (): void => {
    for (const [value, button] of startStyleCards.entries()) {
      syncChoiceButtonState(button, startStyleSelected === value);
    }
    startStyleHelp.textContent = START_STYLE_DESCRIPTIONS[startStyleSelected];
  };
  for (const value of START_STYLE_ORDER) {
    const button = createChoiceButton(START_STYLE_LABELS[value]);
    button.dataset.startStyle = value;
    button.addEventListener('click', () => {
      if (!canEditSetup()) return;
      startStyleSelected = value;
      syncStartStyleCards();
    });
    startStyleCards.set(value, button);
    startStyleRow.appendChild(button);
  }
  syncStartStyleCards();

  let selectedCivId: string | null = null;
  let customCivilizations: CustomCivDefinition[] = [...(options?.initialCustomCivilizations ?? [])];
  let civDefinitions = getPlayableCivDefinitions({ customCivilizations });

  const syncCampaignReadiness = (): void => {
    const gameTitle = titleInput.value.trim();
    const selectedDefinition = civDefinitions.find(def => def.id === selectedCivId);
    civSummary.textContent = selectedDefinition
      ? `Leading civilization: ${selectedDefinition.name}`
      : 'No civilization selected yet';
    if (startFlight?.isPending()) return;
    const isDisabled = !selectedCivId || !gameTitle;
    setButtonDisabled(startButton, isDisabled);
    startButton.dataset.ready = isDisabled ? 'false' : 'true';
    delete startButton.dataset.confirmedHistorical;
    startButton.textContent = 'Start Campaign';
  };

  const selectCivilization = (civId: string): void => {
    if (!canEditSetup()) return;
    selectedCivId = civId;
    syncCampaignReadiness();
  };

  const openCivPicker = (): void => {
    replaceSetupOverlay(container, () => {
      createCivSelectPanel(container, {
        onSelect: selectCivilization,
        onCancel: () => {},
        onCreateCustomCiv: () => {
          if (!canEditSetup()) return;
          openCustomCivEditor();
        },
      }, {
        civDefinitions,
        primaryActionText: 'Confirm Civilization',
      });
    });
  };

  const openCustomCivEditor = (): void => {
    replaceSetupOverlay(container, () => {
      createCustomCivPanel(container, {
        onSave: async (definition) => {
          const loaded = (await callbacks.settings.loadSettings()) ?? createDefaultSettings('small');
          const authoritativeCustomCivilizations = mergeCustomCivDefinitions(
            customCivilizations,
            loaded.customCivilizations ?? [],
          );
          const existingDefinition = authoritativeCustomCivilizations.find(def => def.id === definition.id);
          const resolvedDefinition = existingDefinition && !customCivDefinitionsEqual(existingDefinition, definition)
            ? { ...definition, id: buildCustomCivId(definition.name, authoritativeCustomCivilizations) }
            : definition;
          customCivilizations = mergeCustomCivDefinitions(authoritativeCustomCivilizations, [resolvedDefinition]);
          await callbacks.settings.saveSettings({ ...loaded, customCivilizations });
          callbacks.onCustomCivilizationsChanged?.([...customCivilizations]);
          civDefinitions = getPlayableCivDefinitions({ customCivilizations });
          if (!canEditSetup()) return;
          syncCampaignReadiness();
          openCivPicker();
        },
        onCancel: () => {
          if (!canEditSetup()) return;
          openCivPicker();
        },
      }, {
        existingDefinitions: customCivilizations,
      });
    });
  };

  chooseCivButton.addEventListener('click', () => {
    if (!canEditSetup()) return;
    openCivPicker();
  });

  const buttonRow = document.createElement('div');
  buttonRow.style.cssText = 'display:flex;gap:12px;';

  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.addEventListener('click', () => {
    if (!canEditSetup()) return;
    setupState = 'closed';
    panel.remove();
    callbacks.onCancel();
  });
  buttonRow.appendChild(cancelButton);

  const startButton = createGameButton('Start Campaign', 'primary', { disabled: true });
  startButton.addEventListener('click', () => {
    if (!isSetupActive() || startFlight?.isPending()) return;
    if (!selectedCivId) {
      return;
    }
    const gameTitle = titleInput.value.trim();
    if (!gameTitle) {
      return;
    }
    const mapScript = mapScriptSelect.value as MapScript;
    const mapSize = mapSizeField.select.value as 'small' | 'medium' | 'large';
    const preview = selectAIRoster({
      definitions: civDefinitions,
      humanCivilizationTypeIds: [selectedCivId],
      count: Number(opponentsField.select.value),
      mapScript,
      mapSize,
      placementMode: selectedPlacementMode,
      seed: setupSeed,
    });
    const crowded = selectedPlacementMode === 'historical'
      && preview.minimumHistoricalDistance !== null
      && preview.minimumHistoricalDistance < 9;
    if (crowded && startButton.dataset.confirmedHistorical !== 'true') {
      startButton.dataset.confirmedHistorical = 'true';
      startButton.textContent = 'Start Crowded Historical Game';
      historicalWarning.hidden = false;
      historicalWarning.textContent = `Warning: previewed historical starts are only ${preview.minimumHistoricalDistance} hexes apart. Press again to confirm.`;
      return;
    }
    try {
      startFlight!.settle(callbacks.onStartSolo({
        civType: selectedCivId,
        mapSize,
        opponentCount: Number(opponentsField.select.value),
        gameTitle,
        customCivilizations,
        seed: setupSeed,
        mapScript,
        startPlacementMode: selectedPlacementMode,
        opponentChallenge: selectedOpponentChallenge,
        settingsOverrides: {
          beastsMode: beastsModeSelected,
          cityStateGraduation: graduationSelected,
          homelandPicker: homelandSelected,
          startStyle: startStyleSelected,
        },
      }), () => {
        setupState = 'closed';
        panel.remove();
      });
    } catch (error) {
      if (!(error instanceof GameCreationError)) throw error;
      historicalWarning.hidden = false;
      historicalWarning.textContent = error.message;
    }
  });
  buttonRow.appendChild(startButton);

  const historicalWarning = document.createElement('p');
  historicalWarning.dataset.role = 'campaign-historical-warning';
  historicalWarning.hidden = true;
  historicalWarning.style.cssText = 'color:#ffb870;font-size:12px;font-weight:bold;margin:0 0 8px;';
  shell.actions.appendChild(historicalWarning);
  startFlight = createSetupStartFlight({
    startButton,
    controls: () => Array.from(panel.querySelectorAll<HTMLButtonElement>('button')),
    busyTarget: panel,
    mount: (status, error) => shell.actions.append(status, error),
  });
  shell.actions.appendChild(buttonRow);

  titleInput.addEventListener('input', () => {
    if (!canEditSetup()) return;
    syncCampaignReadiness();
  });
  syncCampaignReadiness();
  markModal(panel, { cancel: cancelButton, initialFocus: titleInput });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
