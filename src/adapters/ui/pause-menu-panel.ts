import type { AudioSettingsSnapshot, PauseMenuCallbacks } from '@/application/game-shell-panel-views';
import { createSavePanel } from '@/adapters/ui/save-panel';
import { createGuardedAsyncAction } from '@/adapters/ui/guarded-async-action';
import { markModal } from '@/adapters/ui/modal-contract';
import { createGameButton, VARIANT_STYLES } from '@/adapters/ui/ui-kit';
import { buildInvariantJournalSection } from '@/adapters/ui/invariant-journal-section';
import type { OpponentChallenge } from '@/core/types/ai';
import {
  OPPONENT_CHALLENGE_COPY,
  createOpponentChallengeSelector,
} from '@/adapters/ui/opponent-challenge-selector';

type PauseSectionFilter = 'all' | 'difficulty' | 'audio' | 'gameplay' | 'save-health';

interface PauseMenuViewState {
  announcement?: string;
  focusChallenge?: OpponentChallenge;
  personalAnnouncement?: string;
  focusPersonalChallenge?: OpponentChallenge;
  activeFilter?: PauseSectionFilter;
}

function buildHeader(turn: number, civName: string): HTMLElement {
  const header = document.createElement('div');
  Object.assign(header.style, {
    borderBottom: '1px solid rgba(255,255,255,0.15)',
    paddingBottom: '12px',
    marginBottom: '16px',
  });

  const title = document.createElement('h2');
  title.textContent = '⏸ Paused';
  Object.assign(title.style, { margin: '0 0 4px', fontSize: '18px', color: '#e8c170' });
  header.appendChild(title);

  const subtitle = document.createElement('p');
  subtitle.textContent = `Turn ${turn} · ${civName}`;
  Object.assign(subtitle.style, { margin: '0', fontSize: '13px', opacity: '0.7' });
  header.appendChild(subtitle);

  return header;
}

/** #544 MR2: All/Critical only/Off end-turn supply-warning delivery filter. */
function buildSupplyWarningSettings(callbacks: PauseMenuCallbacks): HTMLElement {
  const section = document.createElement('div');
  Object.assign(section.style, {
    borderTop: '1px solid rgba(255,255,255,0.1)',
    paddingTop: '12px',
    marginTop: '12px',
  });

  const heading = document.createElement('p');
  heading.textContent = 'Supply Warnings';
  Object.assign(heading.style, {
    margin: '0 0 8px',
    fontSize: '11px',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    opacity: '0.5',
    color: '#fff',
  });
  nameGroup(section, heading);
  section.appendChild(heading);

  const row = document.createElement('div');
  Object.assign(row.style, { display: 'flex', gap: '6px' });

  const options: Array<{ value: 'all' | 'critical' | 'off'; label: string }> = [
    { value: 'all', label: 'All' },
    { value: 'critical', label: 'Critical only' },
    { value: 'off', label: 'Off' },
  ];
  let selected = callbacks.supplyWarningPreference;
  const buttons = new Map<'all' | 'critical' | 'off', HTMLButtonElement>();

  // Repaints locally on click rather than waiting for the pause menu to
  // re-render from the top, matching this file's own `createOpponentChallengeSelector`
  // precedent (`refreshSelection`) -- an earlier draft only computed
  // `isActive` once at build time, so the button visibly never updated after
  // a click (`.claude/rules/ui-panels.md`'s "panel must refresh immediately"
  // rule), even though the underlying preference change itself worked.
  const refreshSelection = (): void => {
    for (const [value, button] of buttons) {
      const isActive = value === selected;
      const style = isActive ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary;
      Object.assign(button.style, style);
      button.setAttribute('aria-pressed', String(isActive));
    }
  };

  for (const option of options) {
    const button = createGameButton(option.label, option.value === selected ? 'primary' : 'secondary');
    button.dataset.supplyWarningOption = option.value;
    button.addEventListener('click', () => {
      selected = option.value;
      refreshSelection();
      callbacks.onChangeSupplyWarningPreference(option.value);
    });
    buttons.set(option.value, button);
    row.appendChild(button);
  }
  refreshSelection();
  section.appendChild(row);

  return section;
}

/** #545 MR7: mid-game superweapons on/off toggle. */
function buildSuperweaponsSettings(callbacks: PauseMenuCallbacks): HTMLElement {
  const section = document.createElement('div');
  Object.assign(section.style, {
    borderTop: '1px solid rgba(255,255,255,0.1)',
    paddingTop: '12px',
    marginTop: '12px',
  });

  const heading = document.createElement('p');
  heading.textContent = 'Superweapons';
  Object.assign(heading.style, {
    margin: '0 0 8px',
    fontSize: '11px',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    opacity: '0.5',
    color: '#fff',
  });
  nameGroup(section, heading);
  section.appendChild(heading);

  const row = document.createElement('div');
  Object.assign(row.style, { display: 'flex', gap: '6px' });

  const options: Array<{ value: 'off' | 'on'; label: string }> = [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ];
  let selected = callbacks.superweaponsPreference;
  const buttons = new Map<'off' | 'on', HTMLButtonElement>();

  const SUPERWEAPONS_DESCRIPTIONS: Record<'on' | 'off', string> = {
    on: 'Nuclear weapons research, arsenals, and launches are available this game.',
    off: 'No nuclear weapons this game -- the buildings and units stay in the tech tree for their ordinary yields, but capacity and launch are disabled.',
  };
  const helpText = document.createElement('p');
  Object.assign(helpText.style, {
    margin: '6px 0 0',
    fontSize: '11px',
    opacity: '0.65',
    lineHeight: '1.4',
  });

  const refreshSelection = (): void => {
    for (const [value, button] of buttons) {
      const isActive = value === selected;
      const style = isActive ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary;
      Object.assign(button.style, style);
      button.setAttribute('aria-pressed', String(isActive));
    }
    helpText.textContent = SUPERWEAPONS_DESCRIPTIONS[selected];
  };

  for (const option of options) {
    const button = createGameButton(option.label, option.value === selected ? 'primary' : 'secondary');
    button.dataset.superweaponsOption = option.value;
    button.addEventListener('click', () => {
      selected = option.value;
      refreshSelection();
      callbacks.onChangeSuperweaponsPreference(option.value);
    });
    buttons.set(option.value, button);
    row.appendChild(button);
  }
  refreshSelection();
  section.appendChild(row);
  section.appendChild(helpText);

  return section;
}

function buildAudioSettings(callbacks: PauseMenuCallbacks): HTMLElement {
  const s = callbacks.audioSettings;

  const section = document.createElement('div');
  Object.assign(section.style, {
    borderTop: '1px solid rgba(255,255,255,0.1)',
    paddingTop: '12px',
    marginTop: '12px',
  });

  const heading = document.createElement('p');
  heading.textContent = 'Audio';
  Object.assign(heading.style, {
    margin: '0 0 8px',
    fontSize: '11px',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    opacity: '0.5',
    color: '#fff',
  });
  nameGroup(section, heading);
  section.appendChild(heading);

  type AudioRow = {
    label: string;
    volumeKey: 'masterVolume' | 'musicVolume' | 'sfxVolume' | 'stingerVolume';
    enabledKey: (keyof AudioSettingsSnapshot & string) | '';
  };

  const rows: AudioRow[] = [
    { label: 'Master',  volumeKey: 'masterVolume',  enabledKey: '' },
    { label: 'Music',   volumeKey: 'musicVolume',   enabledKey: 'musicEnabled' },
    { label: 'SFX',     volumeKey: 'sfxVolume',     enabledKey: 'soundEnabled' },
    { label: 'Stinger', volumeKey: 'stingerVolume', enabledKey: 'stingerEnabled' },
  ];

  for (const row of rows) {
    const rowEl = document.createElement('div');
    Object.assign(rowEl.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      marginBottom: '6px',
    });

    const label = document.createElement('span');
    label.textContent = row.label;
    Object.assign(label.style, {
      fontSize: '13px',
      color: '#ccc',
      width: '52px',
      flexShrink: '0',
    });
    rowEl.appendChild(label);

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '1';
    slider.step = '0.05';
    slider.value = String(s[row.volumeKey]);
    Object.assign(slider.style, {
      flex: '1',
      minHeight: '44px',
      cursor: 'pointer',
      accentColor: '#e8c170',
    });
    slider.setAttribute('aria-label', `${row.label} volume`);

    const percent = document.createElement('span');
    percent.dataset.audioPercent = row.volumeKey;
    percent.textContent = `${Math.round(Number(slider.value) * 100)}%`;
    Object.assign(percent.style, {
      fontSize: '12px',
      color: '#e8c170',
      width: '36px',
      textAlign: 'right',
      flexShrink: '0',
      fontVariantNumeric: 'tabular-nums',
    });

    slider.addEventListener('input', () => {
      const value = Number(slider.value);
      percent.textContent = `${Math.round(value * 100)}%`;
      callbacks.onAudioSettingChange(row.volumeKey, value);
    });
    rowEl.appendChild(slider);
    rowEl.appendChild(percent);

    if (row.enabledKey) {
      const enabledKey = row.enabledKey;
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = Boolean(s[enabledKey]);
      toggle.setAttribute('aria-label', `${row.label} enabled`);
      Object.assign(toggle.style, {
        width: '20px',
        minHeight: '44px',   // height intentionally omitted — minHeight ensures tap target
        cursor: 'pointer',
        accentColor: '#e8c170',
      });
      toggle.addEventListener('change', () => {
        callbacks.onAudioSettingChange(enabledKey, toggle.checked);
      });
      rowEl.appendChild(toggle);
    }

    section.appendChild(rowEl);
  }

  return section;
}

function buildOpponentChallengeSettings(
  callbacks: PauseMenuCallbacks,
  announcement: string,
  onSelect: (challenge: OpponentChallenge) => void,
): HTMLElement {
  const section = document.createElement('section');
  section.dataset.opponentChallengeSettings = '';
  section.style.cssText = [
    'border-top:1px solid rgba(255,255,255,0.1)',
    'padding-top:12px',
    'margin-top:12px',
  ].join(';');

  const heading = document.createElement('p');
  heading.textContent = 'Opponent Challenge';
  heading.style.cssText = [
    'margin:0 0 8px',
    'font-size:11px',
    'text-transform:uppercase',
    'letter-spacing:0.08em',
    'opacity:0.65',
  ].join(';');
  section.appendChild(heading);

  const active = document.createElement('p');
  active.dataset.challengeActive = callbacks.opponentChallenge;
  active.textContent = `${OPPONENT_CHALLENGE_COPY[callbacks.opponentChallenge].label} active`;
  active.style.cssText = 'margin:0 0 4px;font-size:13px;font-weight:700;color:#e8c170;';
  section.appendChild(active);

  if (callbacks.pendingOpponentChallenge) {
    const pending = document.createElement('p');
    pending.dataset.challengePending = callbacks.pendingOpponentChallenge;
    pending.textContent = `${OPPONENT_CHALLENGE_COPY[callbacks.pendingOpponentChallenge].label} next round`;
    pending.style.cssText = 'margin:0 0 10px;font-size:12px;color:rgba(244,241,232,0.78);';
    section.appendChild(pending);
  }

  section.appendChild(createOpponentChallengeSelector({
    selected: callbacks.pendingOpponentChallenge ?? callbacks.opponentChallenge,
    mode: 'settings',
    onSelect,
  }));

  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = announcement;
  status.style.cssText = 'min-height:1.3em;margin:8px 0 0;font-size:12px;color:#d9c58b;';
  section.appendChild(status);
  return section;
}

function buildPersonalChallengeSettings(
  callbacks: PauseMenuCallbacks,
  announcement: string,
  onSelect: (challenge: OpponentChallenge) => void,
): HTMLElement {
  const section = document.createElement('section');
  section.dataset.personalChallengeSettings = '';
  section.style.cssText = [
    'border-top:1px solid rgba(255,255,255,0.1)',
    'padding-top:12px',
    'margin-top:12px',
  ].join(';');

  const heading = document.createElement('p');
  heading.textContent = 'Your Personal Difficulty';
  heading.style.cssText = [
    'margin:0 0 8px',
    'font-size:11px',
    'text-transform:uppercase',
    'letter-spacing:0.08em',
    'opacity:0.65',
  ].join(';');
  section.appendChild(heading);

  const help = document.createElement('p');
  help.textContent = 'Your personal difficulty — affects crises and unrest for your empire only. Applies at the start of your next turn.';
  help.style.cssText = 'margin:0 0 8px;font-size:11px;opacity:0.7;line-height:1.4;';
  section.appendChild(help);

  const active = document.createElement('p');
  active.dataset.personalChallengeActive = callbacks.personalChallenge;
  active.textContent = `${OPPONENT_CHALLENGE_COPY[callbacks.personalChallenge].label} active`;
  active.style.cssText = 'margin:0 0 4px;font-size:13px;font-weight:700;color:#e8c170;';
  section.appendChild(active);

  if (callbacks.pendingPersonalChallenge) {
    const pending = document.createElement('p');
    pending.dataset.personalChallengePending = callbacks.pendingPersonalChallenge;
    pending.textContent = `${OPPONENT_CHALLENGE_COPY[callbacks.pendingPersonalChallenge].label} (applies next turn)`;
    pending.style.cssText = 'margin:0 0 10px;font-size:12px;color:rgba(244,241,232,0.78);';
    section.appendChild(pending);
  }

  section.appendChild(createOpponentChallengeSelector({
    selected: callbacks.pendingPersonalChallenge ?? callbacks.personalChallenge,
    mode: 'settings',
    label: 'Your personal difficulty',
    onSelect,
  }));

  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = announcement;
  status.style.cssText = 'min-height:1.3em;margin:8px 0 0;font-size:12px;color:#d9c58b;';
  section.appendChild(status);
  return section;
}

interface PauseMenuMainViewOptions {
  announcement: string;
  onOpponentChallengeSelect: (challenge: OpponentChallenge) => void;
  personalAnnouncement: string;
  onPersonalChallengeSelect: (challenge: OpponentChallenge) => void;
  activeFilter: PauseSectionFilter;
  onFilterChange: (filter: PauseSectionFilter) => void;
}

let sectionSequence = 0;

/** Expose a settings block as a named group: its visible heading is the name of the controls under it. */
function nameGroup(section: HTMLElement, heading: HTMLElement): void {
  heading.id = `pause-section-${++sectionSequence}`;
  section.setAttribute('role', 'group');
  section.setAttribute('aria-labelledby', heading.id);
}

function buildMainView(
  panel: HTMLElement,
  body: HTMLElement,
  container: HTMLElement,
  callbacks: PauseMenuCallbacks,
  options: PauseMenuMainViewOptions,
): void {
  body.textContent = '';
  let viewActive = true;

  const resumeBtn = createGameButton('Return to Game', 'secondary');
  resumeBtn.style.width = '100%';
  resumeBtn.style.marginBottom = '8px';
  resumeBtn.addEventListener('click', () => {
    if (!viewActive || !container.contains(panel)) return;
    viewActive = false;
    panel.remove();
    callbacks.onResume();
  });
  body.appendChild(resumeBtn);
  // #1459: the shared focus contract. Focus starts on Return to Game, Tab stays in the menu, Escape returns to the game.
  markModal(panel, { cancel: resumeBtn, initialFocus: resumeBtn });

  const saveBtn = createGameButton('Save Game', 'secondary');
  saveBtn.style.width = '100%';
  saveBtn.style.marginBottom = '8px';
  const saveOpenError = document.createElement('p');
  saveOpenError.dataset.role = 'save-open-error';
  saveOpenError.setAttribute('role', 'alert');
  saveOpenError.hidden = true;
  Object.assign(saveOpenError.style, { margin: '0 0 8px', fontSize: '12px', color: '#f0a060' });
  type SaveOpenState = 'idle' | 'opening';
  let saveOpenState: SaveOpenState = 'idle';
  saveBtn.addEventListener('click', () => {
    if (!viewActive || saveOpenState !== 'idle' || !container.contains(saveBtn)) return;
    saveOpenState = 'opening';
    saveBtn.disabled = true;
    saveOpenError.hidden = true;
    saveOpenError.textContent = '';
    void createSavePanel(container, callbacks.saveStorage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      // The save panel owns its own dismissal: it closes only after this
      // resolves and surfaces a retryable error if it rejects (#1451).
      onSaveToSlot: (slotId, name) => callbacks.onSave(slotId, name),
    }, 'save')
      .then(() => {
        if (!viewActive || !container.contains(saveBtn)) {
          container.querySelector('#save-panel')?.remove();
        }
      })
      .catch(() => {
        if (!viewActive || !container.contains(saveOpenError)) return;
        saveOpenError.textContent = 'Could not open saved games. Please try again.';
        saveOpenError.hidden = false;
      })
      .finally(() => {
        saveOpenState = 'idle';
        if (container.contains(saveBtn)) saveBtn.disabled = false;
      });
  });
  body.append(saveBtn, saveOpenError);

  const bestiaryBtn = createGameButton('Bestiary', 'secondary');
  bestiaryBtn.style.width = '100%';
  bestiaryBtn.style.marginBottom = '8px';
  bestiaryBtn.addEventListener('click', () => {
    if (!viewActive || !container.contains(panel)) return;
    viewActive = false;
    panel.remove();
    callbacks.onOpenBestiary();
  });
  body.appendChild(bestiaryBtn);

  const newGameBtn = createGameButton('New Game…', 'secondary');
  newGameBtn.style.width = '100%';
  newGameBtn.addEventListener('click', () => {
    if (!viewActive || !container.contains(panel)) return;
    viewActive = false;
    buildConfirmView(panel, body, container, callbacks, options);
  });
  body.appendChild(newGameBtn);

  if (callbacks.onExportDiagnostics) {
    const exportDiagnostics = callbacks.onExportDiagnostics;
    const diagnosticsBtn = createGameButton('Export diagnostics', 'secondary');
    diagnosticsBtn.dataset.pauseAction = 'export-diagnostics';
    diagnosticsBtn.style.width = '100%';
    diagnosticsBtn.style.marginTop = '8px';
    const diagnosticsStatus = document.createElement('p');
    diagnosticsStatus.dataset.role = 'diagnostics-export-status';
    diagnosticsStatus.setAttribute('role', 'status');
    diagnosticsStatus.setAttribute('aria-live', 'polite');
    diagnosticsStatus.hidden = true;
    Object.assign(diagnosticsStatus.style, { margin: '6px 0 0', fontSize: '12px', color: '#d9c58b' });
    type DiagnosticsExportState = 'idle' | 'exporting';
    let exportState: DiagnosticsExportState = 'idle';
    diagnosticsBtn.addEventListener('click', () => {
      if (!viewActive || exportState !== 'idle' || !container.contains(diagnosticsBtn)) return;
      exportState = 'exporting';
      diagnosticsBtn.disabled = true;
      diagnosticsStatus.textContent = 'Exporting diagnostics…';
      diagnosticsStatus.hidden = false;
      void exportDiagnostics()
        .then(result => {
          if (!viewActive || !container.contains(diagnosticsBtn)) return;
          if (result.status === 'success') {
            diagnosticsStatus.textContent = 'Diagnostics exported.';
          } else if (result.status === 'cancelled') {
            diagnosticsStatus.textContent = '';
            diagnosticsStatus.hidden = true;
          } else {
            diagnosticsStatus.textContent = result.message;
          }
        })
        .catch(() => {
          if (!viewActive || !container.contains(diagnosticsBtn)) return;
          diagnosticsStatus.textContent = 'Could not export diagnostics.';
        })
        .finally(() => {
          exportState = 'idle';
          if (viewActive && container.contains(diagnosticsBtn)) {
            diagnosticsBtn.disabled = false;
          }
        });
    });
    body.append(diagnosticsBtn, diagnosticsStatus);
  }

  const filterBar = document.createElement('div');
  filterBar.dataset.pauseFilters = 'true';
  Object.assign(filterBar.style, {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    marginTop: '14px',
  });

  const isMainViewLive = (): boolean => viewActive && container.contains(panel);
  const viewCallbacks: PauseMenuCallbacks = {
    ...callbacks,
    get audioSettings() { return callbacks.audioSettings; },
    get supplyWarningPreference() { return callbacks.supplyWarningPreference; },
    get superweaponsPreference() { return callbacks.superweaponsPreference; },
    onChangeSupplyWarningPreference: preference => {
      if (!isMainViewLive()) return;
      callbacks.onChangeSupplyWarningPreference(preference);
    },
    onChangeSuperweaponsPreference: preference => {
      if (!isMainViewLive()) return;
      callbacks.onChangeSuperweaponsPreference(preference);
    },
    onAudioSettingChange: (key, value) => {
      if (!isMainViewLive()) return;
      callbacks.onAudioSettingChange(key, value);
    },
  };

  const opponentSection = buildOpponentChallengeSettings(
    viewCallbacks,
    options.announcement,
    challenge => {
      if (!isMainViewLive()) return;
      options.onOpponentChallengeSelect(challenge);
    },
  );
  opponentSection.dataset.pauseSection = 'difficulty';

  const personalSection = buildPersonalChallengeSettings(
    viewCallbacks,
    options.personalAnnouncement,
    challenge => {
      if (!isMainViewLive()) return;
      options.onPersonalChallengeSelect(challenge);
    },
  );
  personalSection.dataset.pauseSection = 'difficulty';

  // Spec 3: per-channel audio settings
  const audioSection = buildAudioSettings(viewCallbacks);
  audioSection.dataset.pauseSection = 'audio';

  // #544 MR2: supply warning delivery preference & #545 MR7: superweapons
  const supplySection = buildSupplyWarningSettings(viewCallbacks);
  supplySection.dataset.pauseSection = 'gameplay';
  const superweaponsSection = buildSuperweaponsSettings(viewCallbacks);
  superweaponsSection.dataset.pauseSection = 'gameplay';

  // #1995: the device-local save-check log, readable so a broken save can be reported.
  const saveHealthSection = buildInvariantJournalSection(callbacks.saveHealth);
  saveHealthSection.dataset.pauseSection = 'save-health';

  const settingSections = [
    opponentSection,
    personalSection,
    audioSection,
    supplySection,
    superweaponsSection,
    saveHealthSection,
  ];
  const filterDefs: Array<{ id: PauseSectionFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'difficulty', label: 'Difficulty' },
    { id: 'audio', label: 'Audio' },
    { id: 'gameplay', label: 'Gameplay' },
    { id: 'save-health', label: 'Save Health' },
  ];
  const filterButtons: HTMLButtonElement[] = [];
  let activeFilter: PauseSectionFilter = options.activeFilter;

  const applyFilter = (next: PauseSectionFilter): void => {
    activeFilter = next;
    options.onFilterChange(next);
    for (const btn of filterButtons) {
      const isActive = btn.dataset.pauseFilter === activeFilter;
      btn.setAttribute('aria-pressed', String(isActive));
      Object.assign(btn.style, isActive ? VARIANT_STYLES.primary : VARIANT_STYLES.secondary);
    }
    for (const sec of settingSections) {
      const visible = activeFilter === 'all' || sec.dataset.pauseSection === activeFilter;
      sec.hidden = !visible;
      sec.style.display = visible ? '' : 'none';
    }
  };

  for (const def of filterDefs) {
    const btn = createGameButton(def.label, def.id === activeFilter ? 'primary' : 'secondary');
    btn.dataset.pauseFilter = def.id;
    btn.style.borderRadius = '999px';
    btn.style.padding = '0 12px';
    btn.style.fontSize = '12px';
    btn.addEventListener('click', () => {
      if (!isMainViewLive()) return;
      applyFilter(def.id);
    });
    filterBar.appendChild(btn);
    filterButtons.push(btn);
  }

  body.appendChild(filterBar);
  for (const sec of settingSections) body.appendChild(sec);
  applyFilter(activeFilter);

  // Returning from the new-game confirmation replaces the body, so the focused control is gone.
  if (panel.isConnected && !panel.contains(panel.ownerDocument.activeElement)) resumeBtn.focus();
}

function buildConfirmView(
  panel: HTMLElement,
  body: HTMLElement,
  container: HTMLElement,
  callbacks: PauseMenuCallbacks,
  options: PauseMenuMainViewOptions,
): void {
  body.textContent = '';

  const question = document.createElement('p');
  question.textContent = 'Start a new game?';
  Object.assign(question.style, { margin: '0 0 6px', fontWeight: 'bold', fontSize: '15px' });
  body.appendChild(question);

  const detail = document.createElement('p');
  detail.textContent = `You have unsaved progress on turn ${callbacks.turn}. Save before leaving?`;
  Object.assign(detail.style, { margin: '0 0 16px', fontSize: '13px', opacity: '0.75' });
  body.appendChild(detail);

  const saveAndStart = createGameButton('Save & Start New Game', 'primary');
  saveAndStart.style.width = '100%';
  saveAndStart.style.marginBottom = '8px';
  body.appendChild(saveAndStart);

  type ConfirmViewState = 'active' | 'resolved';
  let confirmState: ConfirmViewState = 'active';

  const discardAndStart = createGameButton('Discard & Start New Game', 'danger');
  discardAndStart.style.width = '100%';
  discardAndStart.style.marginBottom = '8px';
  body.appendChild(discardAndStart);

  const cancelBtn = createGameButton('Cancel', 'ghost');
  cancelBtn.style.width = '100%';
  body.appendChild(cancelBtn);
  // Escape answers "Cancel" and focus starts on it, never on a destructive choice.
  markModal(panel, { cancel: cancelBtn, initialFocus: cancelBtn });
  if (panel.isConnected) cancelBtn.focus();

  const saveStatus = document.createElement('div');
  saveStatus.dataset.role = 'autosave-status';
  saveStatus.setAttribute('role', 'status');
  saveStatus.setAttribute('aria-live', 'polite');
  Object.assign(saveStatus.style, { marginTop: '8px', fontSize: '12px', color: '#e8c170' });
  const saveError = document.createElement('div');
  saveError.dataset.role = 'autosave-error';
  saveError.setAttribute('role', 'alert');
  saveError.hidden = true;
  Object.assign(saveError.style, { marginTop: '8px', fontSize: '12px', color: '#f0a060' });
  body.appendChild(saveStatus);
  body.appendChild(saveError);

  // #1451: the new campaign starts only after the autosave fulfils. A rejection
  // keeps this view (and the current campaign), explains itself and allows retry.
  const autosaveAction = createGuardedAsyncAction({
    controls: () => [saveAndStart, discardAndStart, cancelBtn],
    busyTarget: body,
    status: saveStatus,
    error: saveError,
    pendingMessage: 'Saving your game…',
    failureMessage: 'Could not save your game, so your current campaign was kept. Try again, or choose Discard or Cancel.',
    focusOnError: () => saveAndStart,
    diagnosticsContext: 'pause-menu:autosave-before-new-game',
    diagnosticsKind: 'save-failure',
  });
  discardAndStart.addEventListener('click', () => {
    if (confirmState !== 'active' || autosaveAction.isPending() || !container.contains(panel)) return;
    confirmState = 'resolved';
    panel.remove();
    callbacks.onNewGame();
  });
  cancelBtn.addEventListener('click', () => {
    if (confirmState !== 'active' || autosaveAction.isPending() || !container.contains(panel)) return;
    confirmState = 'resolved';
    buildMainView(panel, body, container, callbacks, options);
  });
  saveAndStart.addEventListener('click', () => {
    if (confirmState !== 'active' || autosaveAction.isPending() || !container.contains(panel)) return;
    void autosaveAction.run(() => callbacks.autoSave()).then(saved => {
      if (!saved || confirmState !== 'active' || !container.contains(panel)) return;
      confirmState = 'resolved';
      panel.remove();
      callbacks.onNewGame();
    });
  });
}

function renderPauseMenu(
  container: HTMLElement,
  callbacks: PauseMenuCallbacks,
  viewState: PauseMenuViewState,
): HTMLElement {
  container.querySelector('#pause-menu')?.remove();
  document.getElementById('pause-menu')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'pause-menu';
  Object.assign(overlay.style, {
    position: 'absolute',
    inset: '0',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: '55',
    background: 'rgba(0,0,0,0.5)',
  });

  const panel = document.createElement('div');
  Object.assign(panel.style, {
    background: 'rgba(18,18,30,0.97)',
    border: '1px solid rgba(255,255,255,0.2)',
    borderRadius: '12px',
    padding: '20px',
    width: 'min(760px, calc(100vw - 32px))',
    maxHeight: 'min(90dvh, 760px)',
    overflowY: 'auto',
    color: '#f4f1e8',
  });

  panel.appendChild(buildHeader(callbacks.turn, callbacks.civName));

  const body = document.createElement('div');
  panel.appendChild(body);
  overlay.appendChild(panel);
  container.appendChild(overlay);

  let currentFilter: PauseSectionFilter = viewState.activeFilter ?? 'all';
  let liveAudioSettings: AudioSettingsSnapshot = { ...callbacks.audioSettings };
  let liveSupplyWarning = callbacks.supplyWarningPreference;
  let liveSuperweapons = callbacks.superweaponsPreference;
  const currentCallbacks = (): PauseMenuCallbacks => ({
    ...callbacks,
    audioSettings: { ...liveAudioSettings },
    supplyWarningPreference: liveSupplyWarning,
    superweaponsPreference: liveSuperweapons,
  });
  const trackedCallbacks: PauseMenuCallbacks = {
    ...callbacks,
    get audioSettings(): AudioSettingsSnapshot { return { ...liveAudioSettings }; },
    get supplyWarningPreference() { return liveSupplyWarning; },
    get superweaponsPreference() { return liveSuperweapons; },
    onChangeSupplyWarningPreference: preference => {
      liveSupplyWarning = preference;
      callbacks.onChangeSupplyWarningPreference(preference);
    },
    onChangeSuperweaponsPreference: preference => {
      liveSuperweapons = preference;
      callbacks.onChangeSuperweaponsPreference(preference);
    },
    onAudioSettingChange: (key, value) => {
      liveAudioSettings = { ...liveAudioSettings, [key]: value };
      callbacks.onAudioSettingChange(key, value);
    },
  };

  buildMainView(overlay, body, container, trackedCallbacks, {
    announcement: viewState.announcement ?? '',
    activeFilter: currentFilter,
    onFilterChange: filter => {
      currentFilter = filter;
    },
    onOpponentChallengeSelect: challenge => {
      callbacks.onOpponentChallengeChange(challenge);
      const pendingOpponentChallenge = challenge === callbacks.opponentChallenge
        ? undefined
        : challenge;
      renderPauseMenu(
        container,
        { ...currentCallbacks(), pendingOpponentChallenge },
        {
          announcement: pendingOpponentChallenge
            ? `${OPPONENT_CHALLENGE_COPY[challenge].label} will apply next round`
            : `${OPPONENT_CHALLENGE_COPY[challenge].label} remains active`,
          personalAnnouncement: viewState.personalAnnouncement ?? '',
          focusChallenge: challenge,
          activeFilter: currentFilter,
        },
      );
    },
    personalAnnouncement: viewState.personalAnnouncement ?? '',
    onPersonalChallengeSelect: challenge => {
      callbacks.onPersonalChallengeChange(challenge);
      const pendingPersonalChallenge = challenge === callbacks.personalChallenge
        ? undefined
        : challenge;
      renderPauseMenu(
        container,
        { ...currentCallbacks(), pendingPersonalChallenge },
        {
          announcement: viewState.announcement ?? '',
          personalAnnouncement: pendingPersonalChallenge
            ? `${OPPONENT_CHALLENGE_COPY[challenge].label} applies next turn`
            : `${OPPONENT_CHALLENGE_COPY[challenge].label} remains active`,
          focusPersonalChallenge: challenge,
          activeFilter: currentFilter,
        },
      );
    },
  });

  if (viewState.focusChallenge) {
    overlay.querySelector<HTMLButtonElement>(
      `[data-opponent-challenge-settings] [data-challenge="${viewState.focusChallenge}"]`,
    )?.focus();
  }
  if (viewState.focusPersonalChallenge) {
    overlay.querySelector<HTMLButtonElement>(
      `[data-personal-challenge-settings] [data-challenge="${viewState.focusPersonalChallenge}"]`,
    )?.focus();
  }

  return overlay;
}

export function showPauseMenu(
  container: HTMLElement,
  callbacks: PauseMenuCallbacks,
): HTMLElement {
  return renderPauseMenu(container, callbacks, {});
}
