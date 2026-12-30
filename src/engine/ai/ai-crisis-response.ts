import { requireIndex } from '@/kernel/record-entry';
import type { ActiveCrisis, City, GameState, Unit } from '@/core/types';
import { getChallengeProfileForCiv, resolveChallengeForCiv } from '@/domain/civs';
import { getPirateFleetLeader } from '@/systems/pirate-behavior';
import { isUnitConcealedFrom, isVisible } from '@/domain/visibility';
import type { EventBus } from '@/kernel/event-bus';
import { dispatchEngineCrisisChoice } from '@/engine/commands';
import { getCityAppeaseCost } from '@/systems/faction-commands';
import { canRestoreLand } from '@/domain/resources';
import { findPath, getWorkerChargesRemaining, resolveUnitMoveIntent } from '@/domain/units';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { hexKey, mapNeighbors, mapDistance } from '@/kernel/hex-utils';
import { getHerdRoutePresentationForViewer } from '@/systems/stampede-route-system';
import { getCrisisFlavor, getHuntBeastUnitIds } from '@/systems/crisis-flavor-definitions';

export type CrisisDispatchCandidate =
  | {
    kind: 'pirate-fleet' | 'hunt-foe' | 'stampede' | 'rogue-elephant-host';
    sourceId: string;        // fleetId, forceId or crisisId — used for expiry checks
    targetUnitId: string;    // the pirate ship / herd / hunt foe unit
    score: number;           // base score × profile.crisisDispatchWeight
  }
  | {
    kind: 'hunt-camp';       // a bandit hunt's foe is the camp it raised
    sourceId: string;        // crisisId
    targetCampId: string;
    score: number;
  };

// 100 matches the ceiling of AICityThreat.captureRisk (ai-plan-portfolio.ts), the
// existing defend-city candidate magnitude this competes against for primaryPlan.
const PIRATE_FLEET_DISPATCH_BASE_SCORE = 100;

export function getCrisisDispatchCandidates(state: GameState, civId: string): CrisisDispatchCandidate[] {
  const civ = state.civilizations[civId];
  const profile = getChallengeProfileForCiv(state, civId);
  const candidates: CrisisDispatchCandidate[] = [];
  for (const factionId of Object.keys(state.pirates?.factions ?? {}).sort()) {
    const faction = requireIndex(state.pirates!.factions, factionId);
    if (faction.intent?.targetCivId !== civId) continue;
    const leader = getPirateFleetLeader(state, factionId);
    if (!leader) continue;
    // Fog-of-war legitimacy: a dispatch candidate is an "exact target" plan
    // (ai-playability-fixture.ts's targetWasPerceived invariant) -- the civ
    // must actually currently see the fleet leader's tile, not just know its
    // faction is targeting them.
    if (!civ?.visibility || !isVisible(civ.visibility, leader.position) || isUnitConcealedFrom(state, leader, civId)) continue;
    candidates.push({
      kind: 'pirate-fleet',
      sourceId: factionId,
      targetUnitId: leader.id,
      score: PIRATE_FLEET_DISPATCH_BASE_SCORE * profile.crisisDispatchWeight,
    });
  }
  const stampede = state.stampedes?.[civId];
  const force = stampede?.phase === 'active' && stampede.forceId
    ? state.crisisForces?.[stampede.forceId]
    : undefined;
  if (force?.targetCivId === civId) {
    // The route presentation is the canonical earned-visibility boundary for
    // screens and Fort/Citadel stops. Requiring it keeps the tactical plan
    // grounded in the same facts the targeted player can inspect.
    const visibleRoutes = new Map(
      getHerdRoutePresentationForViewer(state, civId).routes.map(route => [route.unitId, route]),
    );
    const visibleUnitsByPosition = new Map(
      Object.values(state.units)
        .filter(unit => !unit.transportId
          && !unit.airBase
          && Number.isFinite(unit.health)
          && unit.health > 0
          && civ?.visibility
          && isVisible(civ.visibility, unit.position)
          && (unit.owner === civId || !isUnitConcealedFrom(state, unit, civId)))
        .map(unit => [hexKey(unit.position), unit]),
    );
    for (const unitId of [...force.unitIds].sort()) {
      const herd = state.units[unitId];
      // A crisis target is still an exact tactical target: AI may use only a herd
      // it currently sees, never a hidden force record or future route coordinate.
      const route = visibleRoutes.get(unitId);
      if (!herd || !Number.isFinite(herd.health) || herd.health <= 0 || !route || !civ?.visibility || !isVisible(civ.visibility, herd.position)
        || isUnitConcealedFrom(state, herd, civId)) continue;
      const routeEnd = route.steps[route.steps.length - 1] ?? herd.position;
      // straight-line: a closeness term in the crisis score, not a destination
      const nearestCityDistance = Math.min(
        ...Object.values(state.cities)
          .filter(city => city.owner === civId)
          .map(city => mapDistance(state.map, routeEnd, city.position)),
      );
      const cityApproachPressure = Number.isFinite(nearestCityDistance)
        ? Math.max(0, 4 - nearestCityDistance) * 10
        : 0;
      const visibleScreenCost = route.steps.reduce((total, step) => total + mapNeighbors(state.map, step)
        .reduce((screenCost, neighbor) => {
          const screen = visibleUnitsByPosition.get(hexKey(neighbor));
          const domain = screen ? UNIT_DEFINITIONS[screen.type].domain : undefined;
          return screen?.isFortified && !screen.transportId && domain !== 'naval' && domain !== 'air'
            && UNIT_DEFINITIONS[screen.type].strength > 0
            ? screenCost + 2
            : screenCost;
        }, 0), 0);
      candidates.push({
        kind: 'stampede', sourceId: force.id, targetUnitId: herd.id,
        // Attack the nearest unscreened approach first. A visible fort stop and
        // fortified screen lower urgency, while a route nearing a city raises it.
        score: (PIRATE_FLEET_DISPATCH_BASE_SCORE + cityApproachPressure
          - visibleScreenCost * 5 - (route.stopsAtFort ? 25 : 0)) * profile.crisisDispatchWeight,
      });
    }
  }
  const host = state.rogueElephantHosts?.[civId];
  // A broken Host remains a visible, local tactical threat for its three-turn
  // dispersal window; do not make the computer player forget it at conversion.
  const hostForce = (host?.phase === 'active' || host?.phase === 'dispersing') && host.forceId
    ? state.crisisForces?.[host.forceId]
    : undefined;
  if (hostForce?.targetCivId === civId && civ?.visibility) {
    for (const unitId of [...hostForce.unitIds].sort()) {
      const unit = state.units[unitId];
      if (!unit || !isVisible(civ.visibility, unit.position) || isUnitConcealedFrom(state, unit, civId)) continue;
      candidates.push({ kind: 'rogue-elephant-host', sourceId: hostForce.id, targetUnitId: unitId,
        score: PIRATE_FLEET_DISPATCH_BASE_SCORE * profile.crisisDispatchWeight });
    }
  }
  candidates.push(...getHuntDispatchCandidates(state, civId, profile.crisisDispatchWeight));
  return candidates;
}

/**
 * A hunt crisis ends only when its foe dies (`tickHuntCrisis`), so a civ that never goes after the foe
 * carries the crisis for the rest of the game. One candidate per hunt aimed at this civ whose foe has
 * spawned and is visible now: the beast or pirate ship as a unit target, a bandit hunt's camp as a camp.
 */
function getHuntDispatchCandidates(state: GameState, civId: string, weight: number): CrisisDispatchCandidate[] {
  const visibility = state.civilizations[civId]?.visibility;
  if (!visibility) return [];
  const candidates: CrisisDispatchCandidate[] = [];
  const crises = Object.values(state.activeCrises ?? {})
    .filter(crisis => crisis.archetype === 'hunt' && crisis.targetCivId === civId && crisis.huntEntityId)
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const crisis of crises) {
    const entityId = crisis.huntEntityId!;
    const spawnKind = getCrisisFlavor(crisis.flavorId)?.hunt?.spawnKind;
    const score = PIRATE_FLEET_DISPATCH_BASE_SCORE * weight;
    if (spawnKind === 'barbarian-camp') {
      const camp = state.barbarianCamps[entityId];
      if (camp && isVisible(visibility, camp.position)) {
        candidates.push({ kind: 'hunt-camp', sourceId: crisis.id, targetCampId: camp.id, score });
      }
      continue;
    }
    let candidateUnitIds: readonly string[] = [];
    if (spawnKind === 'pirate') {
      const pirateUnitId = state.pirateFleets?.[entityId]?.unitId;
      if (pirateUnitId) candidateUnitIds = [pirateUnitId];
    } else if (spawnKind === 'beast') {
      candidateUnitIds = getHuntBeastUnitIds(state, crisis);
    }
    const unit = candidateUnitIds
      .map(id => state.units[id])
      .find(u => u && isVisible(visibility, u.position) && !isUnitConcealedFrom(state, u, civId));
    if (unit) {
      candidates.push({ kind: 'hunt-foe', sourceId: crisis.id, targetUnitId: unit.id, score });
    }
  }
  return candidates;
}

// ── Crisis response policy (#529 MR3 Task 3.2) ──────────────────────────────
// AI civs quarantine and fund remedies for their own outbreak crises through
// the same applyQuarantine/applyRemedy helpers the human UI calls — humans
// are never processed here; their crisis choices stay theirs.

export type CrisisResponseAction =
  | { kind: 'quarantine'; crisisId: string; cityId: string }
  | { kind: 'fund-remedy'; crisisId: string; cityId: string }
  | { kind: 'empire-contain'; crisisId: string } // #919 MR1
  | { kind: 'restore'; crisisId: string; tileKey: string; workerUnitId: string; nextStep?: Unit['position'] };

// ── Catastrophe restoration tasking (#526 MR4) ──────────────────────────────
// Pairs idle owned workers with the nearest canRestoreLand-eligible tile in a
// catastrophe crisis's tileKeys, once age >= crisisResponseDelayTurns. This is
// a pure targeting decision — the actual movement + restore_land execution
// happens in the AI tactical worker-assignment layer (ai-tactics.ts), which
// consults this same function so both stay in lockstep turn to turn.
export function getCrisisRestoreAssignments(
  state: GameState,
  civId: string,
): Extract<CrisisResponseAction, { kind: 'restore' }>[] {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return [];
  const profile = getChallengeProfileForCiv(state, civId);

  const crises = Object.values(state.activeCrises ?? {})
    .filter((c): c is ActiveCrisis =>
      c.targetCivId === civId && c.archetype === 'catastrophe' && c.stage === 'recovery')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (crises.length === 0) return [];

  const cityCenterKeys = new Set(Object.values(state.cities).map(city => hexKey(city.position)));

  const tileCandidates: { crisisId: string; tileKey: string; coord: Unit['position'] }[] = [];
  for (const crisis of crises) {
    const age = state.turn - crisis.startedTurn;
    if (age < profile.crisisResponseDelayTurns) continue;
    for (const tileKey of crisis.tileKeys) {
      const tile = state.map.tiles[tileKey];
      if (!tile) continue;
      if (!canRestoreLand(tile, civId, { isCityTile: cityCenterKeys.has(tileKey), currentTurn: state.turn })) continue;
      tileCandidates.push({ crisisId: crisis.id, tileKey, coord: tile.coord });
    }
  }
  if (tileCandidates.length === 0) return [];
  tileCandidates.sort((a, b) => a.tileKey.localeCompare(b.tileKey));

  const idleWorkers = Object.values(state.units)
    .filter((unit): unit is Unit =>
      unit.owner === civId && unit.type === 'worker' && !unit.hasActed
      && getWorkerChargesRemaining(unit) > 0 && !unit.transportId && !unit.workerTask && !unit.committedToRouteId)
    .sort((a, b) => a.id.localeCompare(b.id));

  const assignedWorkerIds = new Set<string>();
  const results: Extract<CrisisResponseAction, { kind: 'restore' }>[] = [];
  for (const candidate of tileCandidates) {
    let best: { worker: Unit; length: number; nextStep?: Unit['position'] } | null = null;
    for (const worker of idleWorkers) {
      if (assignedWorkerIds.has(worker.id)) continue;
      const path = findPath(worker.position, candidate.coord, state.map, 'land', {
        unit: worker, completedTechs: civ.techState.completed,
      });
      const length = path ? path.length : Infinity;
      if (!Number.isFinite(length)) continue;
      // A terrain route is not an executable command. Do not reserve a worker
      // behind an occupied/illegal first step and starve its reachable ordinary
      // jobs forever. Recompute next turn so cleared routes regain priority.
      if (path?.[1] && !resolveUnitMoveIntent(state, worker.id, path[1], { actor: 'ai', civId }).ok) continue;
      if (!best || length < best.length || (length === best.length && worker.id < best.worker.id)) {
        best = { worker, length, nextStep: path?.[1] };
      }
    }
    if (best) {
      assignedWorkerIds.add(best.worker.id);
      results.push({ kind: 'restore', crisisId: candidate.crisisId, tileKey: candidate.tileKey,
        workerUnitId: best.worker.id, nextStep: best.nextStep });
    }
  }
  return results;
}

/** The civ's own attrition crises (outbreak, famine), in a stable order. */
function getOwnAttritionCrises(state: GameState, civId: string): ActiveCrisis[] {
  // Famine (#590 MR3) reuses the same quarantine/fund-remedy response shape as
  // outbreak — both are attrition-style crises with cityIds-based spread/containment.
  return Object.values(state.activeCrises ?? {})
    .filter((c): c is ActiveCrisis => c.targetCivId === civId && (c.archetype === 'outbreak' || c.archetype === 'famine'))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * One remedy per civ per turn: the most-populous infected city across ALL of the civ's
 * attrition crises that doesn't already have a remedy underway.
 */
function chooseRemedyTarget(
  state: GameState,
  crises: readonly ActiveCrisis[],
  excludedCrisisIds: ReadonlySet<string>,
): { crisisId: string; city: City } | null {
  let best: { crisisId: string; city: City } | null = null;
  for (const crisis of crises) {
    if (excludedCrisisIds.has(crisis.id)) continue; // #919 MR1
    for (const cityId of crisis.cityIds) {
      if (crisis.remedyCompletionByCity?.[cityId] !== undefined) continue;
      const city = state.cities[cityId];
      if (!city) continue;
      if (!best || city.population > best.city.population ||
          (city.population === best.city.population && city.id < best.city.id)) {
        best = { crisisId: crisis.id, city };
      }
    }
  }
  return best;
}

/** Treasury the AI wants on hand before it funds a remedy: the cure's cost times its challenge multiplier. */
function remedyReserveFor(city: City, multiplier: number): number {
  return getCityAppeaseCost(city) * multiplier;
}

/**
 * The gold an AI civ is saving for its next crisis cure: exactly the treasury `getCrisisResponseActions`
 * waits for before it funds a single-city remedy, or 0 when there is nothing to cure. The rush-buy loop
 * (`applyAIGoldSpending`) keeps this back. Without it, rush-buys spent the treasury down to the upkeep
 * reserve every round, the cure threshold was never met, and a quarantined outbreak at standard difficulty
 * halved a city's yields for the rest of the game.
 */
export function getAiCrisisRemedyReserve(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return 0;
  const target = chooseRemedyTarget(state, getOwnAttritionCrises(state, civId), new Set());
  if (!target) return 0;
  return remedyReserveFor(target.city, getChallengeProfileForCiv(state, civId).crisisRemedyGoldMultiplier);
}

export function getCrisisResponseActions(state: GameState, civId: string): CrisisResponseAction[] {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return [];
  const profile = getChallengeProfileForCiv(state, civId);
  // Tougher-difficulty AI escalates to quarantine on a smaller outbreak (2 infected
  // cities) rather than waiting for 3 — same competence axis as crisisResponseDelayTurns.
  const spreadThreshold = 2 + (resolveChallengeForCiv(state, civId) === 'veteran' ? 0 : 1);

  const crises = getOwnAttritionCrises(state, civId);

  const actions: CrisisResponseAction[] = [];

  for (const crisis of crises) {
    const age = state.turn - crisis.startedTurn;
    if (age < profile.crisisResponseDelayTurns && crisis.cityIds.length < spreadThreshold) continue;
    const candidate = crisis.cityIds
      .filter(id => !crisis.quarantinedCityIds?.includes(id))
      .map(id => state.cities[id])
      .filter((c): c is City => !!c)
      .sort((a, b) => a.population - b.population || a.id.localeCompare(b.id))[0];
    if (candidate) actions.push({ kind: 'quarantine', crisisId: crisis.id, cityId: candidate.id });
  }

  // #919 MR1: prefer a single nationwide remedy for the WIDEST affordable outbreak.
  // Capped at one per civ per turn (like the single fund-remedy below) so a bad-luck
  // multi-outbreak turn can't drain the AI's whole treasury in one pass.
  const empireContainedCrisisIds = new Set<string>();
  if (civ.techState.completed.includes('medicine')) {
    let best: { crisisId: string; unremediedCount: number } | null = null;
    for (const crisis of crises) {
      if (crisis.archetype !== 'outbreak') continue;
      if (crisis.sabotage !== undefined && crisis.sabotage.untilTurn > state.turn) continue;
      const unremedied = crisis.cityIds.filter(id => crisis.remedyCompletionByCity?.[id] === undefined);
      if (unremedied.length < 2) continue;
      const cost = unremedied.reduce((sum, id) => {
        const c = state.cities[id];
        return sum + (c ? getCityAppeaseCost(c) : 0);
      }, 0);
      if (civ.gold < cost * profile.crisisRemedyGoldMultiplier) continue;
      if (!best || unremedied.length > best.unremediedCount ||
          (unremedied.length === best.unremediedCount && crisis.id < best.crisisId)) {
        best = { crisisId: crisis.id, unremediedCount: unremedied.length };
      }
    }
    if (best) {
      actions.push({ kind: 'empire-contain', crisisId: best.crisisId });
      empireContainedCrisisIds.add(best.crisisId);
    }
  }

  const bestRemedy = chooseRemedyTarget(state, crises, empireContainedCrisisIds);
  if (bestRemedy && civ.gold >= remedyReserveFor(bestRemedy.city, profile.crisisRemedyGoldMultiplier)) {
    actions.push({ kind: 'fund-remedy', crisisId: bestRemedy.crisisId, cityId: bestRemedy.city.id });
  }

  actions.push(...getCrisisRestoreAssignments(state, civId));

  return actions;
}

export function applyCrisisResponses(state: GameState, bus: EventBus): GameState {
  let next = state;
  for (const civId of Object.keys(next.civilizations).sort()) {
    for (const action of getCrisisResponseActions(next, civId)) {
      // 'restore' requires unit movement to reach the tile — it's executed via
      // the AI tactical worker-assignment layer (ai-tactics.ts), not here.
      if (action.kind === 'quarantine') {
        next = dispatchEngineCrisisChoice(next, {
          actor: { kind: 'ai', civId },
          choice: { kind: 'quarantine-city', crisisId: action.crisisId, cityId: action.cityId },
          bus,
        }).state;
      } else if (action.kind === 'fund-remedy') {
        next = dispatchEngineCrisisChoice(next, {
          actor: { kind: 'ai', civId },
          choice: { kind: 'fund-remedy', crisisId: action.crisisId, cityId: action.cityId },
          bus,
        }).state;
      } else if (action.kind === 'empire-contain') {
        next = dispatchEngineCrisisChoice(next, {
          actor: { kind: 'ai', civId },
          choice: { kind: 'empire-contain', crisisId: action.crisisId },
          bus,
        }).state; // #919 MR1
      }
    }
  }
  return next;
}
