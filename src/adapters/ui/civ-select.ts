import { requireIndex } from '@/kernel/record-entry';
import { CIV_DEFINITIONS, type CivDefinition } from '@/domain/civs';
import { createRng } from '@/kernel/deterministic-rng';
import { markModal } from '@/adapters/ui/modal-contract';
import { createSetupShell } from '@/adapters/ui/setup-shell';
import { createGameButton, setButtonDisabled } from '@/adapters/ui/ui-kit';

export interface CivSelectCallbacks {
  onSelect: (civId: string) => void;
  onCreateCustomCiv?: () => void;
  onCancel?: () => void;
}

export interface CivSelectOptions {
  disabledCivs?: string[];
  headerText?: string;
  civDefinitions?: CivDefinition[];
  primaryActionText?: string;
}

export function createCivSelectPanel(
  container: HTMLElement,
  callbacks: CivSelectCallbacks,
  options?: CivSelectOptions,
): HTMLElement {
  container.querySelector('#civ-select')?.remove();
  document.getElementById('civ-select')?.remove();

  const disabledCivs = options?.disabledCivs ?? [];
  const headerText = options?.headerText ?? 'Choose Your Civilization';
  const civDefinitions = options?.civDefinitions ?? CIV_DEFINITIONS;
  const primaryActionText = options?.primaryActionText ?? 'Start Game';
  const shell = createSetupShell({
    panelId: 'civ-select',
    eyebrow: 'Solo Campaign',
    title: headerText,
    subtitle: 'Each civilization has a distinct bonus that shapes your opening strategy.',
  });
  const panel = shell.surface;

  type CivSelectState = 'active' | 'resolved';
  let pickerState: CivSelectState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  const isPickerActive = (): boolean => pickerState === 'active' && isMounted();

  let selectedCiv: string | null = null;

  let searchInput: HTMLInputElement | null = null;
  let searchCount: HTMLDivElement | null = null;
  let emptyState: HTMLDivElement | null = null;
  if (civDefinitions.length >= 4) {
    const searchRow = document.createElement('div');
    Object.assign(searchRow.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      width: '100%',
      marginBottom: '12px',
      flexWrap: 'wrap',
    });

    searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.dataset.civSearch = 'true';
    searchInput.setAttribute('aria-label', 'Search civilizations');
    searchInput.placeholder = 'Search civilizations by name, bonus, or trait…';
    Object.assign(searchInput.style, {
      flex: '1 1 220px',
      minHeight: '44px',
      padding: '0 12px',
      borderRadius: '10px',
      border: '1px solid rgba(232,193,112,0.35)',
      background: 'rgba(10,14,26,0.75)',
      color: '#f4f1e8',
      font: 'inherit',
      boxSizing: 'border-box',
    });
    searchRow.appendChild(searchInput);

    searchCount = document.createElement('div');
    searchCount.dataset.civSearchCount = 'true';
    searchCount.setAttribute('aria-live', 'polite');
    Object.assign(searchCount.style, {
      fontSize: '12px',
      color: '#bfcbd8',
      whiteSpace: 'nowrap',
    });
    searchRow.appendChild(searchCount);
    shell.body.appendChild(searchRow);
  }

  const grid = document.createElement('div');
  Object.assign(grid.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(2,1fr)',
    gap: '12px',
    width: '100%',
  });
  shell.body.appendChild(grid);

  if (searchInput) {
    const activeSearchInput = searchInput;
    emptyState = document.createElement('div');
    emptyState.dataset.civEmpty = 'true';
    emptyState.hidden = true;
    Object.assign(emptyState.style, {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: '10px',
      padding: '18px 12px',
      color: '#bfcbd8',
      fontSize: '13px',
    });
    const emptyText = document.createElement('div');
    emptyText.textContent = 'No civilizations match that search.';
    const clearBtn = createGameButton('Clear search', 'secondary');
    clearBtn.dataset.action = 'clear-civ-search';
    clearBtn.addEventListener('click', () => {
      if (!isPickerActive()) return;
      activeSearchInput.value = '';
      applySearchFilter();
      activeSearchInput.focus();
    });
    emptyState.append(emptyText, clearBtn);
    shell.body.appendChild(emptyState);
  }

  const cards: HTMLElement[] = [];
  const cardSearchText = new Map<HTMLElement, string>();

  function applySearchFilter(): void {
    const query = searchInput?.value.trim().toLowerCase() ?? '';
    let visible = 0;
    for (const card of cards) {
      const haystack = cardSearchText.get(card) ?? '';
      const matches = query.length === 0 || haystack.includes(query);
      card.hidden = !matches;
      if (matches) visible += 1;
    }
    if (searchCount) {
      searchCount.textContent = query.length > 0 ? `Showing ${visible} of ${cards.length}` : '';
    }
    if (emptyState) {
      emptyState.hidden = visible > 0;
    }
  }

  searchInput?.addEventListener('input', () => {
    if (!isPickerActive()) return;
    applySearchFilter();
  });
  for (const civ of civDefinitions) {
    // A real button, not a clickable div: a div with only a click handler cannot be focused or activated from the
    // keyboard, which left "Surprise Me" as the only way to pick a civilization without a pointer (#1459).
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'civ-card';
    card.dataset.civId = civ.id;
    card.dataset.selected = 'false';
    card.style.background = 'rgba(255,255,255,0.08)';
    card.style.border = '2px solid transparent';
    card.style.borderRadius = '12px';
    card.style.padding = '14px';
    card.style.cursor = 'pointer';
    card.style.transition = 'border-color 0.2s';
    card.style.minHeight = '44px';
    card.style.minWidth = '44px';
    card.style.color = '#f4f1e8';
    card.style.font = 'inherit';
    card.style.textAlign = 'left';
    card.setAttribute('aria-pressed', 'false');

    const isDisabled = disabledCivs.includes(civ.id);
    if (isDisabled) {
      card.style.opacity = '0.3';
      card.style.pointerEvents = 'none';
      card.disabled = true;
    }

    const accent = document.createElement('span');
    accent.style.display = 'block';
    accent.style.width = '100%';
    accent.style.height = '4px';
    accent.style.background = civ.color;
    accent.style.borderRadius = '2px';
    accent.style.marginBottom = '10px';
    card.appendChild(accent);

    const name = document.createElement('span');
    name.style.display = 'block';
    name.textContent = civ.name;
    name.style.fontWeight = 'bold';
    name.style.fontSize = '15px';
    name.style.color = civ.color;
    card.appendChild(name);

    const bonusName = document.createElement('span');
    bonusName.style.display = 'block';
    bonusName.textContent = civ.bonusName;
    bonusName.style.fontSize = '12px';
    bonusName.style.color = '#e8c170';
    bonusName.style.marginTop = '4px';
    card.appendChild(bonusName);

    const bonusDescription = document.createElement('span');
    bonusDescription.style.display = 'block';
    bonusDescription.textContent = civ.bonusDescription;
    bonusDescription.style.fontSize = '11px';
    bonusDescription.style.opacity = '0.7';
    bonusDescription.style.marginTop = '4px';
    card.appendChild(bonusDescription);

    const traits = document.createElement('span');
    traits.style.display = 'block';
    traits.textContent = civ.personality.traits.join(', ');
    traits.style.fontSize = '10px';
    traits.style.opacity = '0.4';
    traits.style.marginTop = '6px';
    card.appendChild(traits);

    card.addEventListener('click', () => {
      if (isDisabled || card.disabled || !isPickerActive()) return;
      selectedCiv = civ.id;
      for (const otherCard of cards) {
        otherCard.style.borderColor = 'transparent';
        otherCard.dataset.selected = 'false';
        otherCard.setAttribute('aria-pressed', 'false');
      }
      card.style.borderColor = '#e8c170';
      card.dataset.selected = 'true';
      card.setAttribute('aria-pressed', 'true');
      setButtonDisabled(startButton, false);
    });

    cards.push(card);
    cardSearchText.set(
      card,
      `${civ.name} ${civ.bonusName} ${civ.bonusDescription} ${civ.personality.traits.join(' ')}`.toLowerCase(),
    );
    grid.appendChild(card);
  }

  const actionBar = document.createElement('div');
  Object.assign(actionBar.style, {
    display: 'flex',
    gap: '12px',
    flexWrap: 'wrap',
    justifyContent: 'center',
  });
  shell.actions.appendChild(actionBar);

  let cancelButton: HTMLButtonElement | null = null;
  if (callbacks.onCancel) {
    cancelButton = createGameButton('Back', 'ghost');
    cancelButton.dataset.action = 'cancel-civ-select';
    cancelButton.addEventListener('click', () => {
      if (!isPickerActive()) return;
      pickerState = 'resolved';
      panel.remove();
      callbacks.onCancel?.();
    });
    actionBar.appendChild(cancelButton);
  }

  const randomButton = createGameButton('Surprise Me', 'secondary');
  randomButton.id = 'civ-random';
  actionBar.appendChild(randomButton);

  if (callbacks.onCreateCustomCiv) {
    const createCustomButton = createGameButton('Create Custom Civilization', 'secondary');
    createCustomButton.dataset.action = 'create-custom-civ';
    createCustomButton.addEventListener('click', () => {
      if (!isPickerActive()) return;
      callbacks.onCreateCustomCiv?.();
    });
    actionBar.appendChild(createCustomButton);
  }

  const startButton = createGameButton(primaryActionText, 'primary', { disabled: true });
  startButton.id = 'civ-start';
  actionBar.appendChild(startButton);

  randomButton.addEventListener('click', () => {
    if (!isPickerActive()) return;
    const available = civDefinitions.filter(civ => !disabledCivs.includes(civ.id));
    if (available.length === 0) return;
    const pickRng = createRng(`civ-pick-${Date.now()}`);
    const randomIdx = Math.floor(pickRng() * available.length);
    selectedCiv = requireIndex(available, randomIdx).id;
    for (const card of cards) {
      const selected = card.dataset.civId === selectedCiv;
      card.style.borderColor = selected ? '#e8c170' : 'transparent';
      card.dataset.selected = selected ? 'true' : 'false';
      card.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
    setButtonDisabled(startButton, false);
  });

  startButton.addEventListener('click', () => {
    if (!isPickerActive() || !selectedCiv) return;
    pickerState = 'resolved';
    panel.remove();
    callbacks.onSelect(selectedCiv);
  });

  markModal(panel, {
    cancel: cancelButton ?? undefined,
    initialFocus: cards.find(card => !(card as HTMLButtonElement).disabled) ?? randomButton,
  });
  container.querySelector('#civ-select')?.remove();
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
