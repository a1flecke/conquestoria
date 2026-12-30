import { requireIndex } from '@/kernel/record-entry';
import type { Result } from '@/kernel/result';
import type { AirBaseRef, BuildableImprovementType, DisguiseType, GameState, Unit } from '@/core/types';
import { unitParticipatesInLandSupply } from '@/systems/supply-participation';
import { getPrimarySupplySource } from '@/systems/supply-sources';
import { getTurnsUntilNextSupplyStage } from '@/systems/supply-progression';
import { classifyLandSupplyTerritory } from '@/systems/supply-territory';
import {
  getWorkerActionBlockerReason,
  type ImprovementWorkerActionType,
  type WorkerActionBlockerReason,
  type WorkerActionEligibilityOptions,
} from '@/domain/resources';
import { hexKey } from '@/kernel/hex-utils';
import { canPreachTarget, getPreachReadiness, PREACH_FAILURE_MESSAGES } from '@/systems/religion-system';

export type { AirBaseRef, BuildableImprovementType, DisguiseType, GameState, Unit };

import type {
  SelectedUnitInfoCallbacks,
  SelectedUnitInfoPresentation,
} from '@/application/panel-views-port';

export type { SelectedUnitInfoCallbacks, SelectedUnitInfoPresentation };

export function makeButton(label: string, color: string, onClick?: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.style.cssText = `padding:8px 16px;min-height:44px;border-radius:8px;background:${color};border:none;color:white;cursor:pointer;`;
  if (onClick) {
    button.addEventListener('click', onClick);
  }
  return button;
}

/** True for all 5 naval transport unit types. */
export function isNavalTransport(unitType: string): boolean {
  return ['transport', 'carrack', 'galleon', 'steamship', 'troop_transport'].includes(unitType);
}

/** Sort by city ID so repeated renders choose the same eligible target. */
export function getPreachOffer(state: GameState, unitId: string): Result<{ cityId: string }, string> {
  const readiness = getPreachReadiness(state, unitId);
  if (!readiness.ok) return { ok: false, reason: PREACH_FAILURE_MESSAGES[readiness.reason] };
  const candidateIds = Object.keys(state.cities).sort();
  for (const cityId of candidateIds) {
    if (canPreachTarget(state, unitId, cityId)) return { ok: true, cityId };
  }
  return {
    ok: false,
    reason: 'No eligible city nearby. Move next to a discovered city at peace with your civilization. Holy cities and recent conversions can block preaching.',
  };
}

/**
 * Truthful lines for the unit's #544 land-supply status. Vocabulary matches
 * contract §12 exactly (`Full Supply — Memphis`, `Stable but Unsupported —
 * no healing`, `Overextended — Stage 2 of 3`) so MR2's fuller overlay/
 * tutorial can reuse the same wording without introducing a second,
 * inconsistent set of labels. Returns `null` when the unit doesn't
 * participate in land supply at all (naval/air/beast/etc.) — no line is
 * rendered in that case. MR2 (#544 Task 2) extends the single MR1 status
 * line with a turns-until-next-stage countdown and recovery guidance; an
 * array of lines (rather than one concatenated string) matches this panel's
 * existing convention of one fact per `<div>`.
 *
 * Only ever computed for the viewer's own units — the same
 * `unit.owner === state.currentPlayer` gate this file already uses for
 * `rolePresentation` below. `getPrimarySupplySource` names a specific
 * City/Fort, which could otherwise leak an enemy's undiscovered
 * infrastructure to the viewer when inspecting a foreign unit; contract §26
 * is explicit that "supply overlay never leaks enemy coverage," and this
 * per-unit status block is architecturally a miniature overlay for one unit.
 */
export function getLandSupplyStatusLines(state: GameState, unit: Unit): string[] | null {
  if (unit.owner !== state.currentPlayer) return null;
  if (!unitParticipatesInLandSupply(unit)) return null;
  const status = unit.landSupply;
  if (status === undefined || status.state === 'full') {
    const source = getPrimarySupplySource(state, unit.owner, unit.position);
    const sourceLabel = source
      ? (source.kind === 'city' ? state.cities[source.id]?.name ?? 'a city' : 'a Fort')
      : 'territory';
    return [`Full Supply — ${sourceLabel}`];
  }

  const lines: string[] = [];
  if (status.state === 'stable-unsupported') lines.push('Stable but Unsupported — no healing');
  else if (status.state === 'grace') lines.push('Overextended — Stage 1 of 3');
  else if (status.state === 'degraded') lines.push('Overextended — Stage 2 of 3 · -10% Combat');
  else lines.push('Overextended — Stage 3 of 3 · -10% Combat, -1 Movement');

  // #870: on land that Open Borders lets the army cross, say plainly why it is unsupplied --
  // passage is not logistics. Own unit, own tile, own treaty: names no civilization.
  const tileOwner = state.map.tiles[hexKey(unit.position)]?.owner ?? null;
  if (classifyLandSupplyTerritory(state, unit.owner, tileOwner) === 'permitted') {
    lines.push('Open Borders allow passage, not supply — this land resupplies no one');
  }

  const turnsUntilNext = getTurnsUntilNextSupplyStage(status);
  if (turnsUntilNext !== null) {
    const nextPenalty = status.state === 'grace' ? '-10% Combat' : '-1 Movement';
    lines.push(`${nextPenalty} in ${turnsUntilNext} turn${turnsUntilNext === 1 ? '' : 's'}`);
  }

  const recoverySource = getPrimarySupplySource(state, unit.owner, unit.position);
  lines.push(recoverySource
    ? `Move toward ${recoverySource.kind === 'city' ? state.cities[recoverySource.id]?.name ?? 'your city' : 'your Fort'} to recover`
    : 'No supply source in range — retreat toward friendly territory');
  return lines;
}

export function nextTierLabel(currentLabel: string): string | null {
  if (currentLabel === 'Recruit') return 'Seasoned';
  if (currentLabel === 'Seasoned') return 'Veteran';
  if (currentLabel === 'Veteran') return 'Elite';
  return null;
}

const WORKER_ACTIONS: ImprovementWorkerActionType[] = [
  'farm', 'mine', 'lumber_camp', 'watermill',
  'plantation', 'pasture', 'camp', 'quarry',
  'oil_well',
  'drain_swamp',
];

export function chooseWorkerBlockerReason(
  tile: GameState['map']['tiles'][string] | undefined,
  completedTechs: readonly string[],
  ownerId: string,
  options: WorkerActionEligibilityOptions,
): WorkerActionBlockerReason {
  let fallback: WorkerActionBlockerReason = 'invalid-terrain';
  for (const action of WORKER_ACTIONS) {
    const reason = getWorkerActionBlockerReason(tile, action, completedTechs, ownerId, options);
    if (reason === 'none') return 'none';
    if (reason !== 'invalid-terrain' && reason !== 'requires-tech') return reason;
    fallback = reason;
  }
  return fallback;
}

// A Hunt crisis's foe is a real, named world entity ("any civilization may fight it") —
// surface its name whenever the player selects the actual beast/ship unit. Camps have no
// equivalent selectable-unit tap target (consistent with barbarian camps generally having
// no inspection panel today), so bandit-uprising hunts aren't covered here.
export function findHuntFoeNameForUnit(state: GameState, unitId: string): string | undefined {
  for (const crisis of Object.values(state.activeCrises ?? {})) {
    if (crisis.archetype !== 'hunt' || !crisis.huntEntityId || !crisis.foeName) continue;
    const huntLair = state.beasts?.lairs[`hunt-lair-${crisis.id}`];
    if (crisis.huntEntityId === unitId || huntLair?.unitIds.includes(unitId)) return crisis.foeName;
    const pirateFaction = state.pirates?.factions[crisis.huntEntityId];
    if (pirateFaction?.shipIds.includes(unitId)) return crisis.foeName;
    const fleet = state.pirateFleets?.[crisis.huntEntityId];
    if (fleet?.unitId === unitId) return crisis.foeName;
  }
  return undefined;
}


/** Phone widths at or below this fold the panel's reference text so the map stays visible (#1692). */
const COMPACT_UNIT_PANEL_MAX_WIDTH = 480;
// A reading preference for this page view only: never game state, never saved.
let unitReferenceExpanded = false;

/**
 * On a phone the full panel covered the selected unit and every tile it could move to. The
 * reference text folds behind Details. Put commands before that text so
 * expanding it leaves the first actions within reach.
 */
export function applyCompactReference(
  wrapper: HTMLElement,
  topRow: HTMLElement,
  closeBtn: HTMLElement,
  onLayoutChange: () => void,
  moveButton: HTMLButtonElement | undefined,
  quickAction: HTMLButtonElement | undefined,
  actions: HTMLElement,
  isActive: () => boolean = () => true,
): void {
  if (typeof window === 'undefined' || window.innerWidth > COMPACT_UNIT_PANEL_MAX_WIDTH) return;
  const reference = Array.from(wrapper.children as HTMLCollectionOf<HTMLElement>)
    .filter(element => element.dataset.unitReference === 'true');
  if (reference.length === 0) return;

  if (actions.parentElement === wrapper) wrapper.insertBefore(actions, requireIndex(reference, 0));

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.dataset.unitDetailsToggle = 'true';
  toggle.style.cssText = 'margin-left:auto;margin-right:8px;min-height:44px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,0.3);background:rgba(255,255,255,0.08);color:white;font-size:12px;white-space:nowrap;cursor:pointer;touch-action:manipulation;';
  const apply = () => {
    for (const element of reference) element.hidden = !unitReferenceExpanded;
    if (moveButton) actions.style.display = unitReferenceExpanded ? 'flex' : 'none';
    toggle.textContent = unitReferenceExpanded ? 'Hide details' : 'Details';
    toggle.setAttribute('aria-expanded', String(unitReferenceExpanded));
    onLayoutChange();
  };
  toggle.addEventListener('click', () => {
    if (!isActive()) return;
    unitReferenceExpanded = !unitReferenceExpanded;
    apply();
  });
  if (moveButton) {
    const quickRow = document.createElement('div');
    quickRow.style.cssText = 'display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:12px;';
    quickRow.appendChild(moveButton);
    if (quickAction) {
      quickAction.style.minHeight = '44px';
      quickRow.appendChild(quickAction);
    }
    quickRow.appendChild(toggle);
    wrapper.insertBefore(quickRow, topRow.nextSibling);
    moveButton.addEventListener('click', () => {
      if (!isActive()) return;
      unitReferenceExpanded = false;
      apply();
    });
  } else {
    topRow.insertBefore(toggle, closeBtn);
  }
  apply();
}

export interface SelectedUnitPanelGuard {
  readonly callbacks: SelectedUnitInfoCallbacks;
  readonly isActive: () => boolean;
  readonly markMounted: () => void;
}

export function createSelectedUnitPanelGuard(
  container: HTMLElement,
  wrapper: HTMLElement,
  raw: SelectedUnitInfoCallbacks,
): SelectedUnitPanelGuard {
  type PanelState = 'active' | 'closed';
  let panelState: PanelState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => {
    if (wasConnected) return wrapper.isConnected;
    if (typeof container.contains === 'function') return container.contains(wrapper);
    return Array.from(container.children).includes(wrapper);
  };
  const isActive = (): boolean => panelState === 'active' && isMounted();
  const markMounted = (): void => { wasConnected = Boolean(wrapper.isConnected); };
  const guard = <Args extends unknown[]>(fn: ((...args: Args) => void) | undefined): ((...args: Args) => void) | undefined => (
    fn ? (...args: Args) => { if (isActive()) fn(...args); } : undefined
  );

  const callbacks: SelectedUnitInfoCallbacks = {
    ...raw,
    onClose: raw.onClose
      ? () => {
        if (!isActive()) return;
        panelState = 'closed';
        raw.onClose?.();
      }
      : undefined,
    onFocusMove: raw.onFocusMove ? () => (isActive() ? raw.onFocusMove!() : false) : undefined,
    onChoosePromotion: guard(raw.onChoosePromotion),
    onReopenSupplyTutorial: guard(raw.onReopenSupplyTutorial),
    onOpenRally: guard(raw.onOpenRally),
    onOpenSeize: guard(raw.onOpenSeize),
    onOpenBreach: guard(raw.onOpenBreach),
    onStartLastStandTargeting: guard(raw.onStartLastStandTargeting),
    onReopenGeneralTutorial: guard(raw.onReopenGeneralTutorial),
    onOpenHallOfFame: guard(raw.onOpenHallOfFame),
    onFoundCity: guard(raw.onFoundCity),
    onWorkerAction: guard(raw.onWorkerAction),
    onPreach: guard(raw.onPreach),
    onRest: guard(raw.onRest),
    onSkipTurn: guard(raw.onSkipTurn),
    onDeleteUnit: guard(raw.onDeleteUnit),
    onFortify: guard(raw.onFortify),
    onPillage: guard(raw.onPillage),
    onPrepareStrategicLaunch: guard(raw.onPrepareStrategicLaunch),
    onStartAutoExplore: guard(raw.onStartAutoExplore),
    onCancelAutoExplore: guard(raw.onCancelAutoExplore),
    onCancelJourney: guard(raw.onCancelJourney),
    onSetDisguise: guard(raw.onSetDisguise),
    onInfiltrate: guard(raw.onInfiltrate),
    onEmbed: guard(raw.onEmbed),
    onUpgradeUnit: guard(raw.onUpgradeUnit),
    onOpenStack: guard(raw.onOpenStack),
    onEstablishRoute: guard(raw.onEstablishRoute),
    onEstablishOutpost: guard(raw.onEstablishOutpost),
    onReplaceImprovement: guard(raw.onReplaceImprovement),
    onLoadTransport: guard(raw.onLoadTransport),
    onUnloadTransport: guard(raw.onUnloadTransport),
    onSelectCargoToUnload: guard(raw.onSelectCargoToUnload),
    onCancelUnload: guard(raw.onCancelUnload),
    onOpenPirateAssault: guard(raw.onOpenPirateAssault),
    onOpenNetworkIntent: guard(raw.onOpenNetworkIntent),
    onUsePropagandistAction: raw.onUsePropagandistAction
      ? (unitId, action, cityId) => (isActive() ? raw.onUsePropagandistAction!(unitId, action, cityId) : undefined)
      : undefined,
    onStartIntercept: guard(raw.onStartIntercept),
    onRebaseAircraft: guard(raw.onRebaseAircraft),
    onStartAirMission: guard(raw.onStartAirMission),
    onCancelAirMission: guard(raw.onCancelAirMission),
    onStartParadrop: guard(raw.onStartParadrop),
    onCancelParadrop: guard(raw.onCancelParadrop),
    onStartAirAssault: guard(raw.onStartAirAssault),
    onCancelAirAssault: guard(raw.onCancelAirAssault),
  };

  return { callbacks, isActive, markMounted };
}

export function createUpgradeActionButton(
  wrapper: HTMLElement,
  targetName: string,
  cost: number,
  preserved: { health: number; experience: number },
  isActive: () => boolean,
  onConfirm: () => void,
): HTMLButtonElement {
  type UpgradeConfirmState = 'idle' | 'confirming' | 'confirmed';
  let confirmState: UpgradeConfirmState = 'idle';
  const upgradeButton = makeButton(`Upgrade → ${targetName} (${cost} gold)`, '#7c3aed', () => {
    if (!isActive() || confirmState !== 'idle') return;
    confirmState = 'confirming';
    const confirmation = document.createElement('div');
    confirmation.style.cssText = 'font-size:12px;color:#f8d28a;margin-top:6px;';
    confirmation.textContent = `Upgrade to ${targetName}? Keeps ${preserved.health} HP and ${preserved.experience} XP.`;
    const confirm = makeButton('Confirm upgrade', '#7c3aed', () => {
      if (!isActive() || confirmState !== 'confirming') return;
      confirmState = 'confirmed';
      if (typeof confirmation.remove === 'function') confirmation.remove();
      onConfirm();
    });
    const cancel = makeButton('Cancel', '#555', () => {
      if (!isActive() || confirmState !== 'confirming') return;
      confirmState = 'idle';
      if (typeof confirmation.remove === 'function') confirmation.remove();
      upgradeButton.style.display = '';
    });
    confirmation.appendChild(confirm);
    confirmation.appendChild(cancel);
    wrapper.appendChild(confirmation);
    upgradeButton.style.display = 'none';
  });
  return upgradeButton;
}
