import type { EspionageState, GameState, TradeRoute } from '@/core/types';
import type { Unit } from './unit.types';
import type { AIStrategicPlan, MajorCivPlanPortfolio } from '@/core/types/ai';
import { destroyIncomingStock, getCivMaterialLedger } from '@/domain/resources';
import type { EventBus } from '@/kernel/event-bus';
import { hasOwnKey, invariant } from '@/kernel/invariant';
import { requireIndex } from '@/kernel/record-entry';

/**
 * #1198 — the one transition that takes a unit out of `GameState`.
 *
 * Removing a unit is a multi-index write: the unit table, the owner's roster (major `civilizations[].units`
 * OR minor `minorCivs[].units`), a surviving transport's cargo manifest, the cargo a removed transport
 * carries, the aircraft based on a removed carrier, the espionage record of a dead spy, and the trade route a
 * removed caravan was running. Before this module each removal site remembered its own subset (two helpers
 * disagreed and fifteen sites hand-rolled `delete units[id]`). Now nothing outside this file deletes a unit:
 * `scripts/check-src-rule-violations.sh` rejects a raw `units` delete/rest-destructure elsewhere.
 *
 * What is deliberately NOT here:
 * - Civilization liveness. Whether the owner is now eliminated depends on other writes the caller may still be
 *   making (a founded city, a captured one), so reconciliation stays with the orchestrator that owns the whole
 *   transition (`reconcileCivilizationLiveness`).
 * - Great General career ledgers (`civ.generalHistory` intentionally outlives its unit) and the position-based
 *   escort rule (a combat consequence, owned by `applyCombatOutcomeToState`).
 * - Indexes that already self-prune against `state.units` every round: `pirates.factions[].shipIds` and
 *   crisis-force `unitIds`. The AI's assignment lists and barbarian home camps self-prune too, but a unit can be
 *   killed between its owner's turns, so they are scrubbed here as well (#2312).
 *
 * `unit.owner` is authoritative (#1020). Rosterless owners (barbarians, pirates, beasts, crisis forces) have no
 * roster to scrub and stay rosterless.
 */

/**
 * Why the unit left play. Only two things genuinely vary by reason:
 * - a spy that is `consumed` (embedded or infiltrating) keeps its espionage record, because the record IS the
 *   spy now; every other reason ends it;
 * - the `trade:route-ended` reason a removed caravan's route is closed with.
 */
export type UnitRemovalReason =
  /** Killed: combat, counter-fire, flak, assault repelled. */
  | 'destroyed'
  /** The player deleted it. */
  | 'disbanded'
  /** Its owner, or the world threat that owned it, ceased to exist. */
  | 'eliminated'
  /** Spent by design: founded a city, built an outpost, preached its last charge, retired, or a spy went off-map (embedded, stationed or caught — its record stays). */
  | 'consumed'
  /** A caravan completed its final trip. */
  | 'trips-exhausted';

export interface UnitRemovalSlice {
  pirateFleets?: GameState['pirateFleets'];
  units: Record<string, Unit>;
  civilizations: GameState['civilizations'];
  minorCivs: GameState['minorCivs'];
  espionage?: GameState['espionage'];
  marketplace?: GameState['marketplace'];
  materialReservesByCiv?: GameState['materialReservesByCiv'];
  pirates?: GameState['pirates'];
  opponentAI?: GameState['opponentAI'];
}

export interface EndedTradeRoute {
  routeId: string;
  fromCityId: string;
  toCityId: string;
  reason: 'unit-died' | 'unit-disbanded' | 'trips-exhausted' | 'unit-captured';
}

export interface UnitRemovalResult<S> {
  slice: S;
  /** Pre-removal snapshots of every unit that left (requested ids plus their cascade), sorted by id. */
  removed: Unit[];
  /** Trade routes closed because their runner left, for the caller to announce. */
  endedRoutes: EndedTradeRoute[];
}

function routeEndReason(reason: UnitRemovalReason): EndedTradeRoute['reason'] {
  if (reason === 'disbanded') return 'unit-disbanded';
  if (reason === 'trips-exhausted') return 'trips-exhausted';
  return 'unit-died';
}

/**
 * Requested ids plus everything that cannot outlive them: the cargo of a removed transport (by either
 * direction of the link) and the aircraft based on a removed carrier, to any depth.
 */
function collectRemovalClosure(units: Record<string, Unit>, requested: readonly string[]): Set<string> {
  const dependents = new Map<string, string[]>();
  const addDependent = (parentId: string, childId: string): void => {
    const list = dependents.get(parentId);
    if (list) list.push(childId);
    else dependents.set(parentId, [childId]);
  };
  for (const unit of Object.values(units)) {
    if (unit.transportId) addDependent(unit.transportId, unit.id);
    if (unit.airBase?.kind === 'carrier') addDependent(unit.airBase.unitId, unit.id);
  }

  const removedIds = new Set<string>();
  const queue = [...requested];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (removedIds.has(id) || !units[id]) continue;
    removedIds.add(id);
    for (const cargoId of units[id].cargoUnitIds ?? []) queue.push(cargoId);
    for (const dependentId of dependents.get(id) ?? []) queue.push(dependentId);
  }
  return removedIds;
}

function scrubRosters<R extends { units: readonly string[] }>(
  rosters: Record<string, R>,
  removedIds: ReadonlySet<string>,
): Record<string, R> {
  let next: Record<string, R> | undefined;
  for (const [ownerId, owner] of Object.entries(rosters)) {
    if (!owner.units.some(id => removedIds.has(id))) continue;
    next ??= { ...rosters };
    next[ownerId] = { ...owner, units: owner.units.filter(id => !removedIds.has(id)) };
  }
  return next ?? rosters;
}

function cleanupDeadSpyUnit(
  espionage: EspionageState,
  owner: string,
  unitId: string,
): EspionageState {
  const civEsp = espionage[owner];
  if (!civEsp?.spies[unitId]) return espionage;
  const { [unitId]: _removed, ...remainingSpies } = civEsp.spies;
  return {
    ...espionage,
    [owner]: { ...civEsp, spies: remainingSpies },
  };
}

/** The portfolio with `removed` units taken out of every plan and upgrade route that named them. */
export function scrubPortfolio(
  portfolio: MajorCivPlanPortfolio,
  removed: ReadonlySet<string>,
): MajorCivPlanPortfolio {
  const scrub = <P extends AIStrategicPlan>(plan: P): P =>
    ({ ...plan, assignedUnitIds: plan.assignedUnitIds.filter(id => !removed.has(id)) });
  const scrubbedSecondary = (portfolio.secondaryPlans ?? []).map(scrub);
  const { secondaryPlans: _prevSecondary, ...rest } = portfolio;
  return {
    ...rest,
    primaryPlan: portfolio.primaryPlan ? scrub(portfolio.primaryPlan) : null,
    ...(scrubbedSecondary.length > 0 ? { secondaryPlans: scrubbedSecondary } : {}),
    defensePlansByCityId: Object.fromEntries(
      Object.entries(portfolio.defensePlansByCityId).map(([id, plan]) => [id, scrub(plan)]),
    ),
    upgradeRoutesByUnitId: Object.fromEntries(
      Object.entries(portfolio.upgradeRoutesByUnitId).filter(([unitId]) => !removed.has(unitId)),
    ),
  };
}

function namesAny(portfolio: MajorCivPlanPortfolio, ids: ReadonlySet<string>): boolean {
  const plans = [portfolio.primaryPlan, ...(portfolio.secondaryPlans ?? []), ...Object.values(portfolio.defensePlansByCityId)];
  return plans.some(plan => plan?.assignedUnitIds.some(id => ids.has(id)))
    || Object.keys(portfolio.upgradeRoutesByUnitId).some(id => ids.has(id));
}

/** The AI records with the removed units gone; the same object when none named them. */
function scrubOpponentAI(ai: GameState['opponentAI'], removed: ReadonlySet<string>): GameState['opponentAI'] {
  if (!ai) return ai;
  const held = Object.entries(ai.majorCivs).filter(([, portfolio]) => namesAny(portfolio, removed));
  const homeless = Object.keys(ai.barbarianHomeCampByUnitId).filter(id => removed.has(id));
  if (held.length === 0 && homeless.length === 0) return ai;
  return {
    ...ai,
    majorCivs: {
      ...ai.majorCivs,
      ...Object.fromEntries(held.map(([civId, portfolio]) => [civId, scrubPortfolio(portfolio, removed)])),
    },
    barbarianHomeCampByUnitId: Object.fromEntries(
      Object.entries(ai.barbarianHomeCampByUnitId).filter(([id]) => !removed.has(id)),
    ),
  };
}

/** Closes the named routes in a marketplace; returns the new marketplace (same object when nothing closed). */
function dropTradeRoutes(
  marketplace: GameState['marketplace'],
  routeIds: readonly string[],
  reason: EndedTradeRoute['reason'],
): { marketplace: GameState['marketplace']; endedRoutes: EndedTradeRoute[] } {
  if (!marketplace || routeIds.length === 0) return { marketplace, endedRoutes: [] };
  const ids = new Set(routeIds);
  const ended: TradeRoute[] = marketplace.tradeRoutes.filter(route => ids.has(route.id));
  if (ended.length === 0) return { marketplace, endedRoutes: [] };
  return {
    marketplace: { ...marketplace, tradeRoutes: marketplace.tradeRoutes.filter(route => !ids.has(route.id)) },
    endedRoutes: ended.map(route => ({ routeId: route.id, fromCityId: route.fromCityId, toCityId: route.toCityId, reason })),
  };
}

/**
 * #1985: a raid on a ship that is gone, or no longer its victim's, has nothing left to chase. It ends with the ship's
 * removal or capture, as a reload ends it (`normalizePirateIntent`) and as the fleet's next turn would, so a round
 * that sinks or takes a raid's target ends at the state a reload computes.
 */
function endRaidsOnTargetsGone(
  pirates: GameState['pirates'],
  goneIds: ReadonlySet<string>,
): GameState['pirates'] {
  if (!pirates) return pirates;
  let factions = pirates.factions;
  for (const [factionId, faction] of Object.entries(pirates.factions)) {
    const targetUnitId = faction.intent?.targetUnitId;
    if (!targetUnitId || !goneIds.has(targetUnitId)) continue;
    factions = { ...factions, [factionId]: { ...faction, intent: null } };
  }
  return factions === pirates.factions ? pirates : { ...pirates, factions };
}

function releaseOwnerIndexes<S extends UnitRemovalSlice>(
  slice: S, affected: Unit[], reason: EndedTradeRoute['reason'],
): UnitRemovalResult<S> {
  const routeIds = affected.flatMap(unit => (unit.committedToRouteId ? [unit.committedToRouteId] : []));
  // #1509 MR12: cargo on a destroyed/captured carrier is destroyed with it. The seller keeps the
  // payment; the buyer's reserved receiving claim must not survive as free stock.
  const lostManifests = (slice.marketplace?.tradeRoutes ?? [])
    .filter(route => routeIds.includes(route.id) && route.manifest)
    .map(route => route.manifest!);
  let materialReservesByCiv = slice.materialReservesByCiv;
  for (const manifest of lostManifests) {
    const ledger = getCivMaterialLedger(
      { materialReservesByCiv } as GameState,
      manifest.ownerCivId,
    );
    let nextLedger = ledger;
    for (const item of manifest.items) {
      const destroyed = destroyIncomingStock(nextLedger, item.claimId);
      if (destroyed.ok) nextLedger = destroyed.ledger;
    }
    materialReservesByCiv = {
      ...(materialReservesByCiv ?? {}),
      [manifest.ownerCivId]: nextLedger,
    };
  }

  const released = dropTradeRoutes(slice.marketplace, routeIds, reason);
  const marketplace = released.marketplace;
  const endedRoutes = released.endedRoutes;

  const next: S = { ...slice };
  const affectedIds = new Set(affected.map(unit => unit.id));
  if (slice.pirateFleets && Object.values(slice.pirateFleets).some(fleet => affectedIds.has(fleet.unitId))) {
    next.pirateFleets = Object.fromEntries(
      Object.entries(slice.pirateFleets).filter(([, fleet]) => !affectedIds.has(fleet.unitId)),
    );
  }
  const pirates = endRaidsOnTargetsGone(slice.pirates, affectedIds);
  if (pirates !== slice.pirates) next.pirates = pirates;
  if (marketplace !== slice.marketplace) next.marketplace = marketplace;
  if (materialReservesByCiv !== slice.materialReservesByCiv) next.materialReservesByCiv = materialReservesByCiv;
  const changed = next.pirateFleets !== slice.pirateFleets || marketplace !== slice.marketplace
    || materialReservesByCiv !== slice.materialReservesByCiv || pirates !== slice.pirates;
  return { slice: changed ? next : slice, removed: [], endedRoutes };
}

/**
 * A unit that CHANGES OWNER in combat (captured) is not removed, but every commitment its old
 * owner issued is just as over: the new owner's prize must not stay committed to the old
 * owner's trade route, work task, or standing automation order — the captured worker is never
 * pinned standing on (and never visibly "working" toward) its enemy's goals, and the captured
 * civilian never marches the old owner's march. Same closing logic as a removal for the route.
 *
 * What is deliberately NOT released: the commissioned work SITE on the tile keeps ticking for
 * its `improvementOwner` exactly as it already does when a worker spends its final charge and
 * leaves (`worker-actions.commands`) — the improvement was paid for, the worker's continued
 * presence is not required, and only the worker's own owner can demolish the site
 * (`abandonWorkerTask`).
 */
export function releaseCapturedUnitCommitments<S extends UnitRemovalSlice>(
  slice: S,
  unitIds: Iterable<string>,
): UnitRemovalResult<S> {
  const affected = [...new Set(unitIds)].map(id => slice.units[id]).filter((unit): unit is Unit => Boolean(unit));
  const released = releaseOwnerIndexes(slice, affected, 'unit-captured');
  const captured = affected.filter(unit => unit.committedToRouteId || unit.workerTask || unit.automation);
  if (captured.length === 0) return released;
  const units = { ...slice.units };
  for (const unit of captured) {
    const {
      committedToRouteId: _route, routeDirection: _direction,
      workerTask: _task, automation: _order,
      ...uncommitted
    } = unit;
    units[unit.id] = uncommitted as Unit;
  }
  return { ...released, slice: { ...released.slice, units } };
}

/** Removes `unitIds` (and the units that cannot outlive them) from a slice of state. */
export function removeUnitsFromSlice<S extends UnitRemovalSlice>(
  slice: S,
  unitIds: Iterable<string>,
  reason: UnitRemovalReason,
): UnitRemovalResult<S> {
  const requested = [...new Set(unitIds)].filter(id => slice.units[id]);
  if (requested.length === 0) return { slice, removed: [], endedRoutes: [] };

  const removedIds = collectRemovalClosure(slice.units, requested);
  const removed = [...removedIds].sort().map(id => requireIndex(slice.units, id));

  const units: Record<string, Unit> = { ...slice.units };
  for (const id of removedIds) delete units[id];
  // A removed unit that was cargo of a SURVIVING transport must leave its manifest too.
  for (const unit of Object.values(units)) {
    if (unit.cargoUnitIds?.some(cargoId => removedIds.has(cargoId))) {
      units[unit.id] = { ...unit, cargoUnitIds: unit.cargoUnitIds.filter(cargoId => !removedIds.has(cargoId)) };
    }
  }

  // Partial states (fixtures, legacy saves) may lack a roster table; never invent one.
  const rosters: Partial<typeof slice> = slice;
  const civilizations = rosters.civilizations ? scrubRosters(rosters.civilizations, removedIds) : slice.civilizations;
  const minorCivs = rosters.minorCivs ? scrubRosters(rosters.minorCivs, removedIds) : slice.minorCivs;

  let espionage = slice.espionage;
  if (espionage && reason !== 'consumed') {
    for (const unit of removed) espionage = cleanupDeadSpyUnit(espionage, unit.owner, unit.id);
  }

  const released = releaseOwnerIndexes(slice, removed, routeEndReason(reason));
  const next: S = { ...released.slice, units, civilizations, minorCivs };
  if (espionage !== slice.espionage) next.espionage = espionage;
  const opponentAI = scrubOpponentAI(slice.opponentAI, removedIds);
  if (opponentAI !== slice.opponentAI) next.opponentAI = opponentAI;

  for (const id of removedIds) {
    invariant(!hasOwnKey(next.units, id), 'removeUnits: removed unit still present in units table', { id });
  }
  for (const surviving of Object.values(next.units)) {
    invariant(
      !surviving.transportId || !removedIds.has(surviving.transportId),
      'removeUnits: surviving unit still references removed transport',
      { unitId: surviving.id, transportId: surviving.transportId },
    );
    if (surviving.cargoUnitIds?.length) {
      for (const cargoId of surviving.cargoUnitIds) {
        invariant(
          !removedIds.has(cargoId),
          'removeUnits: surviving transport still lists removed cargo',
          { transportId: surviving.id, cargoId },
        );
      }
    }
    if (surviving.airBase?.kind === 'carrier') {
      invariant(
        !removedIds.has(surviving.airBase.unitId),
        'removeUnits: surviving aircraft still based on removed carrier',
        { unitId: surviving.id, carrierUnitId: surviving.airBase.unitId },
      );
    }
  }
  const assertRosterScrubbed = (
    table: Readonly<Record<string, { readonly units?: readonly string[] }>> | undefined,
    label: string,
  ): void => {
    if (!table) return;
    for (const [ownerId, owner] of Object.entries(table)) {
      if (!owner.units) continue;
      for (const id of owner.units) {
        invariant(!removedIds.has(id), `removeUnits: ${label} roster still lists removed unit`, { ownerId, id });
      }
    }
  };
  assertRosterScrubbed(civilizations, 'civilization');
  assertRosterScrubbed(minorCivs, 'minor civ');

  return { ...released, slice: next, removed };
}

export interface RemoveUnitsOptions {
  reason: UnitRemovalReason;
  /** Present for a real execution: announces `trade:route-ended` for each route a removed caravan was running. */
  bus?: EventBus;
}

export function emitEndedTradeRoutes(bus: EventBus | undefined, endedRoutes: readonly EndedTradeRoute[]): void {
  for (const route of endedRoutes) bus?.emit('trade:route-ended', route);
}

/** The state-level entry point. Returns the new state plus what left, so callers announce from data. */
export function removeUnits(
  state: GameState,
  unitIds: Iterable<string>,
  options: RemoveUnitsOptions,
): { state: GameState; removed: Unit[]; endedRoutes: EndedTradeRoute[] } {
  const result = removeUnitsFromSlice(state, unitIds, options.reason);
  emitEndedTradeRoutes(options.bus, result.endedRoutes);
  return { state: result.slice, removed: result.removed, endedRoutes: result.endedRoutes };
}
