import { requireIndex } from '@/systems/record-entry';
import type { AirBaseRef, BuildableImprovementType, DisguiseType, GameState, HexCoord, Unit, WorkerActionType } from '@/core/types';
import { unitParticipatesInLandSupply } from '@/systems/supply-participation';
import { getPrimarySupplySource } from '@/systems/supply-sources';
import { getTurnsUntilNextSupplyStage } from '@/systems/supply-progression';
import { classifyLandSupplyTerritory } from '@/systems/supply-territory';
import {
  type ImprovementWorkerActionType,
  getWorkerActionBlockerReason,
  type WorkerActionBlockerReason,
  type WorkerActionEligibilityOptions,
} from '@/systems/improvement-system';
import { hexKey } from '@/systems/hex-utils';
import type { LandUnitWaterRecovery } from '@/systems/unit-water-recovery';
import type { PropagandistAction } from '@/systems/propagandist-system';
import { canPreachTarget } from '@/systems/religion-system';

export type { AirBaseRef, BuildableImprovementType, DisguiseType, GameState, HexCoord, Unit, WorkerActionType };

export interface TransportLoadOption {
  transportId: string;
  label: string;
  disabled?: boolean;
  tooltip?: string;
}

export interface TransportUnloadOption {
  cargoUnitId: string;
  destination: HexCoord;
  label: string;
}

/** One entry in the cargo manifest shown in Stage 1 of the unload UX. */
export interface CargoBoardItem {
  cargoUnitId: string;
  /** Display name of the cargo unit. */
  label: string;
  /** Number of cargo slots this unit occupies. */
  slotCost: number;
  /** Whether this unit can be unloaded this turn. */
  canUnload: boolean;
}

export interface SelectedUnitInfoCallbacks {
  onClose?: () => void;
  onFocusMove?: () => boolean;
  /** #544 MR2: reopens the first-time supply tutorial message on demand. */
  onReopenSupplyTutorial?: () => void;
  /** #544 MR4: opens the Rally auto-preview/confirm panel. */
  onOpenRally?: (generalUnitId: string) => void;
  /** #544 MR4: opens the Seize the Moment eligible-unit picker. */
  onOpenSeize?: (generalUnitId: string) => void;
  onOpenBreach?: (generalUnitId: string) => void;
  /** #544 MR4: begins Last Stand's hex-targeting mode. */
  onStartLastStandTargeting?: (generalUnitId: string) => void;
  /** #544 MR4: reopens the first-time General command tutorial on demand. */
  onReopenGeneralTutorial?: () => void;
  /** #887 Phase B: opens the Great General Hall of Fame. */
  onOpenHallOfFame?: () => void;
  onFoundCity?: () => void;
  onWorkerAction?: (action: WorkerActionType) => void;
  onPreach?: (unitId: string, cityId: string) => void;
  onRest?: () => void;
  onSkipTurn?: (unitId: string) => void;
  onDeleteUnit?: (unitId: string) => void;
  onFortify?: (unitId: string) => void;
  onPillage?: (unitId: string) => void;
  /** #545 MR4 §14 stage 1: opens the strategic-launch flow for this Missile Submarine. */
  onPrepareStrategicLaunch?: (unitId: string) => void;
  onStartAutoExplore?: (unitId: string) => void;
  onCancelAutoExplore?: () => void;
  onCancelJourney?: () => void;
  onSetDisguise?: (unitId: string, disguise: DisguiseType | null) => void;
  onInfiltrate?: (unitId: string) => void;
  onEmbed?: (unitId: string) => void;
  onUpgradeUnit?: (unitId: string, cityId: string) => void;
  onOpenStack?: (coord: HexCoord) => void;
  onEstablishRoute?: (caravanId: string) => void;
  onEstablishOutpost?: (unitId: string) => void;
  onReplaceImprovement?: (action: BuildableImprovementType) => void;
  getTransportOptions?: (unitId: string) => TransportLoadOption[];
  /** @deprecated Use getCargoBoardInfo + onSelectCargoToUnload instead. */
  getUnloadOptions?: (transportId: string) => TransportUnloadOption[];
  onLoadTransport?: (unitId: string, transportId: string) => void;
  onUnloadTransport?: (transportId: string, cargoUnitId: string, destination: HexCoord) => void;
  /** Returns the cargo manifest for a transport unit (Stage 1 unload UX). */
  getCargoBoardInfo?: (transportId: string) => CargoBoardItem[];
  /** Called when the player clicks Unload for a specific cargo unit (enters Stage 2). */
  onSelectCargoToUnload?: (transportId: string, cargoUnitId: string) => void;
  /** Called when the player cancels an in-progress unload (Stage 2 → deselect). */
  onCancelUnload?: () => void;
  /**
   * When set, the panel renders Stage 2: an instruction banner with the named
   * unit and a Cancel button, instead of the normal cargo list.
   */
  pendingUnloadUnitName?: string;
  getPirateAssaultAction?: (unitId: string) => { factionId: string; label: string } | null;
  onOpenPirateAssault?: (factionId: string, unitId: string) => void;
  /** Opens the persistent-network intent surface for an activated Cyber Unit. */
  onOpenNetworkIntent?: (unitId: string) => void;
  onUsePropagandistAction?: (unitId: string, action: PropagandistAction, cityId: string) => void;
  onStartIntercept?: (unitId: string) => void;
  getAirRebaseDestinations?: (unitId: string) => Array<{ base: AirBaseRef; label: string }>;
  onRebaseAircraft?: (unitId: string, base: AirBaseRef) => void;
  onStartAirMission?: (unitId: string, mission: 'strike' | 'recon' | 'patrol') => void;
  onCancelAirMission?: (unitId: string) => void;
  onStartParadrop?: (unitId: string) => void;
  onCancelParadrop?: (unitId: string) => void;
  onStartAirAssault?: (unitId: string) => void;
  onCancelAirAssault?: (unitId: string) => void;
}

export interface SelectedUnitInfoPresentation {
  waterRecovery?: LandUnitWaterRecovery;
  hasZoneOfControlWarning?: boolean;
  airMissionPending?: 'strike' | 'recon' | 'patrol';
  paradropPending?: boolean;
  airAssaultPending?: boolean;
}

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

/** First city on/adjacent to `unit` that canPreachTarget() accepts, or null. Deterministic
 * (sorted city id order) so the offered target never varies between renders. */
export function findEligiblePreachTargetCityId(state: GameState, unit: Unit): string | null {
  const candidateIds = Object.keys(state.cities).sort();
  for (const cityId of candidateIds) {
    if (canPreachTarget(state, unit, cityId)) return cityId;
  }
  return null;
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

export const WORKER_ACTIONS: ImprovementWorkerActionType[] = [
  'farm', 'mine', 'lumber_camp', 'watermill',
  'plantation', 'pasture', 'camp', 'quarry',
  'oil_well',
  'drain_swamp',
];

export function chooseWorkerBlockerReason(
  tile: GameState['map']['tiles'][string] | undefined,
  completedTechs: string[],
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
    if (crisis.huntEntityId === unitId) return crisis.foeName;
    const fleet = state.pirateFleets?.[crisis.huntEntityId];
    if (fleet?.unitId === unitId) return crisis.foeName;
  }
  return undefined;
}


/** Phone widths at or below this fold the panel's reference text so the map stays visible (#1692). */
export const COMPACT_UNIT_PANEL_MAX_WIDTH = 480;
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
): void {
  if (typeof window === 'undefined' || window.innerWidth > COMPACT_UNIT_PANEL_MAX_WIDTH) return;
  const reference = Array.from(wrapper.children as HTMLCollectionOf<HTMLElement>)
    .filter(element => element.dataset?.unitReference === 'true');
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
      unitReferenceExpanded = false;
      apply();
    });
  } else {
    topRow.insertBefore(toggle, closeBtn);
  }
  apply();
}
