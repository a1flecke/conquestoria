import type { GameState, HexCoord, Unit } from '@/core/types';
import { getVeterancyTier, UNIT_DEFINITIONS, UNIT_DESCRIPTIONS } from '@/domain/roster';
import { hexKey } from '@/kernel/hex-utils';
import { sortUnitsForStackPicker } from '@/systems/unit-occupancy';
import { canHeal } from '@/systems/unit-healing';
import { resolveSuperweaponContentDescription } from '@/systems/superweapon-content-honesty';
import type { UnitStackPanelCallbacks, UnitStackPanelOptions } from '@/application/panel-views-port';

function unitStatus(unit: Unit, turn: number): string {
  if (unit.automation?.mode === 'auto-explore') return 'Auto-explore';
  if (unit.automation?.mode === 'hold-siege') return 'Holding siege';
  // #1807: an unspent Seize grant is a live budget the player can still spend — the
  // stack must not bury that under "Spent" (the unit has acted, but the marker gates
  // one more action).
  if (unit.seizeGrantedBy?.turn === turn && unit.seizeGrantedBy.spent !== true) return '⚡ Moment granted';
  if (unit.hasActed || unit.movementPointsLeft <= 0) return 'Spent';

  const def = UNIT_DEFINITIONS[unit.type];
  if (def.canFoundCity) return 'Ready · Can found';
  if (def.canBuildImprovements) return 'Ready · Can build';
  if (canHeal(unit)) return 'Ready · Can rest';
  return 'Ready';
}

function findFriendlyCityAtCoord(state: GameState, coord: HexCoord) {
  const key = hexKey(coord);
  return Object.values(state.cities).find(city =>
    city.owner === state.currentPlayer && hexKey(city.position) === key,
  );
}

function makeButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.style.cssText = 'width:100%;min-height:44px;padding:10px 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.08);color:white;text-align:left;cursor:pointer;';
  return button;
}

export function renderUnitStackPanel(
  container: HTMLElement,
  state: GameState,
  coord: HexCoord,
  unitIds: string[],
  callbacks: UnitStackPanelCallbacks,
  options: UnitStackPanelOptions = {},
): void {
  const units = sortUnitsForStackPicker(
    unitIds.map(unitId => state.units[unitId]).filter((unit): unit is Unit => !!unit && !unit.transportId),
    options.selectedUnitId ?? null,
  );
  const city = findFriendlyCityAtCoord(state, coord);

  container.style.display = 'block';
  container.replaceChildren();

  const wrapper = document.createElement('div');
  wrapper.dataset.unitStackPanel = 'true';
  wrapper.style.cssText = 'background:rgba(0,0,0,0.88);border-radius:12px;padding:12px 16px;border-left:4px solid #e8c170;display:flex;flex-direction:column;gap:8px;';

  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  const isWrapperActive = (): boolean =>
    panelState === 'active' && (wasConnected ? wrapper.isConnected : container.contains(wrapper));

  const topRow = document.createElement('div');
  topRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;';

  const title = document.createElement('strong');
  title.textContent = `${units.length} units at ${city?.name ?? `${coord.q},${coord.r}`}`;
  topRow.appendChild(title);

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.textContent = '✕';
  closeButton.setAttribute('aria-label', 'Close unit stack');
  closeButton.style.cssText = 'min-height:44px;min-width:44px;cursor:pointer;font-size:18px;opacity:0.75;background:transparent;border:none;color:white;';
  closeButton.addEventListener('click', () => {
    if (!isWrapperActive()) return;
    panelState = 'closed';
    callbacks.onClose?.();
  });
  topRow.appendChild(closeButton);
  wrapper.appendChild(topRow);

  if (city && callbacks.onOpenCity) {
    const cityButton = makeButton();
    cityButton.dataset.stackAction = 'open-city';
    cityButton.textContent = `Open ${city.name}`;
    cityButton.addEventListener('click', () => {
      if (!isWrapperActive()) return;
      callbacks.onOpenCity?.(city.id);
    });
    wrapper.appendChild(cityButton);
  }

  for (const unit of units) {
    const def = UNIT_DEFINITIONS[unit.type];
    const row = makeButton();
    row.dataset.unitStackItem = 'true';
    row.dataset.unitId = unit.id;
    const isSelected = unit.id === options.selectedUnitId;
    row.dataset.selected = String(isSelected);
    row.setAttribute('aria-pressed', String(isSelected));
    if (isSelected) {
      row.style.borderColor = '#e8c170';
      row.style.background = 'rgba(232,193,112,0.16)';
    }

    const nameLine = document.createElement('div');
    nameLine.style.cssText = 'display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:700;';

    const name = document.createElement('span');
    name.textContent = `${unit.id === options.selectedUnitId ? 'Selected · ' : ''}${def.name}`;

    const stats = document.createElement('span');
    stats.textContent = `HP ${unit.health}/100 · Moves ${unit.movementPointsLeft}/${def.movementPoints}`;

    nameLine.appendChild(name);
    nameLine.appendChild(stats);

    const statusLine = document.createElement('div');
    statusLine.style.cssText = 'font-size:10px;opacity:0.72;margin-top:3px;';
    const tier = getVeterancyTier(unit);
    // Veterancy is a combat modifier; a unit that cannot fight shows none (#1692, as in the unit panel).
    const veterancy = def.strength > 0 ? ` · ${tier.label} · XP ${unit.experience}` : '';
    statusLine.textContent = `${unitStatus(unit, state.turn)}${veterancy} · ${resolveSuperweaponContentDescription(unit.type, UNIT_DESCRIPTIONS[unit.type], state)}`;

    row.appendChild(nameLine);
    row.appendChild(statusLine);
    row.addEventListener('click', () => {
      if (!isWrapperActive()) return;
      callbacks.onSelectUnit(unit.id);
    });
    wrapper.appendChild(row);
  }

  container.appendChild(wrapper);
  wasConnected = wrapper.isConnected;
}
