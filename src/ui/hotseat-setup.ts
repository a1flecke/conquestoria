import { requireIndex } from '@/systems/record-entry';
import type {
  CustomCivDefinition,
  HotSeatConfig,
  HotSeatPlayer,
  MapScript,
  StartPlacementMode,
  StartStyle,
} from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import { GameCreationError, MAP_DIMENSIONS } from '@/core/game-state';
import { createSetupStartFlight } from '@/ui/setup-start-flight';
import { createCivSelectPanel } from './civ-select';
import { createCustomCivPanel } from './custom-civ-panel';
import { createDefaultSettings } from '@/core/game-state';
import { getPlayableCivDefinitions } from '@/systems/civ-registry';
import { buildCustomCivId, customCivDefinitionsEqual, mergeCustomCivDefinitions } from '@/systems/custom-civ-system';
import type { SaveRepository } from '@/app/ports';
import { markModal } from '@/ui/modal-contract';
import { createOpponentChallengeSelector } from '@/ui/opponent-challenge-selector';
import { createGameButton, setButtonDisabled, VARIANT_STYLES } from '@/ui/ui-kit';
import { getMaxCivilizationsForSetup } from '@/systems/geo-start-capacity';
import { selectAIRoster } from '@/systems/ai-roster-selection';
import { START_STYLE_DESCRIPTIONS, START_STYLE_LABELS, START_STYLE_ORDER } from '@/ui/start-style-copy';

export interface HotSeatSetupCallbacks {
  settings: Pick<SaveRepository, 'loadSettings' | 'saveSettings'>;
  /** May return a promise while geographic map data loads (#1456); the review screen shows the busy/error state. */
  onComplete: (config: HotSeatConfig, opponentChallenge?: OpponentChallenge) => void | Promise<void>;
  /** The map currently selected (the default on open, then each change): a background-prepare hint, see campaign-setup (#1456). */
  onMapScriptChosen?: (mapScript: MapScript) => void;
  onCancel: () => void;
  onCustomCivilizationsChanged?: (customCivilizations: CustomCivDefinition[]) => void;
}

export interface HotSeatSetupOptions {
  initialCustomCivilizations?: CustomCivDefinition[];
}

export function showHotSeatSetup(
  container: HTMLElement,
  callbacks: HotSeatSetupCallbacks,
  options?: HotSeatSetupOptions,
): void {
  const existing = document.getElementById('hotseat-setup');
  if (existing) existing.remove();

  const panel = document.createElement('div');
  panel.id = 'hotseat-setup';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(15,15,25,0.98);z-index:50;overflow-y:auto;padding:16px;display:flex;flex-direction:column;align-items:center;';

  let selectedMapSize: 'small' | 'medium' | 'large' | null = null;
  let selectedMapScript: MapScript = 'earth';
  // The default map is already a choice: let the owner start any background preparation now (#1456).
  callbacks.onMapScriptChosen?.(selectedMapScript);
  /** The placement the player chose; `selectedPlacementMode` is what the current map allows (design 2026-11-25). */
  let chosenPlacementMode: StartPlacementMode = 'balanced';
  let selectedPlacementMode: StartPlacementMode = 'balanced';
  /** Civilizations this map can start with separated, livable starts (design 2026-11-25). */
  const maxCivilizations = (): number =>
    getMaxCivilizationsForSetup(selectedMapScript, selectedMapSize!, selectedPlacementMode);
  /** Two humans and one AI is the smallest hot seat game. */
  const MIN_HOTSEAT_CIVILIZATIONS = 3;
  let selectedOpponentChallenge: OpponentChallenge = 'standard';
  let superweaponsSelected: 'off' | 'on' = 'on';
  let graduationSelected: 'off' | 'on' = 'off';
  let homelandSelected: 'off' | 'on' = 'on';
  /** Family members compete on one device, so hot seat starts default to Fair (design 2026-11-25, B3). */
  let startStyleSelected: StartStyle = 'fair';
  /** The one place the creation-time switches are assembled, so no writer can drop one of them. */
  const currentSettingsOverrides = () => ({
    superweapons: superweaponsSelected,
    cityStateGraduation: graduationSelected,
    homelandPicker: homelandSelected,
    startStyle: startStyleSelected,
  });
  let playerCount = 0;
  let aiCount = 1;
  const players: HotSeatPlayer[] = [];
  const chosenCivs: string[] = [];
  let customCivilizations: CustomCivDefinition[] = [...(options?.initialCustomCivilizations ?? [])];
  let civDefinitions = getPlayableCivDefinitions({ customCivilizations });

  // The civilization picker and the custom-civilization editor are mounted in the same layer as this wizard (not
  // inside it) so the shared focus contract manages them as the top screen (see campaign-setup.ts).
  const replaceSetupOverlay = (render: () => void): void => {
    container.querySelector('#custom-civ-panel')?.remove();
    container.querySelector('#civ-select')?.remove();
    render();
  };

  // Every stage re-renders this one panel, so the node that held focus is destroyed each time. A stage declares what
  // is true of it (its title, the control that goes back, where focus should start) and the shared contract does the
  // rest: Escape activates `cancel`, Tab stays inside, and focus lands on a real control instead of the page body.
  const stageReady = (stage: { title: string; cancel?: HTMLElement | null; initialFocus?: HTMLElement | null }): void => {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', stage.title);
    markModal(panel, { cancel: stage.cancel ?? undefined });
    panel.setAttribute('tabindex', '-1');
    (stage.initialFocus ?? panel).focus({ preventScroll: true });
  };

  showMapSizeStage();

  function showMapSizeStage() {
    const sizes = [
      { key: 'small' as const, label: 'Small', desc: '30x30', max: MAP_DIMENSIONS.small.maxPlayers },
      { key: 'medium' as const, label: 'Medium', desc: '50x50', max: MAP_DIMENSIONS.medium.maxPlayers },
      { key: 'large' as const, label: 'Large', desc: '80x80', max: MAP_DIMENSIONS.large.maxPlayers },
    ];

    panel.innerHTML = `
      <h1 style="font-size:22px;color:#e8c170;margin:24px 0 8px;text-align:center;">Hot Seat Setup</h1>
      <p style="font-size:13px;opacity:0.6;margin-bottom:24px;text-align:center;">Choose your map size</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap;justify-content:center;">
        ${sizes.map(s => `
          <button type="button" class="map-size-card" data-size="${s.key}" style="background:rgba(255,255,255,0.08);border:2px solid transparent;border-radius:12px;padding:20px;cursor:pointer;text-align:center;min-width:100px;transition:border-color 0.2s;color:#f4f1e8;font:inherit;">
            <span style="display:block;font-weight:bold;font-size:16px;color:#e8c170;" data-label="${s.key}"></span>
            <span style="display:block;font-size:12px;opacity:0.6;margin-top:4px;" data-desc="${s.key}"></span>
            <span style="display:block;font-size:11px;opacity:0.5;margin-top:4px;" data-max="${s.key}"></span>
          </button>
        `).join('')}
      </div>
      <div style="margin-top:20px;">
        <button id="hs-cancel" style="padding:10px 20px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:8px;color:white;cursor:pointer;font-size:13px;">Cancel</button>
      </div>
    `;

    // Fill in map size card text safely
    for (const s of sizes) {
      const labelEl = panel.querySelector(`[data-label="${s.key}"]`);
      if (labelEl) labelEl.textContent = s.label;
      const descEl = panel.querySelector(`[data-desc="${s.key}"]`);
      if (descEl) descEl.textContent = s.desc;
      const maxEl = panel.querySelector(`[data-max="${s.key}"]`);
      if (maxEl) maxEl.textContent = `Up to ${s.max} players`;
    }

    const spacingNote = document.createElement('p');
    spacingNote.dataset.role = 'hotseat-start-spacing-note';
    spacingNote.textContent = 'Anywhere placement keeps rival civilizations from beginning next door, including across the wrapped map edge.';
    spacingNote.style.cssText = 'font-size:12px;opacity:0.65;margin:16px 0 0;text-align:center;max-width:420px;line-height:1.45;';
    panel.querySelector('.map-size-card')?.parentElement?.insertAdjacentElement('afterend', spacingNote);

    // The root must be marked before the panel first reaches the layer so the focus manager sees it as modal.
    markModal(panel);
    container.appendChild(panel);

    panel.querySelectorAll('.map-size-card').forEach(card => {
      card.addEventListener('click', () => {
        selectedMapSize = (card as HTMLElement).dataset.size as 'small' | 'medium' | 'large';
        showMapTypeStage();
      });
    });

    panel.querySelector('#hs-cancel')?.addEventListener('click', () => {
      panel.remove();
      callbacks.onCancel();
    });
    stageReady({
      title: 'Hot Seat Setup',
      cancel: panel.querySelector<HTMLElement>('#hs-cancel'),
      initialFocus: panel.querySelector<HTMLElement>('.map-size-card'),
    });
  }

  function showMapTypeStage() {
    type MapScriptKey = 'earth' | 'old-world' | 'new-world' | 'balanced' | 'single-continent';
    const MAP_SCRIPT_ORDER: MapScriptKey[] = ['earth', 'old-world', 'new-world', 'balanced', 'single-continent'];
    const MAP_SCRIPT_LABELS: Record<MapScriptKey, { emoji: string; label: string; description: string }> = {
      earth: {
        emoji: '🌍',
        label: 'Earth',
        description: 'Real-world geography. Start anywhere on good, separated land, or in historical homelands.',
      },
      'old-world': {
        emoji: '🗺️',
        label: 'Old World',
        description: 'Europe, Asia, and Africa. Start anywhere on good land, or in historical homelands.',
      },
      'new-world': {
        emoji: '🌎',
        label: 'New World',
        description: 'North and South America. Start anywhere on good land, or in historical homelands.',
      },
      balanced: {
        emoji: '⚖️',
        label: 'Balanced',
        description: 'Procedurally generated. Each civilization receives an algorithmically fair share of terrain and resources. A cluster of luxury resources creates a natural conflict hotspot.',
      },
      'single-continent': {
        emoji: '🏝️',
        label: 'Continent',
        description: 'One large connected landmass with small islands in the surrounding ocean. Fast early contact between civilizations; islands reward naval exploration with bonus resources.',
      },
    };

    panel.innerHTML = '';

    const h1 = document.createElement('h1');
    h1.style.cssText = 'font-size:22px;color:#e8c170;margin:24px 0 8px;text-align:center;';
    h1.textContent = 'Choose Map Type';
    panel.appendChild(h1);

    const subtitle = document.createElement('p');
    subtitle.style.cssText = 'font-size:13px;opacity:0.6;margin-bottom:20px;text-align:center;';
    subtitle.textContent = 'Select the world your civilizations will inhabit';
    panel.appendChild(subtitle);

    const cardRow = document.createElement('div');
    cardRow.id = 'hs-map-type-row';
    cardRow.style.cssText = 'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;max-width:480px;width:100%;';
    panel.appendChild(cardRow);

    const descEl = document.createElement('p');
    descEl.dataset.role = 'map-script-description';
    descEl.style.cssText = 'font-size:12px;opacity:0.82;margin:12px 0;text-align:center;max-width:420px;line-height:1.45;';
    panel.appendChild(descEl);

    const placement = document.createElement('div');
    placement.dataset.role = 'start-placement-options';
    placement.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;justify-content:center;max-width:480px;';
    const balancedPlacement = createGameButton('Anywhere (Recommended)', 'secondary');
    balancedPlacement.dataset.placementMode = 'balanced';
    const historicalPlacement = createGameButton('Homelands (True Start)', 'secondary');
    historicalPlacement.dataset.placementMode = 'historical';
    placement.append(balancedPlacement, historicalPlacement);
    panel.appendChild(placement);

    const placementDescription = document.createElement('p');
    placementDescription.dataset.role = 'start-placement-description';
    placementDescription.style.cssText = 'font-size:12px;opacity:0.82;margin:8px 0;text-align:center;max-width:420px;line-height:1.45;';
    panel.appendChild(placementDescription);

    const syncPlacement = (): void => {
      const geographic = selectedMapScript === 'earth'
        || selectedMapScript === 'old-world'
        || selectedMapScript === 'new-world';
      placement.hidden = !geographic;
      placementDescription.hidden = !geographic;
      // Forced True Start lasts only while the selected map is too small; the players' own choice comes back after.
      const anywhereFits = !geographic
        || getMaxCivilizationsForSetup(selectedMapScript, selectedMapSize!, 'balanced') >= MIN_HOTSEAT_CIVILIZATIONS;
      setButtonDisabled(balancedPlacement, !anywhereFits);
      selectedPlacementMode = !geographic ? 'balanced' : anywhereFits ? chosenPlacementMode : 'historical';
      for (const button of [balancedPlacement, historicalPlacement]) {
        button.dataset.selected = button.dataset.placementMode === selectedPlacementMode
          ? 'true'
          : 'false';
        button.style.outline = button.dataset.selected === 'true' ? '2px solid #e8c170' : 'none';
      }
      placementDescription.textContent = selectedPlacementMode === 'balanced'
        ? 'Every civilization starts on good land, well apart from the others. Homelands are only a soft preference.'
        : 'Each civilization starts at its historical homeland, moved to the nearest livable land. Neighbors may start close together.';
      if (!anywhereFits) {
        placementDescription.textContent = `${MAP_SCRIPT_LABELS[selectedMapScript as MapScriptKey]?.label ?? 'This map'} (${selectedMapSize}) is too small for separated starts, so Homelands (True Start) is used. Pick a larger size for Anywhere placement.`;
      }
    };
    balancedPlacement.addEventListener('click', () => {
      chosenPlacementMode = 'balanced';
      syncPlacement();
    });
    historicalPlacement.addEventListener('click', () => {
      chosenPlacementMode = 'historical';
      syncPlacement();
    });

    const buttons = new Map<MapScriptKey, HTMLButtonElement>();

    const syncCards = (current: MapScriptKey): void => {
      for (const [script, btn] of buttons.entries()) {
        const sel = script === current;
        btn.dataset.selected = sel ? 'true' : 'false';
        btn.style.borderColor = sel ? '#e8c170' : 'rgba(255,255,255,0.18)';
        btn.style.background = sel ? 'rgba(232,193,112,0.16)' : 'rgba(255,255,255,0.08)';
        btn.style.color = sel ? '#f7f1d7' : '#f4f1e8';
      }
      descEl.textContent = MAP_SCRIPT_LABELS[current].description;
      syncPlacement();
    };

    for (const script of MAP_SCRIPT_ORDER) {
      const info = MAP_SCRIPT_LABELS[script];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.mapScript = script;
      btn.style.cssText = 'min-height:44px;padding:10px 8px;border-radius:12px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:#f4f1e8;cursor:pointer;font-size:13px;display:flex;flex-direction:column;align-items:center;gap:4px;';

      const emojiSpan = document.createElement('span');
      emojiSpan.style.fontSize = '18px';
      emojiSpan.textContent = info.emoji;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = info.label;

      btn.appendChild(emojiSpan);
      btn.appendChild(labelSpan);

      btn.addEventListener('click', () => {
        selectedMapScript = script;
        syncCards(script);
        callbacks.onMapScriptChosen?.(script);
      });

      buttons.set(script, btn);
      cardRow.appendChild(btn);
    }

    // Pre-select current choice so description is always visible on first render
    const preselect = MAP_SCRIPT_ORDER.includes(selectedMapScript as MapScriptKey)
      ? (selectedMapScript as MapScriptKey)
      : 'earth';
    syncCards(preselect);

    const nav = document.createElement('div');
    nav.style.cssText = 'margin-top:20px;display:flex;gap:12px;';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.id = 'hs-back-map-size';
    backBtn.style.cssText = 'padding:10px 20px;min-height:44px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:8px;color:white;cursor:pointer;font-size:13px;';
    backBtn.textContent = 'Back';
    backBtn.addEventListener('click', () => showMapSizeStage());

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.id = 'hs-map-type-next';
    nextBtn.style.cssText = 'padding:10px 24px;min-height:44px;background:rgba(232,193,112,0.3);border:2px solid #e8c170;border-radius:8px;color:#e8c170;cursor:pointer;font-size:14px;font-weight:bold;';
    nextBtn.textContent = 'Next';
    nextBtn.addEventListener('click', () => {
      showOpponentChallengeStage();
    });

    nav.appendChild(backBtn);
    nav.appendChild(nextBtn);
    panel.appendChild(nav);
    stageReady({ title: 'Choose Map Type', cancel: backBtn, initialFocus: buttons.get(preselect) });
  }

  function showOpponentChallengeStage() {
    panel.replaceChildren();

    const title = document.createElement('h1');
    title.textContent = 'Choose Opponent Challenge';
    title.style.cssText = 'font-size:22px;color:#e8c170;margin:24px 0 8px;text-align:center;';
    panel.appendChild(title);

    const subtitle = document.createElement('p');
    subtitle.textContent = 'Choose together before private player setup begins.';
    subtitle.style.cssText = 'font-size:13px;opacity:0.72;margin:0 0 20px;text-align:center;';
    panel.appendChild(subtitle);

    const selector = createOpponentChallengeSelector({
      selected: selectedOpponentChallenge,
      mode: 'new-game',
      onSelect: challenge => {
        selectedOpponentChallenge = challenge;
      },
    });
    selector.style.maxWidth = '840px';
    panel.appendChild(selector);

    const fairness = document.createElement('p');
    fairness.textContent = 'This choice applies to computer-controlled opponents for everyone in this campaign.';
    fairness.style.cssText = 'font-size:12px;opacity:0.78;margin:14px 0 0;text-align:center;line-height:1.45;';
    panel.appendChild(fairness);

    const nav = document.createElement('div');
    nav.style.cssText = 'margin-top:20px;display:flex;gap:12px;';
    const backButton = createGameButton('Back', 'ghost');
    backButton.id = 'hs-challenge-back';
    backButton.addEventListener('click', () => showMapTypeStage());
    const nextButton = createGameButton('Next', 'primary');
    nextButton.id = 'hs-challenge-next';
    nextButton.addEventListener('click', () => showPlayerCountStage());
    nav.append(backButton, nextButton);
    panel.appendChild(nav);
    stageReady({
      title: 'Choose Opponent Challenge',
      cancel: backButton,
      initialFocus: selector.querySelector<HTMLElement>('[aria-pressed="true"], button'),
    });
  }

  function showPlayerCountStage() {
    const max = maxCivilizations();

    const counts = Array.from({ length: Math.max(1, max - 2) }, (_, i) => i + 2);

    panel.innerHTML = `
      <h1 style="font-size:22px;color:#e8c170;margin:24px 0 8px;text-align:center;">How Many Players?</h1>
      <p style="font-size:13px;opacity:0.6;margin-bottom:16px;text-align:center;">Human players (choose AI opponents separately on the next screen)</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap;justify-content:center;">
        ${counts.map(n => `
          <button type="button" class="count-card" data-count="${n}" style="background:rgba(255,255,255,0.08);border:2px solid transparent;border-radius:12px;padding:16px 24px;cursor:pointer;text-align:center;transition:border-color 0.2s;color:#f4f1e8;font:inherit;">
            <span style="display:block;font-weight:bold;font-size:20px;color:#e8c170;" data-count-num="${n}"></span>
            <span style="display:block;font-size:11px;opacity:0.5;margin-top:4px;">players</span>
          </button>
        `).join('')}
      </div>
      <div style="margin-top:20px;">
        <button id="hs-back-size" style="padding:10px 20px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:8px;color:white;cursor:pointer;font-size:13px;">Back</button>
      </div>
    `;

    // Fill in player count numbers safely
    for (const n of counts) {
      const numEl = panel.querySelector(`[data-count-num="${n}"]`);
      if (numEl) numEl.textContent = String(n);
    }

    panel.querySelectorAll('.count-card').forEach(card => {
      card.addEventListener('click', () => {
        playerCount = parseInt((card as HTMLElement).dataset.count!, 10);
        showPlayerNamesStage();
      });
    });

    panel.querySelector('#hs-back-size')?.addEventListener('click', () => {
      showOpponentChallengeStage();
    });
    stageReady({
      title: 'How Many Players?',
      cancel: panel.querySelector<HTMLElement>('#hs-back-size'),
      initialFocus: panel.querySelector<HTMLElement>('.count-card'),
    });
  }

  function showPlayerNamesStage() {
    const defaultNames = Array.from({ length: playerCount }, (_, i) => `Player ${i + 1}`);

    panel.innerHTML = `
      <h1 style="font-size:22px;color:#e8c170;margin:24px 0 8px;text-align:center;">Player Names</h1>
      <p style="font-size:13px;opacity:0.6;margin-bottom:16px;text-align:center;">Enter names for each player</p>
      <div data-role="ai-count-options" style="margin-bottom:16px;text-align:center;">
        <div id="hs-ai-count-label" style="font-size:13px;color:#e8c170;margin-bottom:8px;">AI opponents</div>
        <div role="group" aria-labelledby="hs-ai-count-label" style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
          ${Array.from(
            { length: maxCivilizations() - playerCount },
            (_, index) => index + 1,
          ).map(count => `
            <button type="button" data-ai-count="${count}" style="min-height:44px;min-width:44px;padding:8px;background:rgba(255,255,255,0.08);color:white;border:1px solid rgba(255,255,255,0.2);border-radius:8px;">${count}</button>
          `).join('')}
        </div>
        <p style="font-size:11px;opacity:0.65;margin:6px 0 0;">Choose independently; map capacity is a limit, not a target.</p>
      </div>
      <div style="max-width:300px;width:100%;display:flex;flex-direction:column;gap:10px;">
        ${defaultNames.map((_name, i) => `
          <input class="player-name-input" data-idx="${i}" type="text"
            style="padding:10px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:white;font-size:14px;" />
        `).join('')}
      </div>
      <div style="margin-top:20px;display:flex;gap:12px;">
        <button id="hs-back-count" style="padding:10px 20px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:8px;color:white;cursor:pointer;font-size:13px;">Back</button>
        <button id="hs-names-next" style="padding:10px 24px;background:rgba(232,193,112,0.3);border:2px solid #e8c170;border-radius:8px;color:#e8c170;cursor:pointer;font-size:14px;font-weight:bold;">Next</button>
      </div>
    `;

    aiCount = Math.max(1, Math.min(
      aiCount,
      maxCivilizations() - playerCount,
    ));
    const syncAICount = (): void => {
      panel.querySelectorAll<HTMLButtonElement>('[data-ai-count]').forEach(button => {
        const selected = Number(button.dataset.aiCount) === aiCount;
        button.dataset.selected = selected ? 'true' : 'false';
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        button.style.borderColor = selected ? '#e8c170' : 'rgba(255,255,255,0.2)';
      });
    };
    panel.querySelectorAll<HTMLButtonElement>('[data-ai-count]').forEach(button => {
      button.addEventListener('click', () => {
        aiCount = Number(button.dataset.aiCount);
        syncAICount();
      });
    });
    syncAICount();

    // Set placeholder and value via DOM properties (not attributes) to avoid XSS
    const inputs = panel.querySelectorAll('.player-name-input') as NodeListOf<HTMLInputElement>;
    inputs.forEach((input, i) => {
      input.placeholder = requireIndex(defaultNames, i);
      input.value = requireIndex(defaultNames, i);
      input.setAttribute('aria-label', `Player ${i + 1} name`);
    });

    panel.querySelector('#hs-names-next')?.addEventListener('click', () => {
      const inputs = panel.querySelectorAll('.player-name-input') as NodeListOf<HTMLInputElement>;
      players.length = 0;
      inputs.forEach((input, i) => {
        const name = input.value.trim() || `Player ${i + 1}`;
        players.push({
          name,
          slotId: `player-${i + 1}`,
          civType: '', // filled during civ selection
          isHuman: true,
        });
      });
      showCivPickStage(0);
    });

    panel.querySelector('#hs-back-count')?.addEventListener('click', () => {
      showPlayerCountStage();
    });
    stageReady({
      title: 'Player Names',
      cancel: panel.querySelector<HTMLElement>('#hs-back-count'),
      initialFocus: panel.querySelector<HTMLElement>('.player-name-input'),
    });
  }

  function showCivPickStage(playerIdx: number) {
    panel.innerHTML = '';

    // Show pass-to screen first (except for first player)
    if (playerIdx > 0) {
      panel.innerHTML = `
        <div style="text-align:center;margin-top:60px;">
          <h2 style="font-size:20px;color:#e8c170;margin-bottom:8px;">Pass the device to</h2>
          <h1 style="font-size:28px;color:white;margin-bottom:24px;" data-text="hs-pass-name"></h1>
          <button id="hs-civ-ready" style="padding:14px 32px;border-radius:10px;background:#e8c170;border:none;color:#1a1a2e;font-weight:bold;font-size:16px;cursor:pointer;" data-text="hs-pass-btn"></button>
        </div>
      `;
      // Inject player name via textContent (user-entered, XSS risk)
      const passNameEl = panel.querySelector('[data-text="hs-pass-name"]');
      if (passNameEl) passNameEl.textContent = requireIndex(players, playerIdx).name;
      const passBtnEl = panel.querySelector('[data-text="hs-pass-btn"]');
      if (passBtnEl) passBtnEl.textContent = `I'm ${requireIndex(players, playerIdx).name}`;

      panel.querySelector('#hs-civ-ready')?.addEventListener('click', () => {
        showCivSelector(playerIdx);
      });
      stageReady({
        title: `Pass the device to ${requireIndex(players, playerIdx).name}`,
        initialFocus: panel.querySelector<HTMLElement>('#hs-civ-ready'),
      });
    } else {
      showCivSelector(playerIdx);
    }
  }

  function showCivSelector(playerIdx: number) {
    panel.innerHTML = '';

    const openCustomCivEditor = (): void => {
      replaceSetupOverlay(() => {
        createCustomCivPanel(container, {
          onSave: async (definition) => {
            const loaded = (await callbacks.settings.loadSettings()) ?? createDefaultSettings(selectedMapSize ?? 'small');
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
            showCivSelector(playerIdx);
          },
          onCancel: () => {
            showCivSelector(playerIdx);
          },
        }, {
          existingDefinitions: customCivilizations,
        });
      });
    };

    replaceSetupOverlay(() => {
      createCivSelectPanel(container, {
        onSelect: (civId: string) => {
          requireIndex(players, playerIdx).civType = civId;
          chosenCivs.push(civId);
          showPersonalChallengeStage(playerIdx);
        },
        onCreateCustomCiv: () => {
          openCustomCivEditor();
        },
      }, {
        disabledCivs: chosenCivs,
        headerText: `${requireIndex(players, playerIdx).name}, choose your civilization`,
        civDefinitions,
        // Every player now passes through the personal-difficulty screen next,
        // so this button never actually starts the game — label it "Next" so it
        // doesn't over-promise, even for the last player.
        primaryActionText: 'Next',
      });
    });
  }

  function showPersonalChallengeStage(playerIdx: number) {
    panel.innerHTML = '';

    const title = document.createElement('h1');
    title.textContent = 'Your Personal Difficulty';
    title.style.cssText = 'font-size:22px;color:#e8c170;margin:24px 0 8px;text-align:center;';
    panel.appendChild(title);

    const subtitle = document.createElement('p');
    subtitle.textContent = `${requireIndex(players, playerIdx).name}, this only affects crises and unrest for your own empire — it's private to you.`;
    subtitle.style.cssText = 'font-size:13px;opacity:0.72;margin:0 0 20px;text-align:center;max-width:420px;';
    panel.appendChild(subtitle);

    const selector = createOpponentChallengeSelector({
      selected: requireIndex(players, playerIdx).challenge ?? 'standard',
      mode: 'new-game',
      label: 'Your personal difficulty',
      onSelect: challenge => {
        requireIndex(players, playerIdx).challenge = challenge;
      },
    });
    selector.style.maxWidth = '840px';
    panel.appendChild(selector);

    const nav = document.createElement('div');
    nav.style.cssText = 'margin-top:20px;display:flex;gap:12px;';
    const nextButton = createGameButton(playerIdx + 1 < players.length ? 'Next Player' : 'Start Game', 'primary');
    nextButton.id = 'hs-personal-challenge-next';
    nextButton.addEventListener('click', () => {
      requireIndex(players, playerIdx).challenge ??= 'standard';
      if (playerIdx + 1 < players.length) {
        showCivPickStage(playerIdx + 1);
      } else {
        showFinalReview();
      }
    });
    nav.appendChild(nextButton);
    panel.appendChild(nav);
    stageReady({
      title: 'Your Personal Difficulty',
      initialFocus: selector.querySelector<HTMLElement>('[aria-pressed="true"], button'),
    });
  }

  function buildFinalConfig(): {
    config: HotSeatConfig;
    minimumHistoricalDistance: number | null;
    fallbackCivilizationTypeIds: string[];
  } {
    const humanPlayers = players.filter(player => player.isHuman);
    const selection = selectAIRoster({
      definitions: civDefinitions,
      humanCivilizationTypeIds: humanPlayers.map(player => player.civType),
      count: aiCount,
      mapScript: selectedMapScript,
      mapSize: selectedMapSize!,
      placementMode: selectedPlacementMode,
      seed: 'hotseat-roster-preview',
    });
    const aiPlayers = selection.civilizationTypeIds.map((id, index) => {
      const definition = civDefinitions.find(candidate => candidate.id === id);
      return {
        name: definition?.name ?? id,
        slotId: `ai-${index + 1}`,
        civType: id,
        isHuman: false,
      };
    });
    return {
      config: {
      playerCount: humanPlayers.length + aiPlayers.length,
      mapSize: selectedMapSize!,
      mapScript: selectedMapScript,
      startPlacementMode: selectedPlacementMode,
      players: [...humanPlayers, ...aiPlayers],
      customCivilizations,
      settingsOverrides: currentSettingsOverrides(),
      },
      minimumHistoricalDistance: selection.minimumHistoricalDistance,
      fallbackCivilizationTypeIds: selection.fallbackCivilizationTypeIds,
    };
  }

  function showFinalReview() {
    const review = buildFinalConfig();
    const humans = review.config.players.filter(player => player.isHuman);
    const ais = review.config.players.filter(player => !player.isHuman);
    const crowded = selectedPlacementMode === 'historical'
      && review.minimumHistoricalDistance !== null
      && review.minimumHistoricalDistance < 9;
    panel.replaceChildren();
    const title = document.createElement('h1');
    title.textContent = 'Review Campaign';
    title.style.cssText = 'font-size:22px;color:#e8c170;margin:24px 0 12px;text-align:center;';
    panel.appendChild(title);
    const summary = document.createElement('div');
    summary.dataset.role = 'hotseat-final-review';
    summary.style.cssText = 'max-width:520px;width:100%;background:rgba(255,255,255,0.06);border-radius:12px;padding:16px;line-height:1.6;';
    const lines = [
      `Map: ${selectedMapSize} ${selectedMapScript}`,
      `Starts: ${selectedPlacementMode === 'balanced' ? 'Anywhere' : 'Homelands (True Start)'}`,
      `Humans: ${humans.map(player => `${player.name} (${player.civType})`).join(', ')}`,
      `AI opponents (${ais.length}): ${ais.map(player => player.civType).join(', ')}`,
    ];
    for (const line of lines) {
      const row = document.createElement('p');
      row.textContent = line;
      row.style.margin = '0 0 6px';
      summary.appendChild(row);
    }
    if (review.fallbackCivilizationTypeIds.length > 0) {
      const fallback = document.createElement('p');
      fallback.textContent = `Fallback starts: ${review.fallbackCivilizationTypeIds.join(', ')}`;
      fallback.style.margin = '0 0 6px';
      summary.appendChild(fallback);
    }
    if (crowded) {
      const warning = document.createElement('p');
      warning.dataset.role = 'historical-crowding-warning';
      warning.textContent = `Warning: this roster has historical starts only ${review.minimumHistoricalDistance} hexes apart.`;
      warning.style.cssText = 'color:#ffb870;font-weight:bold;margin:10px 0 0;';
      summary.appendChild(warning);
    }
    panel.appendChild(summary);

    const superweaponsSection = document.createElement('div');
    superweaponsSection.style.cssText = 'max-width:520px;width:100%;margin-top:12px;';
    const superweaponsLabel = document.createElement('p');
    superweaponsLabel.textContent = 'Superweapons (nukes)';
    superweaponsLabel.style.cssText = 'margin:0 0 6px;font-size:12px;opacity:0.7;';
    superweaponsSection.appendChild(superweaponsLabel);
    const superweaponsRow = document.createElement('div');
    superweaponsRow.style.cssText = 'display:flex;gap:6px;';
    const superweaponsOptions: Array<{ value: 'on' | 'off'; label: string }> = [
      { value: 'on', label: 'On' },
      { value: 'off', label: 'Off' },
    ];
    const SUPERWEAPONS_DESCRIPTIONS: Record<'on' | 'off', string> = {
      on: 'Nuclear weapons research, arsenals, and launches are available this game.',
      off: 'No nuclear weapons this game -- the buildings and units stay in the tech tree for their ordinary yields, but capacity and launch are disabled. Changeable later from the pause menu Settings.',
    };
    const superweaponsHelpText = document.createElement('p');
    Object.assign(superweaponsHelpText.style, {
      margin: '6px 0 0',
      fontSize: '11px',
      opacity: '0.65',
      lineHeight: '1.4',
    });
    const superweaponsButtons = new Map<'on' | 'off', HTMLButtonElement>();
    const refreshSuperweaponsButtons = (): void => {
      for (const [value, button] of superweaponsButtons) {
        const style = value === superweaponsSelected ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary;
        Object.assign(button.style, style);
        button.setAttribute('aria-pressed', String(value === superweaponsSelected));
      }
      superweaponsHelpText.textContent = SUPERWEAPONS_DESCRIPTIONS[superweaponsSelected];
    };
    for (const option of superweaponsOptions) {
      const button = createGameButton(option.label, option.value === superweaponsSelected ? 'primary' : 'secondary');
      button.dataset.superweaponsOption = option.value;
      button.addEventListener('click', () => {
        superweaponsSelected = option.value;
        refreshSuperweaponsButtons();
        // review.config was already built by the time this card renders --
        // mutate it directly so a later click on Start picks up the change,
        // rather than the value frozen at buildFinalConfig() time.
        review.config.settingsOverrides = currentSettingsOverrides();
      });
      superweaponsButtons.set(option.value, button);
      superweaponsRow.appendChild(button);
    }
    refreshSuperweaponsButtons();
    superweaponsSection.appendChild(superweaponsRow);
    superweaponsSection.appendChild(superweaponsHelpText);
    panel.appendChild(superweaponsSection);

    const graduationSection = document.createElement('div');
    graduationSection.style.cssText = 'max-width:520px;width:100%;margin-top:12px;';
    const graduationLabel = document.createElement('p');
    graduationLabel.textContent = 'City-State Graduation';
    graduationLabel.style.cssText = 'margin:0 0 6px;font-size:12px;opacity:0.7;';
    graduationSection.appendChild(graduationLabel);
    const graduationRow = document.createElement('div');
    graduationRow.style.cssText = 'display:flex;gap:6px;';
    const GRADUATION_DESCRIPTIONS: Record<'off' | 'on', string> = {
      off: 'City-states stay city-states for the whole game.',
      on: 'Rarely, an old, well-developed, peaceful city-state becomes a new civilization with its own turns. At most one at a time, and a few per game.',
    };
    const graduationHelpText = document.createElement('p');
    Object.assign(graduationHelpText.style, { margin: '6px 0 0', fontSize: '11px', opacity: '0.65', lineHeight: '1.4' });
    const graduationButtons = new Map<'off' | 'on', HTMLButtonElement>();
    const refreshGraduationButtons = (): void => {
      for (const [value, button] of graduationButtons) {
        Object.assign(button.style, value === graduationSelected ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary);
        button.setAttribute('aria-pressed', String(value === graduationSelected));
      }
      graduationHelpText.textContent = GRADUATION_DESCRIPTIONS[graduationSelected];
    };
    for (const value of ['off', 'on'] as const) {
      const button = createGameButton(value === 'on' ? 'On' : 'Off', value === graduationSelected ? 'primary' : 'secondary');
      button.dataset.graduationOption = value;
      button.addEventListener('click', () => {
        graduationSelected = value;
        refreshGraduationButtons();
        review.config.settingsOverrides = currentSettingsOverrides();
      });
      graduationButtons.set(value, button);
      graduationRow.appendChild(button);
    }
    refreshGraduationButtons();
    graduationSection.appendChild(graduationRow);
    graduationSection.appendChild(graduationHelpText);
    panel.appendChild(graduationSection);

    // Turn-1 homeland choice (#1837): every human seat is offered up to three starting places on its first turn.
    const homelandSection = document.createElement('div');
    homelandSection.style.cssText = 'max-width:520px;width:100%;margin-top:12px;';
    const homelandLabel = document.createElement('p');
    homelandLabel.textContent = 'Homeland Choice';
    homelandLabel.style.cssText = 'margin:0 0 6px;font-size:12px;opacity:0.7;';
    homelandSection.appendChild(homelandLabel);
    const homelandRow = document.createElement('div');
    homelandRow.style.cssText = 'display:flex;gap:6px;';
    const HOMELAND_DESCRIPTIONS: Record<'off' | 'on', string> = {
      off: 'Every player begins where the map places them.',
      on: 'On their first turn each human player is offered up to three good places to begin and can pick one before founding a city.',
    };
    const homelandHelpText = document.createElement('p');
    Object.assign(homelandHelpText.style, { margin: '6px 0 0', fontSize: '11px', opacity: '0.65', lineHeight: '1.4' });
    const homelandButtons = new Map<'off' | 'on', HTMLButtonElement>();
    const refreshHomelandButtons = (): void => {
      for (const [value, button] of homelandButtons) {
        Object.assign(button.style, value === homelandSelected ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary);
        button.setAttribute('aria-pressed', String(value === homelandSelected));
      }
      homelandHelpText.textContent = HOMELAND_DESCRIPTIONS[homelandSelected];
    };
    for (const value of ['off', 'on'] as const) {
      const button = createGameButton(value === 'on' ? 'On' : 'Off', value === homelandSelected ? 'primary' : 'secondary');
      button.dataset.homelandOption = value;
      button.addEventListener('click', () => {
        homelandSelected = value;
        refreshHomelandButtons();
        review.config.settingsOverrides = currentSettingsOverrides();
      });
      homelandButtons.set(value, button);
      homelandRow.appendChild(button);
    }
    refreshHomelandButtons();
    homelandSection.appendChild(homelandRow);
    homelandSection.appendChild(homelandHelpText);
    panel.appendChild(homelandSection);

    // Start style (design 2026-11-25, B3): how even the starting land is. Every start is livable in every style.
    const startStyleSection = document.createElement('div');
    startStyleSection.style.cssText = 'max-width:520px;width:100%;margin-top:12px;';
    const startStyleLabel = document.createElement('p');
    startStyleLabel.textContent = 'Start Style';
    startStyleLabel.style.cssText = 'margin:0 0 6px;font-size:12px;opacity:0.7;';
    startStyleSection.appendChild(startStyleLabel);
    const startStyleRow = document.createElement('div');
    startStyleRow.style.cssText = 'display:flex;gap:6px;';
    const startStyleHelpText = document.createElement('p');
    Object.assign(startStyleHelpText.style, { margin: '6px 0 0', fontSize: '11px', opacity: '0.65', lineHeight: '1.4' });
    const startStyleButtons = new Map<StartStyle, HTMLButtonElement>();
    const refreshStartStyleButtons = (): void => {
      for (const [value, button] of startStyleButtons) {
        Object.assign(button.style, value === startStyleSelected ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary);
        button.setAttribute('aria-pressed', String(value === startStyleSelected));
      }
      startStyleHelpText.textContent = START_STYLE_DESCRIPTIONS[startStyleSelected];
    };
    for (const value of START_STYLE_ORDER) {
      const button = createGameButton(START_STYLE_LABELS[value], value === startStyleSelected ? 'primary' : 'secondary');
      button.dataset.startStyleOption = value;
      button.addEventListener('click', () => {
        startStyleSelected = value;
        refreshStartStyleButtons();
        review.config.settingsOverrides = currentSettingsOverrides();
      });
      startStyleButtons.set(value, button);
      startStyleRow.appendChild(button);
    }
    refreshStartStyleButtons();
    startStyleSection.appendChild(startStyleRow);
    startStyleSection.appendChild(startStyleHelpText);
    panel.appendChild(startStyleSection);

    const start = createGameButton(
      crowded ? 'Review Crowding Risk' : 'Start Game',
      'primary',
    );
    start.id = 'hs-review-start';
    start.style.marginTop = '16px';
    start.addEventListener('click', () => {
      if (crowded && start.dataset.confirmed !== 'true') {
        start.dataset.confirmed = 'true';
        start.textContent = 'Start Crowded Historical Game';
        return;
      }
      try {
        startFlight.settle(callbacks.onComplete(review.config, selectedOpponentChallenge), () => panel.remove());
      } catch (error) {
        if (!(error instanceof GameCreationError)) throw error;
        const message = document.createElement('p');
        message.dataset.role = 'setup-error';
        message.textContent = error.message;
        message.style.cssText = 'color:#ffb4ab;font-size:12px;font-weight:bold;margin:10px 0 0;';
        summary.appendChild(message);
      }
    });
    const startFlight = createSetupStartFlight({
      startButton: start,
      controls: () => [start],
      busyTarget: panel,
      mount: (status, error) => panel.append(status, error),
    });
    panel.appendChild(start);
    // No control is focused: the heading is announced first and Tab reaches the choices in reading order, so a stray
    // Enter cannot start the game before the roster has been read.
    stageReady({ title: 'Review Campaign' });
  }
}
