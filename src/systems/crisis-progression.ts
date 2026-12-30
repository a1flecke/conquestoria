import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
// #1012: archetype-specific per-turn behavior — "what happens to THIS crisis on THIS
// tick, given its archetype." This is crisis-specific POLICY: outbreak/famine spread and
// remedy resolution, catastrophe blast/recovery, hunt spawn/escalation. The generic
// "iterate active crises, apply a tick, keep or drop the result" loop that CALLS
// `tickCrisisByArchetype` lives in crisis-lifecycle.ts — that seam (dispatch vs. the
// archetype bodies dispatched to) is exactly the boundary #990 will generalize into a
// reusable staged-lifecycle engine, with these archetype bodies becoming crisis's own
// stage handlers rather than the only kind that can exist.
import { buildUnitOccupancy, createUnit, getBlockingMapEntityKeysForOwner, getUnitIdsAtCoord } from '@/domain/units';
import type { ActiveCrisis, BeastLair, City, GameState, HexCoord } from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import { resolveCivDefinition, resolvePressureSeverityForCiv, resolveWorldPressureFlags, withMajorCiv, withUnit } from '@/domain/civs';
import { createPirateFleetNear, pickBanditName } from './threat-pressure-system';
import { getCrisisFlavor, type CrisisFlavor } from './crisis-flavor-definitions';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { spawnBarbarianCamp } from './barbarian-camp-placement';
import { BEAST_DEFINITIONS, type BeastDefinition } from './beast-definitions';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isTerrainPassableForBeast } from './beast-system';
import { applyInteractionReputation, getCrisisInteractionDefinition } from './crisis-interaction-system';
import { calculateProjectedCityYields } from '@/domain/cities';
import { resolveCivilizationEra } from '@/domain/research';
import { cureImmunityWindow } from './crisis-effects';
import { getHuntBeastUnitIds } from './hunt-crisis-linkage';

type CrisisTickResult = { crisis: ActiveCrisis | null; state: GameState; events: readonly PendingEvent[] };

// ── Outbreak resolver ────────────────────────────────────────────────────────

// #1940: outbreaks spread to nearby same-owner cities rather than teleporting across oceans.
const OUTBREAK_MAX_SPREAD_DISTANCE = 8;

// #919 MR1: drop expired re-infection-immunity entries so curedUntilTurn stays bounded.
function pruneExpiredCureImmunity(crisis: ActiveCrisis, turn: number): ActiveCrisis {
  if (!crisis.curedUntilTurn) return crisis;
  const live = Object.fromEntries(
    Object.entries(crisis.curedUntilTurn).filter(([, until]) => until >= turn),
  );
  return { ...crisis, curedUntilTurn: Object.keys(live).length > 0 ? live : undefined };
}

function tickOutbreakCrisis(
  state: GameState,
  crisis: ActiveCrisis,
): CrisisTickResult {
  const flavor = getCrisisFlavor(crisis.flavorId);
  if (!flavor) return { crisis: null, state, events: [] };

  // #1940: quarantining every afflicted city actively accelerates outbreak burnout (+2/turn).
  const allQuarantined = crisis.cityIds.length > 0
    && crisis.cityIds.every(id => crisis.quarantinedCityIds?.includes(id) === true);
  const baseTurnsInStage = Number.isFinite(crisis.turnsInStage) ? Math.max(0, crisis.turnsInStage) : 0;
  let working: ActiveCrisis = { ...crisis, turnsInStage: baseTurnsInStage + (allQuarantined ? 2 : 1) };
  let nextState = state;
  const events: PendingEvent[] = [];
  const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];

  // #526 MR7 sabotage_relief: an unexpired sabotage pauses remedy completions entirely
  // (spread below is unaffected); clear it once its window passes so remedy resumes.
  if (working.sabotage && (!Number.isFinite(working.sabotage.untilTurn) || working.sabotage.untilTurn <= state.turn)) {
    working = { ...working, sabotage: undefined };
  }
  const remedyPaused = working.sabotage !== undefined && Number.isFinite(working.sabotage.untilTurn) && working.sabotage.untilTurn > state.turn;

  working = pruneExpiredCureImmunity(working, state.turn); // #919 MR1

  // Remedy completion
  if (working.remedyCompletionByCity && !remedyPaused) {
    const remaining: Record<string, number> = {};
    let cityIds = working.cityIds;
    let quarantinedCityIds = working.quarantinedCityIds;
    const curedUntilTurn: Record<string, number> = { ...(working.curedUntilTurn ?? {}) };
    const civ = nextState.civilizations[working.targetCivId];
    for (const [cityId, completionTurn] of Object.entries(working.remedyCompletionByCity)) {
      if (Number.isFinite(state.turn) && Number.isFinite(completionTurn) && state.turn >= completionTurn) {
        cityIds = cityIds.filter(id => id !== cityId);
        quarantinedCityIds = quarantinedCityIds?.filter(id => id !== cityId);
        curedUntilTurn[cityId] = state.turn + cureImmunityWindow(civ); // #919 MR1
      } else if (Number.isFinite(completionTurn)) {
        remaining[cityId] = completionTurn;
      }
    }
    working = { ...working, cityIds, quarantinedCityIds, remedyCompletionByCity: remaining, curedUntilTurn };
  }

  if (working.cityIds.length === 0) {
    events.push({
      type: 'crisis:resolved',
      data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'contained' },
    });
    return { crisis: null, state: nextState, events };
  }

  // Explorer auto-expiry
  if (severity.autoExpireTurns !== null && working.turnsInStage >= severity.autoExpireTurns) {
    events.push({
      type: 'crisis:resolved',
      data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'expired' },
    });
    return { crisis: null, state: nextState, events };
  }

  // Veteran pop loss
  if (severity.popLossEveryNTurnsIgnored !== null &&
      working.turnsInStage % severity.popLossEveryNTurnsIgnored === 0) {
    const cities = { ...nextState.cities };
    for (const cityId of working.cityIds) {
      if (working.quarantinedCityIds?.includes(cityId)) continue;
      if (working.remedyCompletionByCity?.[cityId] !== undefined) continue;
      const city = cities[cityId];
      if (!city) continue;
      const safePop = Number.isFinite(city.population) ? city.population : 1;
      cities[cityId] = { ...city, population: Math.max(1, safePop - 1) };
    }
    nextState = { ...nextState, cities };
  }

  // Spread
  const owner = working.targetCivId;
  for (const cityId of [...working.cityIds]) {
    if (working.quarantinedCityIds?.includes(cityId)) continue;
    if (working.remedyCompletionByCity?.[cityId] !== undefined) continue; // #919 MR1: a remedy-underway city no longer spreads
    const city = nextState.cities[cityId];
    if (!city) continue;
    // #982: one draw per (crisis, city) per turn -- the enclosing loop visits
    // each cityId at most once per tick, so no ordinal is needed.
    const rng = createSimulationRng(nextState, { domain: 'crisis-spread', eventId: working.id, targetId: cityId });
    const boost = flavor.spreadBoostPredicate?.(nextState, city) ? 0.15 : 0;
    if (rng() >= 0.20 + boost) continue;
    const candidates = Object.values(nextState.cities)
      .filter(c =>
        c.owner === owner &&
        !working.cityIds.includes(c.id) &&
        mapDistance(nextState.map, c.position, city.position) <= OUTBREAK_MAX_SPREAD_DISTANCE &&
        !(working.curedUntilTurn?.[c.id] !== undefined && requireIndex(working.curedUntilTurn, c.id) >= nextState.turn)); // #919 MR1 / #1940
    if (candidates.length === 0) continue;
    const target = candidates.reduce((closest, c) =>
      mapDistance(nextState.map, c.position, city.position) < mapDistance(nextState.map, closest.position, city.position) ? c : closest);
    working = { ...working, cityIds: [...working.cityIds, target.id] };
    events.push({ type: 'crisis:spread', data: { crisisId: working.id, fromCityId: cityId, toCityId: target.id } });
  }

  return { crisis: working, state: nextState, events };
}

// ── Famine resolver (#590 MR3) ───────────────────────────────────────────────

// Consecutive turns a city's food surplus must stay positive before the famine
// auto-resolves out of that city — independent of remedy/quarantine (issue #590:
// "containment accelerates while the afflicted city's food surplus > 0"). Shorter
// than plague's autoExpireTurns (5) since this is a player-influenceable mechanic
// (farms, granary, aid can all push surplus positive), not a pure timer.
export const FAMINE_CONTAINMENT_SURPLUS_TURNS = 3;

function tickFamineCrisis(
  state: GameState,
  crisis: ActiveCrisis,
): CrisisTickResult {
  const flavor = getCrisisFlavor(crisis.flavorId);
  if (!flavor) return { crisis: null, state, events: [] };

  // #1940: quarantining every afflicted city actively accelerates outbreak burnout (+2/turn).
  const allQuarantined = crisis.cityIds.length > 0
    && crisis.cityIds.every(id => crisis.quarantinedCityIds?.includes(id) === true);
  const baseTurnsInStage = Number.isFinite(crisis.turnsInStage) ? Math.max(0, crisis.turnsInStage) : 0;
  let working: ActiveCrisis = { ...crisis, turnsInStage: baseTurnsInStage + (allQuarantined ? 2 : 1) };
  let nextState = state;
  const events: PendingEvent[] = [];
  const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];

  if (working.sabotage && (!Number.isFinite(working.sabotage.untilTurn) || working.sabotage.untilTurn <= state.turn)) {
    working = { ...working, sabotage: undefined };
  }
  const remedyPaused = working.sabotage !== undefined && Number.isFinite(working.sabotage.untilTurn) && working.sabotage.untilTurn > state.turn;

  working = pruneExpiredCureImmunity(working, state.turn); // #919 MR1

  // Remedy completion — identical shape to tickOutbreakCrisis, plus clearing any
  // surplus-streak bookkeeping for a city that just left via remedy.
  if (working.remedyCompletionByCity && !remedyPaused) {
    const remaining: Record<string, number> = {};
    let cityIds = working.cityIds;
    let quarantinedCityIds = working.quarantinedCityIds;
    let surplusStreak = working.famineSurplusStreakByCity;
    const curedUntilTurn: Record<string, number> = { ...(working.curedUntilTurn ?? {}) };
    const civ = nextState.civilizations[working.targetCivId];
    for (const [cityId, completionTurn] of Object.entries(working.remedyCompletionByCity)) {
      if (Number.isFinite(state.turn) && Number.isFinite(completionTurn) && state.turn >= completionTurn) {
        cityIds = cityIds.filter(id => id !== cityId);
        quarantinedCityIds = quarantinedCityIds?.filter(id => id !== cityId);
        curedUntilTurn[cityId] = state.turn + cureImmunityWindow(civ); // #919 MR1
        if (surplusStreak && cityId in surplusStreak) {
          const { [cityId]: _removed, ...rest } = surplusStreak;
          surplusStreak = rest;
        }
      } else if (Number.isFinite(completionTurn)) {
        remaining[cityId] = completionTurn;
      }
    }
    working = { ...working, cityIds, quarantinedCityIds, remedyCompletionByCity: remaining, famineSurplusStreakByCity: surplusStreak, curedUntilTurn };
  }

  if (working.cityIds.length === 0) {
    events.push({
      type: 'crisis:resolved',
      data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'contained' },
    });
    return { crisis: null, state: nextState, events };
  }

  // Explorer auto-expiry — identical to tickOutbreakCrisis.
  if (severity.autoExpireTurns !== null && working.turnsInStage >= severity.autoExpireTurns) {
    events.push({
      type: 'crisis:resolved',
      data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'expired' },
    });
    return { crisis: null, state: nextState, events };
  }

  // Veteran pop loss — epidemic-control (era 6 tech) halves the effective interval.
  // Scoped to famine only: the tech's promise text says "population loss from famine",
  // never disease — plague/red-tide (still outbreak) are intentionally unaffected.
  if (severity.popLossEveryNTurnsIgnored !== null) {
    const targetCiv = nextState.civilizations[working.targetCivId];
    const hasEpidemicControl = targetCiv?.techState.completed.includes('epidemic-control') ?? false;
    const effectiveInterval = hasEpidemicControl
      ? severity.popLossEveryNTurnsIgnored * 2
      : severity.popLossEveryNTurnsIgnored;
    if (working.turnsInStage % effectiveInterval === 0) {
      const cities = { ...nextState.cities };
      for (const cityId of working.cityIds) {
        if (working.quarantinedCityIds?.includes(cityId)) continue;
        if (working.remedyCompletionByCity?.[cityId] !== undefined) continue;
        const city = cities[cityId];
        if (!city) continue;
        const safePop = Number.isFinite(city.population) ? city.population : 1;
        cities[cityId] = { ...city, population: Math.max(1, safePop - 1) };
      }
      nextState = { ...nextState, cities };
    }
  }

  // Spread — identical shape to tickOutbreakCrisis.
  const owner = working.targetCivId;
  for (const cityId of [...working.cityIds]) {
    if (working.quarantinedCityIds?.includes(cityId)) continue;
    if (working.remedyCompletionByCity?.[cityId] !== undefined) continue; // #919 MR1: parity with tickOutbreakCrisis
    const city = nextState.cities[cityId];
    if (!city) continue;
    // #982: same domain tag as tickOutbreakCrisis's identical spread roll --
    // safe because the two never tick the same crisis instance (each crisis
    // flavor has exactly one active-stage ticker), so `working.id` never
    // collides between them.
    const rng = createSimulationRng(nextState, { domain: 'crisis-spread', eventId: working.id, targetId: cityId });
    const boost = flavor.spreadBoostPredicate?.(nextState, city) ? 0.15 : 0;
    if (rng() >= 0.20 + boost) continue;
    const candidates = Object.values(nextState.cities)
      .filter(c =>
        c.owner === owner &&
        !working.cityIds.includes(c.id) &&
        mapDistance(nextState.map, c.position, city.position) <= OUTBREAK_MAX_SPREAD_DISTANCE &&
        !(working.curedUntilTurn?.[c.id] !== undefined && requireIndex(working.curedUntilTurn, c.id) >= nextState.turn)); // #919 MR1 / #1940
    if (candidates.length === 0) continue;
    const target = candidates.reduce((closest, c) =>
      mapDistance(nextState.map, c.position, city.position) < mapDistance(nextState.map, closest.position, city.position) ? c : closest);
    working = { ...working, cityIds: [...working.cityIds, target.id] };
    events.push({ type: 'crisis:spread', data: { crisisId: working.id, fromCityId: cityId, toCityId: target.id } });
  }

  // Passive auto-contain: consecutive turns of positive food surplus resolve a city
  // out of the crisis on its own, independent of remedy/quarantine (issue #590). Not
  // blocked by quarantine — quarantine's job is stopping SPREAD, not the afflicted
  // city's own recovery.
  const civ = nextState.civilizations[owner];
  const bonusEffect = civ ? resolveCivDefinition(nextState, civ.civType)?.bonusEffect : undefined;
  const nextSurplusStreak: Record<string, number> = { ...(working.famineSurplusStreakByCity ?? {}) };
  let remainingCityIds = working.cityIds;
  for (const cityId of working.cityIds) {
    const city = nextState.cities[cityId];
    if (!city) continue;
    const projectedYields = calculateProjectedCityYields(nextState, cityId, bonusEffect);
    const food = Number.isFinite(projectedYields.food) ? projectedYields.food : 0;
    const population = Number.isFinite(city.population) ? Math.max(0, city.population) : 0;
    const surplus = food - population;
    if (surplus > 0) {
      const prevStreak = nextSurplusStreak[cityId];
      const baseStreak = typeof prevStreak === 'number' && Number.isFinite(prevStreak) ? Math.max(0, prevStreak) : 0;
      const streak = baseStreak + 1;
      if (streak >= FAMINE_CONTAINMENT_SURPLUS_TURNS) {
        remainingCityIds = remainingCityIds.filter(id => id !== cityId);
        delete nextSurplusStreak[cityId];
      } else {
        nextSurplusStreak[cityId] = streak;
      }
    } else {
      delete nextSurplusStreak[cityId];
    }
  }
  working = {
    ...working,
    cityIds: remainingCityIds,
    quarantinedCityIds: working.quarantinedCityIds?.filter(id => remainingCityIds.includes(id)),
    famineSurplusStreakByCity: Object.keys(nextSurplusStreak).length > 0 ? nextSurplusStreak : undefined,
  };

  if (working.cityIds.length === 0) {
    events.push({
      type: 'crisis:resolved',
      data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'contained' },
    });
    return { crisis: null, state: nextState, events };
  }

  return { crisis: working, state: nextState, events };
}

// ── Catastrophe resolver ─────────────────────────────────────────────────────

const CATASTROPHE_RECOVERY_WINDOW_TURNS = 5;

function applyCatastropheShock(
  state: GameState,
  crisis: ActiveCrisis,
): CrisisTickResult {
  const flavor = getCrisisFlavor(crisis.flavorId);
  const params = flavor?.catastrophe;
  const cityId = crisis.cityIds[0];
  const targetCity = cityId === undefined ? undefined : state.cities[cityId];
  if (!flavor || !params || !targetCity) {
    return {
      crisis: null,
      state,
      events: [{ type: 'crisis:resolved', data: { crisisId: crisis.id, flavorId: crisis.flavorId, civId: crisis.targetCivId, outcome: 'abandoned' } }],
    };
  }

  const owner = crisis.targetCivId;
  const epicenterCandidates = mapHexesInRange(state.map, targetCity.position, params.blastRadius)
    .filter(coord => state.map.tiles[hexKey(coord)]?.owner === owner);
  if (epicenterCandidates.length === 0) {
    // No owned tile to strike (shouldn't happen — the target city's own tile is always
    // owned by its civ — but never silently transition to 'recovery' with empty
    // tileKeys: the next tick's "every tile cleared" check is vacuously true on an
    // empty array and would wrongly resolve 'recovered' with a bonus for a crisis
    // that never actually devastated anything.
    return {
      crisis: null,
      state,
      events: [{ type: 'crisis:resolved', data: { crisisId: crisis.id, flavorId: crisis.flavorId, civId: crisis.targetCivId, outcome: 'abandoned' } }],
    };
  }

  // #982: one epicenter roll per crisis instance per onset tick.
  const rng = createSimulationRng(state, { domain: 'crisis-epicenter', eventId: crisis.id });
  const epicenter = requireIndex(epicenterCandidates, Math.floor(rng() * epicenterCandidates.length));
  const epicenterKey = hexKey(epicenter);

  if (!Number.isFinite(state.turn)) {
    return { crisis, state, events: [] };
  }
  const devastationTurns = params.devastationTurnsByChallenge[resolvePressureSeverityForCiv(state, owner)];
  const devastatedUntilTurn = state.turn + devastationTurns;
  const affectedKeys = mapHexesInRange(state.map, epicenter, params.blastRadius)
    .map(hexKey)
    .filter(key => {
      const t = state.map.tiles[key];
      if (!t || t.owner !== owner) return false;
      // A tile's devastatedUntilTurn is a single value, not a per-crisis list — if two
      // overlapping catastrophes both claimed it, the second shock would silently
      // overwrite the first crisis's timer and corrupt its own resolution bookkeeping
      // (it would keep waiting on a devastatedUntilTurn it no longer owns). Never
      // re-claim a tile another still-active catastrophe already devastated.
      if (t.devastatedUntilTurn !== undefined && t.devastatedUntilTurn > state.turn) return false;
      return true;
    });
  if (affectedKeys.length === 0) {
    // Every candidate tile in blast radius is already claimed by another active
    // catastrophe — nothing new for this crisis to do.
    return {
      crisis: null,
      state,
      events: [{ type: 'crisis:resolved', data: { crisisId: crisis.id, flavorId: crisis.flavorId, civId: crisis.targetCivId, outcome: 'abandoned' } }],
    };
  }

  const isVeteran = resolvePressureSeverityForCiv(state, owner) === 'veteran';
  const destroysImprovement = params.destroysEpicenterImprovement && isVeteran && resolveCivilizationEra(state.civilizations[owner]?.techState.completed ?? []) >= 3;

  const tiles = { ...state.map.tiles };
  for (const key of affectedKeys) {
    const tile = requireIndex(tiles, key);
    tiles[key] = {
      ...tile,
      devastatedUntilTurn,
      ...(destroysImprovement && key === epicenterKey ? { improvement: 'none' as const } : {}),
    };
  }

  const nextState: GameState = { ...state, map: { ...state.map, tiles } };
  const updated: ActiveCrisis = { ...crisis, stage: 'recovery', tileKeys: affectedKeys };
  return {
    crisis: updated,
    state: nextState,
    events: [{ type: 'crisis:escalated', data: { crisisId: crisis.id, stage: 'recovery' } }],
  };
}

function tickCatastropheCrisis(
  state: GameState,
  crisis: ActiveCrisis,
): CrisisTickResult {
  const flavor = getCrisisFlavor(crisis.flavorId);
  if (!flavor?.catastrophe) return { crisis: null, state, events: [] };

  const baseTurnsInStage = Number.isFinite(crisis.turnsInStage) ? Math.max(0, crisis.turnsInStage) : 0;
  let working: ActiveCrisis = { ...crisis, turnsInStage: baseTurnsInStage + 1 };
  let nextState = state;

  if (working.stage === 'active') {
    const shocked = applyCatastropheShock(nextState, working);
    nextState = shocked.state;
    if (!shocked.crisis) return { crisis: null, state: nextState, events: shocked.events };
    working = shocked.crisis;
    return { crisis: working, state: nextState, events: shocked.events };
  }

  const tiles = working.tileKeys.map(key => nextState.map.tiles[key]).filter((t): t is NonNullable<typeof t> => !!t);
  const stillDevastated = tiles.some(t => t.devastatedUntilTurn !== undefined && t.devastatedUntilTurn > nextState.turn);
  if (stillDevastated) return { crisis: working, state: nextState, events: [] };

  // Every tile has cleared, either by active restoration (devastatedUntilTurn cleared to
  // undefined before its natural expiry) or by the timer simply passing. Only the former,
  // completed within the recovery window, earns the resilience bonus.
  const allActivelyRestored = tiles.every(t => t.devastatedUntilTurn === undefined);
  const withinWindow = nextState.turn <= working.startedTurn + CATASTROPHE_RECOVERY_WINDOW_TURNS;
  const challenge = resolvePressureSeverityForCiv(nextState, working.targetCivId);

  if (allActivelyRestored && withinWindow) {
    const cities = { ...nextState.cities };
    for (const cityId of working.cityIds) {
      const city = cities[cityId];
      if (city) cities[cityId] = { ...city, resilienceBonusUntilTurn: nextState.turn + CATASTROPHE_RECOVERY_WINDOW_TURNS };
    }
    nextState = { ...nextState, cities };
    return {
      crisis: null,
      state: nextState,
      events: [{ type: 'crisis:resolved', data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'recovered' } }],
    };
  }

  const outcome = challenge === 'explorer' ? 'recovered' : 'expired';
  return {
    crisis: null,
    state: nextState,
    events: [{ type: 'crisis:resolved', data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome } }],
  };
}

// ── Hunt resolver ────────────────────────────────────────────────────────────

const HUNT_ESCALATION_TURNS = 5;

// 3-5 tiles from the target city, in unclaimed wilderness (not just "not the target's
// own territory" — a rival civ's nearby garrison could otherwise kill the foe before the
// target player gets a turn, handing them the reward and defeating the "go fight it"
// loop for the player the hunt was actually scheduled for), on terrain the foe can
// actually occupy, and never stacking on another unit — same spawn-occupancy contract
// as every other entity-spawn path in the game.
// Target-era hunt strength curves calibrated against the agreed #2333 Tier 2-3 band
// (25-45% 1v1 vs contemporary mainline unit, >=85% with a 2-3 unit hunting party).
const HUNT_LAND_STRENGTH_BY_ERA: readonly number[] = [
  0, 18, 30, 41, 44, 44, 54, 54, 54, 64, 64, 74, 74, 74,
];
const HUNT_NAVAL_STRENGTH_BY_ERA: readonly number[] = [
  0, 38, 38, 38, 38, 38, 40, 44, 52, 68, 72, 72, 72, 72,
];

function computeHuntBeastStrength(def: BeastDefinition, targetEra: number): number {
  const baseStrength = UNIT_DEFINITIONS[def.unitType].strength;
  const clampedEra = Math.max(1, Math.min(13, Math.floor(targetEra)));
  if (def.id === 'dire_wolf') {
    // Tier-1 pack creature: scales modestly per era while remaining a pack threat, never tank-level solo.
    return Math.max(baseStrength, 12 + (clampedEra - 1) * 4);
  }
  const table = def.navalOnly ? HUNT_NAVAL_STRENGTH_BY_ERA : HUNT_LAND_STRENGTH_BY_ERA;
  return Math.max(baseStrength, table[clampedEra] ?? baseStrength);
}

function selectHuntBeastDefinition(
  flavor: CrisisFlavor,
  targetEra: number,
  rng: () => number,
): BeastDefinition | null {
  const explicitIds = flavor.hunt?.beastIds;
  if (explicitIds && explicitIds.length > 0) {
    const chosenId = requireIndex(explicitIds, Math.floor(rng() * explicitIds.length));
    return BEAST_DEFINITIONS[chosenId];
  }
  // Ordinary land hunts never spawn the Ancient Dragon (world boss) or naval-only Sea Serpent.
  const landPool = Object.values(BEAST_DEFINITIONS).filter(
    def => def.id !== 'ancient_dragon' && !def.navalOnly && def.awakenEra <= targetEra,
  );
  if (landPool.length === 0) return null;
  // Once Tier 2+ beasts are awake (Era 3+), keep Tier-1 Boars/Wolves out of generic awakening hunts.
  const tierMatched = targetEra >= 3 ? landPool.filter(def => def.tier >= 2) : landPool;
  const eligible = tierMatched.length > 0 ? tierMatched : landPool;
  return requireIndex(eligible, Math.floor(rng() * eligible.length));
}

function findHuntSpawnHexes(
  state: GameState,
  targetCity: City,
  isPassable: (terrain: string) => boolean,
  rng: () => number,
  count: number,
): HexCoord[] {
  const occupancy = buildUnitOccupancy(state.units);
  // A barbarian camp or pirate enclave blocks a beast exactly as it blocks movement (camps sit on unclaimed land).
  const blocked = getBlockingMapEntityKeysForOwner(state, BEAST_OWNER);
  const candidates = mapHexesInRange(state.map, targetCity.position, 5)
    .filter(coord => mapDistance(state.map, coord, targetCity.position) >= 3)
    .filter(coord => {
      const tile = state.map.tiles[hexKey(coord)];
      if (!tile) return false;
      if (tile.owner !== null) return false;
      if (!isPassable(tile.terrain)) return false;
      if (blocked.has(hexKey(coord))) return false;
      return getUnitIdsAtCoord(occupancy, coord).length === 0;
    });
  if (candidates.length === 0) return [];
  const leaderHex = requireIndex(candidates, Math.floor(rng() * candidates.length));
  if (count <= 1) return [leaderHex];
  const leaderKey = hexKey(leaderHex);
  const packmates = candidates
    .filter(coord => hexKey(coord) !== leaderKey)
    .sort((a, b) =>
      mapDistance(state.map, a, leaderHex) - mapDistance(state.map, b, leaderHex)
      || hexKey(a).localeCompare(hexKey(b)),
    )
    .slice(0, count - 1);
  return [leaderHex, ...packmates];
}

function spawnBeastHunt(
  state: GameState,
  crisis: ActiveCrisis,
  flavor: CrisisFlavor,
  targetCity: City,
  rng: () => number,
): { crisis: ActiveCrisis | null; state: GameState } {
  const targetEra = resolveCivilizationEra(state.civilizations[crisis.targetCivId]?.techState.completed ?? []);
  const def = selectHuntBeastDefinition(flavor, targetEra, rng);
  if (!def) return { crisis: null, state };

  const desiredCount = flavor.hunt?.spawnPack ? Math.max(1, def.packSize) : 1;
  const spawnHexes = findHuntSpawnHexes(
    state, targetCity,
    terrain => isTerrainPassableForBeast(def.unitType, terrain), rng, desiredCount,
  );
  if (spawnHexes.length === 0) return { crisis: null, state };

  const scaledStrength = computeHuntBeastStrength(def, targetEra);
  const idCounters = draftOf(state.idCounters);
  let nextState = state;
  const spawnedUnitIds: string[] = [];
  for (const hex of spawnHexes) {
    const beastUnit = createUnit(def.unitType, BEAST_OWNER, hex, idCounters);
    beastUnit.combatStrengthOverride = scaledStrength;
    nextState = withUnit(nextState, beastUnit);
    spawnedUnitIds.push(beastUnit.id);
  }
  const leaderUnitId = requireIndex(spawnedUnitIds, 0);
  const leaderHex = requireIndex(spawnHexes, 0);
  const lairId = `hunt-lair-${crisis.id}`;
  const lair: BeastLair = {
    id: lairId, beastId: def.id, position: { ...leaderHex }, status: 'awake',
    strength: 0, awakenedTurn: state.turn, unitIds: spawnedUnitIds,
  };
  const existingBeasts = nextState.beasts ?? { mode: 'wild' as const, lairs: {}, sightingsByCiv: {} };

  nextState = {
    ...nextState,
    idCounters,
    beasts: { ...existingBeasts, lairs: { ...existingBeasts.lairs, [lairId]: lair } },
  };
  return {
    crisis: { ...crisis, stage: 'menacing', huntEntityId: leaderUnitId, foeName: def.name },
    state: nextState,
  };
}

function spawnBarbarianHunt(
  state: GameState,
  crisis: ActiveCrisis,
  rng: () => number,
): { crisis: ActiveCrisis | null; state: GameState } {
  const civ = state.civilizations[crisis.targetCivId];
  const cityPositions = Object.values(state.cities).map(c => c.position);
  const existingCamps = Object.values(state.barbarianCamps);
  // spawnBarbarianCamp (barbarian-system.ts) still takes a raw int seed --
  // derived from the canonical stream here rather than refactoring its
  // signature, since #982 only requires the *root* seed to be gameId-rooted,
  // not every downstream consumer's parameter shape.
  const seed = Math.floor(rng() * 2147483647);
  const occupiedHexKeys = new Set([
    ...Object.keys(buildUnitOccupancy(state.units).unitIdsByHex),
    // #1704 (A3): a camp never lands on a pirate stronghold or a city either.
    ...getBlockingMapEntityKeysForOwner(state, 'barbarian'),
  ]);
  const idCounters = draftOf(state.idCounters);
  const camp = spawnBarbarianCamp(state.map, cityPositions, existingCamps, seed, idCounters, occupiedHexKeys);
  if (!camp) return { crisis: null, state };

  const foeName = pickBanditName(civ?.civType ?? 'generic', rng);
  const namedCamp = { ...camp, banditLordName: foeName };
  const nextState: GameState = {
    ...state,
    idCounters,
    barbarianCamps: { ...state.barbarianCamps, [namedCamp.id]: namedCamp },
  };
  return {
    crisis: { ...crisis, stage: 'menacing', huntEntityId: namedCamp.id, foeName },
    state: nextState,
  };
}

function spawnPirateHunt(
  state: GameState,
  crisis: ActiveCrisis,
  targetCity: City,
  rng: () => number,
): { crisis: ActiveCrisis | null; state: GameState } {
  const civ = state.civilizations[crisis.targetCivId];
  const landmassId = state.map.tiles[hexKey(targetCity.position)]?.regionKey;
  if (!landmassId) return { crisis: null, state };
  const { state: nextState, fleetId } = createPirateFleetNear(state, crisis.targetCivId, landmassId, targetCity, rng);
  if (!fleetId) return { crisis: null, state };

  const foeName = pickBanditName(civ?.civType ?? 'generic', rng);
  return {
    crisis: { ...crisis, stage: 'menacing', huntEntityId: fleetId, foeName },
    state: nextState,
  };
}

function huntEntityExists(state: GameState, crisis: ActiveCrisis, flavor: CrisisFlavor): boolean {
  const entityId = crisis.huntEntityId;
  if (!entityId) return false;
  switch (flavor.hunt?.spawnKind) {
    case 'beast':
      return getHuntBeastUnitIds(state, crisis).some(unitId => {
        const unit = state.units[unitId];
        return Boolean(unit && Number.isFinite(unit.health) && unit.health > 0);
      });
    case 'barbarian-camp': return !!state.barbarianCamps[entityId];
    case 'pirate': {
      // Older saves can still contain a fleet whose ship has already sunk.
      const fleet = state.pirateFleets?.[entityId];
      const ship = fleet ? state.units[fleet.unitId] : undefined;
      return Boolean(ship && Number.isFinite(ship.health) && ship.health > 0);
    }
    case undefined:
    default: return false;
  }
}

function tickHuntCrisis(
  state: GameState,
  crisis: ActiveCrisis,
): CrisisTickResult {
  const flavor = getCrisisFlavor(crisis.flavorId);
  if (!flavor?.hunt) return { crisis: null, state, events: [] };

  const baseTurnsInStage = Number.isFinite(crisis.turnsInStage) ? Math.max(0, crisis.turnsInStage) : 0;
  let working: ActiveCrisis = { ...crisis, turnsInStage: baseTurnsInStage + 1 };
  let nextState = state;
  const events: PendingEvent[] = [];

  if (working.stage === 'active') {
    const cityId = working.cityIds[0];
    const targetCity = cityId === undefined ? undefined : state.cities[cityId];
    if (!targetCity) {
      events.push({ type: 'crisis:resolved', data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'abandoned' } });
      return { crisis: null, state: nextState, events };
    }
    // #982: one hunt-spawn roll per crisis instance per active-stage tick.
    const rng = createSimulationRng(state, { domain: 'crisis-hunt-spawn', eventId: working.id });
    const spawned = flavor.hunt.spawnKind === 'beast'
      ? spawnBeastHunt(nextState, working, flavor, targetCity, rng)
      : flavor.hunt.spawnKind === 'barbarian-camp'
        ? spawnBarbarianHunt(nextState, working, rng)
        : spawnPirateHunt(nextState, working, targetCity, rng);
    nextState = spawned.state;
    if (!spawned.crisis) {
      // No legal spawn hex / no candidate — nothing for this hunt to menace with.
      events.push({ type: 'crisis:resolved', data: { crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'abandoned' } });
      return { crisis: null, state: nextState, events };
    }
    events.push({
      type: 'crisis:escalated',
      data: {
        crisisId: spawned.crisis.id, stage: 'menacing',
        civId: spawned.crisis.targetCivId, foeName: spawned.crisis.foeName,
      },
    });
    return { crisis: spawned.crisis, state: nextState, events };
  }

  if (huntEntityExists(nextState, working, flavor)) {
    const challenge = resolvePressureSeverityForCiv(nextState, working.targetCivId);
    if (challenge === 'veteran' && working.stage === 'menacing' && working.turnsInStage >= HUNT_ESCALATION_TURNS) {
      working = { ...working, stage: 'assaulting' };
      events.push({
        type: 'crisis:escalated',
        data: {
          crisisId: working.id, stage: 'assaulting',
          civId: working.targetCivId, foeName: working.foeName,
        },
      });
    }
    return { crisis: working, state: nextState, events };
  }

  // The foe is gone — resolve 'hunted' regardless of who claimed the kill. The
  // beast-slayer's feast (feastUntilTurn on the killer civ) is applied by whichever
  // combat/camp-destruction path recorded lastHuntKillerCivId on this crisis; if none
  // did (e.g. the entity was removed by some other path), fall back to the target civ
  // per the plan's "fall back to the target civ if unattributed" rule.
  const killerCivId = working.lastHuntKillerCivId ?? working.targetCivId;
  const killerCiv = nextState.civilizations[killerCivId];
  if (killerCiv) {
    nextState = withMajorCiv(nextState, killerCivId, current => ({ ...current, feastUntilTurn: nextState.turn + 5 }));
  }
  // Hunt-their-foe (#526 MR6): killerCivId is only ever recorded as a real major-civ id
  // (hunt-crisis-linkage.ts's isMajorCivOwner check), so "differs from the target" alone
  // identifies a genuine third-civ kill -- no separate humanity/major-civ check needed.
  // Dark until aiCrisisInteractions leaves 'off' (MR6's own rollout flag).
  if (
    killerCivId !== working.targetCivId
    && resolveWorldPressureFlags(nextState.settings).aiCrisisInteractions !== 'off'
  ) {
    nextState = applyInteractionReputation(
      nextState, killerCivId, working.targetCivId, getCrisisInteractionDefinition('hunt_their_foe')!,
    );
    events.push({
      type: 'crisis:foe-hunted-by-ally',
      data: { crisisId: working.id, killerCivId, targetCivId: working.targetCivId, foeName: working.foeName },
    });
  }
  if (flavor.hunt.spawnKind === 'beast' && nextState.beasts) {
    // The ephemeral hunt lair (registered only so recordBeastSlain's hoard-gold path
    // fires normally) has no map-generation meaning once the hunt is over — unlike an
    // organic lair, its position is an arbitrary frontier spawn point, not a discovered
    // landmark. Leaving it in state.beasts.lairs forever would both bloat the save and
    // permanently clutter the map with a 🏆 marker (render-loop.ts draws one for every
    // 'slain'/'claimed' lair) at that arbitrary spot — and since hunts can recur every
    // 5-12 turns per human for the rest of the game, that accumulation is unbounded.
    const { [`hunt-lair-${working.id}`]: _removedLair, ...lairs } = nextState.beasts.lairs;
    nextState = { ...nextState, beasts: { ...nextState.beasts, lairs } };
  }
  events.push({
    type: 'crisis:resolved',
    data: {
      crisisId: working.id, flavorId: working.flavorId, civId: working.targetCivId, outcome: 'hunted',
      foeName: working.foeName, killerCivId,
    },
  });
  return { crisis: null, state: nextState, events };
}

// Archetype-specific tick dispatch. MR3 (hunt) and beyond add a case here —
// keep this the single dispatch point rather than branching inline elsewhere.
// This is the exact seam #990 generalizes: crisis-lifecycle.ts's processCrisisTurn
// calls this function generically ("tick whichever archetype this instance is"); a
// generalized chain engine would call an equivalent per-chain-kind stage handler here
// instead of switching on `archetype`.
export function tickCrisisByArchetype(
  state: GameState,
  crisis: ActiveCrisis,
): CrisisTickResult {
  switch (crisis.archetype) {
    case 'outbreak':
      return tickOutbreakCrisis(state, crisis);
    case 'catastrophe':
      return tickCatastropheCrisis(state, crisis);
    case 'hunt':
      return tickHuntCrisis(state, crisis);
    case 'famine':
      return tickFamineCrisis(state, crisis);
    default:
      // Not yet implemented (MR4's uprising lives in faction-system.ts, not here) —
      // leave untouched rather than silently dropping or mutating a crisis type this
      // resolver doesn't know.
      return { crisis, state, events: [] };
  }
}
