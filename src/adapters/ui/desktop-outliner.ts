import type { HexCoord } from '@/kernel/hex';
import { getOwnedCities, getOwnedUnits } from '@/domain/civs';
import { getProductionDisplayName } from '@/domain/production';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getUnmovedUnitsForEndTurn } from '@/systems/unit-lifecycle-system';
import { createGameButton } from '@/adapters/ui/ui-kit';

type OutlinerGameState = Parameters<typeof getUnmovedUnitsForEndTurn>[0];

export type DesktopOutlinerFilter = 'attention' | 'cities' | 'units' | 'all';

export interface OutlinerCityRow {
  readonly id: string;
  readonly name: string;
  readonly population: number;
  readonly position: HexCoord;
  readonly statusText: string;
  readonly needsAttention: boolean;
}

export interface OutlinerUnitRow {
  readonly id: string;
  readonly name: string;
  readonly position: HexCoord;
  readonly health: number;
  readonly statusText: string;
  readonly needsAttention: boolean;
}

export interface DesktopOutlinerModel {
  readonly viewerId: string;
  readonly filter: DesktopOutlinerFilter;
  readonly cityRows: readonly OutlinerCityRow[];
  readonly unitRows: readonly OutlinerUnitRow[];
  readonly attentionCount: number;
  readonly totalCityCount: number;
  readonly totalUnitCount: number;
}

export interface DesktopOutlinerCallbacks {
  readonly onSelectCity: (cityId: string, position: HexCoord) => void;
  readonly onSelectUnit: (unitId: string, position: HexCoord) => void;
  readonly onVisibilityChange?: (open: boolean) => void;
}

export interface DesktopOutliner {
  readonly element: HTMLElement;
  render(state: OutlinerGameState): void;
  isOpen(): boolean;
  open(state?: OutlinerGameState): void;
  close(): void;
  toggle(state?: OutlinerGameState): boolean;
  setFilter(filter: DesktopOutlinerFilter): void;
  getFilter(): DesktopOutlinerFilter;
}

const FILTERS: ReadonlyArray<{ readonly id: DesktopOutlinerFilter; readonly label: string }> = [
  { id: 'attention', label: 'Attention' },
  { id: 'cities', label: 'Cities' },
  { id: 'units', label: 'Units' },
  { id: 'all', label: 'All' },
];

export function buildDesktopOutlinerModel(
  state: OutlinerGameState,
  viewerId: string,
  filter: DesktopOutlinerFilter,
): DesktopOutlinerModel {
  const ownedCities = getOwnedCities(state, viewerId);
  const ownedUnits = getOwnedUnits(state, viewerId);
  const unmovedIds = new Set(getUnmovedUnitsForEndTurn(state, viewerId).map(unit => unit.id));

  const allCities: OutlinerCityRow[] = ownedCities
    .map(city => {
      const activeItemId = city.productionQueue.at(0);
      const idle = activeItemId === undefined;
      const inUnrest = city.unrestLevel > 0;
      const prodText = activeItemId !== undefined
        ? getProductionDisplayName(activeItemId)
        : 'Idle — choose build';
      const unrestTag = city.unrestLevel === 2 ? ' · Revolt' : city.unrestLevel === 1 ? ' · Unrest' : '';
      return {
        id: city.id,
        name: city.name,
        population: city.population,
        position: city.position,
        statusText: `${prodText}${unrestTag}`,
        needsAttention: idle || inUnrest,
      };
    })
    .sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention) || a.name.localeCompare(b.name));

  const allUnits: OutlinerUnitRow[] = ownedUnits
    .map(unit => {
      const defName = UNIT_DEFINITIONS[unit.type].name;
      const needsAttention = unmovedIds.has(unit.id);
      let statusText: string;
      if (unit.transportId) {
        statusText = 'Aboard transport';
      } else if (unit.committedToRouteId) {
        statusText = 'On trade route';
      } else if (unit.isFortified) {
        statusText = 'Fortified';
      } else if (unit.automation?.mode === 'auto-explore') {
        statusText = 'Exploring';
      } else if (unit.automation?.mode === 'journey') {
        statusText = 'In transit';
      } else if (unit.automation?.mode === 'hold-siege') {
        statusText = 'Holding siege';
      } else if (needsAttention) {
        statusText = `Ready (${unit.movementPointsLeft} MP)`;
      } else {
        statusText = 'Done';
      }
      if (unit.health < 100) {
        statusText = `${statusText} · ${unit.health} HP`;
      }
      return {
        id: unit.id,
        name: defName,
        position: unit.position,
        health: unit.health,
        statusText,
        needsAttention,
      };
    })
    .sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention) || a.name.localeCompare(b.name));

  const attentionCities = allCities.filter(city => city.needsAttention);
  const attentionUnits = allUnits.filter(unit => unit.needsAttention);

  const cityRows = filter === 'units'
    ? []
    : filter === 'attention'
      ? attentionCities
      : allCities;
  const unitRows = filter === 'cities'
    ? []
    : filter === 'attention'
      ? attentionUnits
      : allUnits;

  return {
    viewerId,
    filter,
    cityRows,
    unitRows,
    attentionCount: attentionCities.length + attentionUnits.length,
    totalCityCount: allCities.length,
    totalUnitCount: allUnits.length,
  };
}

function createOutlinerRow(
  primaryText: string,
  secondaryText: string,
  urgent: boolean,
  onClick: () => void,
): HTMLButtonElement {
  const row = createGameButton(primaryText, 'secondary');
  row.className = 'desktop-outliner-row';
  row.dataset.urgent = String(urgent);

  const title = document.createElement('span');
  title.className = 'desktop-outliner-row-title';
  title.textContent = primaryText;

  const meta = document.createElement('span');
  meta.className = 'desktop-outliner-row-meta';
  meta.textContent = secondaryText;

  row.replaceChildren(title, meta);
  row.addEventListener('click', onClick);
  return row;
}

export function createDesktopOutliner(callbacks: DesktopOutlinerCallbacks): DesktopOutliner {
  let currentFilter: DesktopOutlinerFilter = 'attention';
  let lastState: OutlinerGameState | undefined;
  let renderGeneration = 0;

  const aside = document.createElement('aside');
  aside.id = 'desktop-outliner';
  aside.setAttribute('aria-label', 'Empire outliner');
  aside.hidden = true;

  const header = document.createElement('div');
  header.className = 'desktop-outliner-header';

  const heading = document.createElement('h2');
  heading.className = 'desktop-outliner-title';
  heading.textContent = 'Outliner';

  const closeButton = createGameButton('✕', 'close');
  closeButton.setAttribute('aria-label', 'Close outliner');
  closeButton.addEventListener('click', () => close());

  header.append(heading, closeButton);

  const filterBar = document.createElement('div');
  filterBar.className = 'desktop-outliner-filters';
  filterBar.setAttribute('role', 'group');
  filterBar.setAttribute('aria-label', 'Outliner filters');

  const filterButtons = new Map<DesktopOutlinerFilter, HTMLButtonElement>();
  for (const filterDef of FILTERS) {
    const btn = createGameButton(filterDef.label, 'ghost');
    btn.className = 'desktop-outliner-filter';
    btn.dataset.outlinerFilter = filterDef.id;
    btn.setAttribute('aria-pressed', String(filterDef.id === currentFilter));
    btn.addEventListener('click', () => setFilter(filterDef.id));
    filterButtons.set(filterDef.id, btn);
    filterBar.appendChild(btn);
  }

  const body = document.createElement('div');
  body.className = 'desktop-outliner-body';

  aside.append(header, filterBar, body);

  aside.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || aside.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });

  function syncFilterButtons(model?: DesktopOutlinerModel): void {
    for (const filterDef of FILTERS) {
      const btn = filterButtons.get(filterDef.id);
      if (!btn) continue;
      btn.setAttribute('aria-pressed', String(filterDef.id === currentFilter));
      if (!model) {
        btn.textContent = filterDef.label;
        continue;
      }
      if (filterDef.id === 'attention') {
        btn.textContent = `${filterDef.label} (${model.attentionCount})`;
      } else if (filterDef.id === 'cities') {
        btn.textContent = `${filterDef.label} (${model.totalCityCount})`;
      } else if (filterDef.id === 'units') {
        btn.textContent = `${filterDef.label} (${model.totalUnitCount})`;
      } else {
        btn.textContent = filterDef.label;
      }
    }
  }

  function render(state: OutlinerGameState): void {
    const generation = ++renderGeneration;
    lastState = state;
    const model = buildDesktopOutlinerModel(state, state.currentPlayer, currentFilter);
    syncFilterButtons(model);
    const isLiveControl = (control: HTMLElement): boolean =>
      !aside.hidden && renderGeneration === generation && body.contains(control);

    const fragment = document.createDocumentFragment();

    if (model.cityRows.length > 0) {
      const section = document.createElement('section');
      section.className = 'desktop-outliner-section';
      section.dataset.outlinerSection = 'cities';

      const sectionTitle = document.createElement('h3');
      sectionTitle.className = 'desktop-outliner-section-title';
      sectionTitle.textContent = `Cities (${model.cityRows.length})`;
      section.appendChild(sectionTitle);

      for (const city of model.cityRows) {
        const row = createOutlinerRow(
          `${city.name} (Pop ${city.population})`,
          city.statusText,
          city.needsAttention,
          () => {
            if (!isLiveControl(row)) return;
            callbacks.onSelectCity(city.id, city.position);
          },
        );
        row.dataset.outlinerCityId = city.id;
        section.appendChild(row);
      }
      fragment.appendChild(section);
    }

    if (model.unitRows.length > 0) {
      const section = document.createElement('section');
      section.className = 'desktop-outliner-section';
      section.dataset.outlinerSection = 'units';

      const sectionTitle = document.createElement('h3');
      sectionTitle.className = 'desktop-outliner-section-title';
      sectionTitle.textContent = `Units (${model.unitRows.length})`;
      section.appendChild(sectionTitle);

      for (const unit of model.unitRows) {
        const row = createOutlinerRow(
          unit.name,
          unit.statusText,
          unit.needsAttention,
          () => {
            if (!isLiveControl(row)) return;
            callbacks.onSelectUnit(unit.id, unit.position);
          },
        );
        row.dataset.outlinerUnitId = unit.id;
        section.appendChild(row);
      }
      fragment.appendChild(section);
    }

    if (model.cityRows.length === 0 && model.unitRows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'desktop-outliner-empty';

      const message = document.createElement('p');
      message.textContent = currentFilter === 'attention'
        ? 'All caught up for this turn.'
        : 'No matching cities or units.';
      empty.appendChild(message);

      if (currentFilter === 'attention' && (model.totalCityCount > 0 || model.totalUnitCount > 0)) {
        const showAll = createGameButton('Show All', 'secondary');
        showAll.addEventListener('click', () => {
          if (!isLiveControl(showAll)) return;
          setFilter('all');
        });
        empty.appendChild(showAll);
      }
      fragment.appendChild(empty);
    }

    body.replaceChildren(fragment);
  }

  function isOpen(): boolean {
    return !aside.hidden;
  }

  function open(state?: OutlinerGameState): void {
    const wasHidden = aside.hidden;
    const targetState = state ?? lastState;
    aside.hidden = false;
    if (targetState) render(targetState);
    if (wasHidden) callbacks.onVisibilityChange?.(true);
  }

  function close(): void {
    if (aside.hidden) return;
    aside.hidden = true;
    callbacks.onVisibilityChange?.(false);
  }

  function toggle(state?: OutlinerGameState): boolean {
    if (aside.hidden) {
      open(state);
      return true;
    }
    close();
    return false;
  }

  function setFilter(filter: DesktopOutlinerFilter): void {
    currentFilter = filter;
    if (lastState) {
      render(lastState);
    } else {
      syncFilterButtons();
    }
  }

  function getFilter(): DesktopOutlinerFilter {
    return currentFilter;
  }

  return {
    element: aside,
    render,
    isOpen,
    open,
    close,
    toggle,
    setFilter,
    getFilter,
  };
}
