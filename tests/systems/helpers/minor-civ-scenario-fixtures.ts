import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState, MinorCivPolicy, MinorCivPosture } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { resolveOpponentChallenge } from '@/domain/civs/opponent-challenge.queries';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resolveNeutralPressureEra } from '@/domain/research/era-resolution.queries';
import {
  getMinorCivPopulationCeiling,
  getMinorCivUnitCap,
  MINOR_CIV_ECONOMY_TUNING,
} from '@/domain/minor-civs/minor-civ-economy.queries';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

/**
 * Deterministic scenario fixtures for the #949 (H4, #490 audit) long-run coverage gap: this repo
 * had ~40 per-function unit tests for the minor-civ economy but zero long-run/balance-scenario
 * coverage, which is exactly why the #948 (unbounded growth, magic era upgrade) and #951 (dead
 * mobilization state) bugs went unnoticed for as long as they did. Every fixture here builds a
 * real `GameState` via `createNewGame` (never a hand-rolled partial state) and is driven through
 * the full `processTurn` (turn-manager) path in the long-run test file — not the narrower
 * `processMinorCivEconomyTurn` unit-test entry point — so cross-system interaction bugs of the
 * #948/#951 class are actually reachable by this coverage.
 *
 * Every builder takes an explicit `seed` (used for `createNewGame`'s own seed and nothing else —
 * no `Math.random()` anywhere in this file) so a caller can re-run the exact same fixture twice
 * for a determinism check.
 */

// The single shared implementation of what used to be two near-identical copies
// (minor-civ-system.test.ts's setTargetCivEra, minor-civ-economy-system.test.ts's
// setPlayerCivEra) — both files now import this under their original local name via an alias, so
// existing call sites are unchanged. Reaching personal era N requires partial completion of every
// era from 2 through N, because resolveNeutralPressureEra reads the nearby major civ's own
// resolved era rather than a raw tech count.
export function advancePlayerCivToEra(state: GameState, era: number): void {
  owned(owned(state.civilizations, 'player'), 'techState').completed = Array.from({ length: Math.max(0, era - 1) }, (_, index) => index + 2)
    .flatMap(candidate => getEraAdvancementTechs(candidate)
      .slice(0, Math.ceil(getEraAdvancementTechs(candidate).length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55)))
      .map(tech => tech.id));
}

const ALL_MINOR_CIV_POSTURES: readonly MinorCivPosture[] = ['settled', 'fortifying', 'mobilizing', 'recovering'];

// The highest cap this civ could legitimately reach under ANY posture right now — not just its
// current posture's cap. A unit built while 'mobilizing' (cap up to 5) legitimately keeps existing
// after posture reverts to 'settled' (cap as low as 1): there is no forced-disband mechanic, and
// handling that cap-drop interaction properly is #954's explicit, separate, not-yet-done scope.
// Checking against the current posture's cap alone would misreport that known, tracked gap as a
// #949 "runaway" failure; checking against the max-across-postures ceiling instead still catches
// genuine unbounded growth (which would eventually exceed even the highest tier).
function maxUnitCapAcrossPostures(state: GameState, minorCivId: string): number {
  return Math.max(...ALL_MINOR_CIV_POSTURES.map(posture => getMinorCivUnitCap(state, minorCivId, posture)));
}

export interface MinorCivFixture {
  state: WorkingState;
  minorCivId: string;
}

function firstMinorCiv(state: WorkingState): MinorCivFixture {
  const [minorCivId] = Object.keys(state.minorCivs);
  if (!minorCivId) {
    throw new Error('createNewGame produced no minor civs — fixture precondition violated');
  }
  return { state, minorCivId };
}

export function fixturePeacefulIsolated(seed: string): MinorCivFixture {
  return firstMinorCiv(createNewGame(undefined, seed, 'small'));
}

export function fixtureProsperousMercantile(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  owned(fixture.state.minorCivs, fixture.minorCivId).definitionId = 'carthage'; // mercantile archetype
  return fixture;
}

export function fixtureMilitaristic(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  owned(fixture.state.minorCivs, fixture.minorCivId).definitionId = 'sparta'; // militaristic archetype
  return fixture;
}

export function fixturePoorStruggling(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const city = owned(fixture.state.cities, fixtureValue(fixture.state.minorCivs[fixture.minorCivId]).cityId);
  city.population = 1;
  city.food = 0;
  return fixture;
}

export function fixtureThreatenedNoWar(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const city = fixture.state.cities[fixtureValue(fixture.state.minorCivs[fixture.minorCivId]).cityId];
  // A barbarian counts as an immediate threat regardless of formal war state
  // (hasImmediateCityThreat), which is exactly "hostile nearby, no war declared".
  // On a neighbouring tile a warrior can actually stand on (never water).
  const post = hexNeighbors(fixtureValue(city).position).find(coord => {
    const tile = fixture.state.map.tiles[hexKey(coord)];
    return tile !== undefined && tile.terrain !== 'ocean' && tile.terrain !== 'coast'
      && !Object.values(fixture.state.units).some(unit => hexKey(unit.position) === hexKey(coord));
  });
  if (!post) throw new Error('fixtureThreatenedNoWar: the city has no land neighbour for the raider');
  const raider = createUnit('warrior', 'barbarian', post, fixture.state.idCounters);
  raider.id = 'scenario-threat-raider';
  fixture.state.units[raider.id] = raider;
  return fixture;
}

export function fixtureAtWarWithMajor(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const minorCiv = fixture.state.minorCivs[fixture.minorCivId];
  ownedDiplomacy(fixtureValue(minorCiv)).atWarWith = ['player'];
  ownedDiplomacy(owned(fixture.state.civilizations, 'player')).atWarWith = [fixture.minorCivId];
  advancePlayerCivToEra(fixture.state, 4);
  fixture.state.era = 4;
  return fixture;
}

export function fixtureCoalitionMember(seed: string): MinorCivFixture {
  const state = createNewGame({
    civType: 'rome', mapSize: 'medium', opponentCount: 1, gameTitle: 'Coalition Fixture', seed,
  });
  const [aId, bId] = Object.keys(state.minorCivs);
  if (!aId || !bId) {
    throw new Error('coalition fixture requires at least two minor civs on a medium map');
  }
  for (const id of [aId, bId]) {
    owned(state.cities, fixtureValue(state.minorCivs[id]).cityId).population = 4;
    owned(state.minorCivs, id).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player', pressure: 75, status: 'coalition-talks', lastUpdatedTurn: state.turn, causes: [],
      },
    };
  }
  advancePlayerCivToEra(state, 2);
  state.era = 2;
  return { state, minorCivId: aId };
}

export function fixtureAlliedWithMajor(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const minorCiv = owned(fixture.state.minorCivs, fixture.minorCivId);
  minorCiv.definitionId = 'carthage';
  ownedDiplomacy(minorCiv).relationships.player = 65;
  minorCiv.chainStatusByCiv.player = {
    chainId: 'trade-partnership', status: 'allied', statusTurn: fixture.state.turn, earnedTurn: fixture.state.turn,
  };
  return fixture;
}

export function fixtureRecentlyAttacked(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const minorCiv = owned(fixture.state.minorCivs, fixture.minorCivId);
  advancePlayerCivToEra(fixture.state, 3);
  fixture.state.era = 3;
  fixtureValue(minorCiv).regionalGrievanceByCiv = {
    player: {
      targetCivId: 'player',
      pressure: 60,
      status: 'mobilizing',
      lastUpdatedTurn: fixture.state.turn,
      lastConquestTurn: fixture.state.turn,
      decayBlockedUntilTurn: fixture.state.turn + 4,
      // No `causes` entry: normalizeGrievance requires a minor-civ-conquest cause's minorCivId to
      // resolve to a real minor civ in state.minorCivs, and fabricating a second one here just to
      // populate this array would be more fragile than useful — decayBlockedUntilTurn and
      // lastConquestTurn alone already express "recently attacked" for this fixture's purpose.
      causes: [],
    },
  };
  return fixture;
}

export function fixtureEarlyGameNearYoungPlayer(seed: string): MinorCivFixture {
  // Deliberately identical to peacefulIsolated: era 1, no tech advancement, no grievance. Kept as
  // its own named fixture because the assertions the long-run test applies to it are about
  // early-game safety specifically (no levy, no free army) rather than general boundedness.
  return firstMinorCiv(createNewGame(undefined, seed, 'small'));
}

export function fixtureLateEra(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  advancePlayerCivToEra(fixture.state, 9);
  fixture.state.era = 9;
  return fixture;
}

export function fixtureCoastal(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const city = fixture.state.cities[fixtureValue(fixture.state.minorCivs[fixture.minorCivId]).cityId];
  const neighbor = hexNeighbors(fixtureValue(city).position).find(coord => fixture.state.map.tiles[hexKey(coord)]);
  if (!neighbor) {
    throw new Error('coastal fixture requires at least one in-bounds neighbor tile');
  }
  const key = hexKey(neighbor);
  owned(fixture.state, 'map').tiles[key] = { ...draftOf(fixtureValue(fixture.state.map.tiles[key])), terrain: 'coast' };
  return fixture;
}

export function fixtureBlockedSpawn(seed: string): MinorCivFixture {
  const fixture = firstMinorCiv(createNewGame(undefined, seed, 'small'));
  const city = fixture.state.cities[fixtureValue(fixture.state.minorCivs[fixture.minorCivId]).cityId];
  // city.position itself is already occupied by the minor civ's own garrison unit
  // (minor-civ-system.ts spawns it there) — placing a second unit on the same tile would violate
  // this codebase's "never stack units on a tile" invariant (.claude/rules/game-systems.md,
  // "Spawn Occupancy") and produce a game state that can never occur in real play. Blocking every
  // neighbor is sufficient to make the city itself unspawnable-around.
  // Water neighbours already refuse a (land-only) city-state spawn, and a warrior cannot stand on them.
  for (const [index, coord] of hexNeighbors(fixtureValue(city).position).entries()) {
    const tile = fixture.state.map.tiles[hexKey(coord)];
    if (!tile || tile.terrain === 'ocean' || tile.terrain === 'coast') continue;
    const blocker = createUnit('warrior', 'barbarian', coord, fixture.state.idCounters);
    blocker.id = `scenario-spawn-blocker-${index}`;
    fixture.state.units[blocker.id] = blocker;
  }
  return fixture;
}

export interface MinorCivEnvelopeSample {
  turn: number;
  destroyed: boolean;
  population: number;
  liveUnitCount: number;
  buildingCount: number;
  productionProgress: number;
  posture: MinorCivPosture;
  policy: MinorCivPolicy;
  pressureEra: number;
  pendingSpawnAttempts: number;
  levyCooldownUntilTurn: number | undefined;
  recovering: boolean;
  // Computed against THIS turn's own state (not retroactively from the run's final state) so a
  // ceiling/cap that legitimately shifts mid-run (a nearby major civ's era advancing) is checked
  // against what was actually in effect at that turn, not a later, looser value.
  populationCeiling: number;
  // Max cap across every posture (see maxUnitCapAcrossPostures) — deliberately not this sample's
  // own posture's cap, since a unit built during an earlier higher-cap posture legitimately
  // outlives that posture (no forced-disband mechanic; that interaction is #954's separate scope).
  unitCap: number;
}

export interface MinorCivScenarioTrace {
  minorCivId: string;
  samples: MinorCivEnvelopeSample[];
  finalState: GameState;
  levyCount: number;
  postureChangeCount: number;
}

function sampleEnvelope(state: GameState, minorCivId: string): MinorCivEnvelopeSample {
  const minorCiv = state.minorCivs[minorCivId];
  const city = state.cities[fixtureValue(minorCiv).cityId];
  const economy = fixtureValue(minorCiv).economy;
  const posture = economy?.posture ?? 'settled';
  return {
    turn: state.turn,
    destroyed: fixtureValue(minorCiv).isDestroyed,
    population: city?.population ?? 0,
    liveUnitCount: fixtureValue(minorCiv).units.filter(unitId => Boolean(state.units[unitId])).length,
    buildingCount: city?.buildings.length ?? 0,
    productionProgress: city?.productionProgress ?? 0,
    posture,
    policy: economy?.policy ?? 'balanced',
    pressureEra: city ? (resolveNeutralPressureEra(state, city.position) ?? 1) : 1,
    pendingSpawnAttempts: economy?.pendingUnitSpawn?.attempts ?? 0,
    levyCooldownUntilTurn: economy?.levyCooldownUntilTurn,
    recovering: (economy?.localRecoveryUntilTurn ?? 0) > state.turn,
    populationCeiling: getMinorCivPopulationCeiling(state, minorCivId),
    unitCap: maxUnitCapAcrossPostures(state, minorCivId),
  };
}

/**
 * Drives `state` through `turns` full turns via the real `processTurn` (turn-manager) path —
 * deliberately not the narrower `processMinorCivEconomyTurn` unit-test entry point — recording an
 * envelope sample after every turn. `onSample` lets a caller inject a mid-run event (e.g. a
 * conquest) keyed off turn number without forking this function.
 */
export function runMinorCivLongRun(
  state: GameState,
  minorCivId: string,
  turns: number,
  bus: EventBus,
  onSample?: (state: GameState, turn: number) => GameState,
  step: (state: GameState, bus: EventBus) => GameState = processTurn,
): MinorCivScenarioTrace {
  let nextState = state;
  const samples: MinorCivEnvelopeSample[] = [];
  let levyCount = 0;
  let postureChangeCount = 0;
  let lastLevyCooldown: number | undefined;
  let lastPosture: MinorCivPosture | undefined;

  for (let turn = 0; turn < turns; turn++) {
    nextState = step(nextState, bus);
    if (onSample) {
      nextState = onSample(nextState, nextState.turn);
    }
    const sample = sampleEnvelope(nextState, minorCivId);
    if (sample.levyCooldownUntilTurn !== undefined && sample.levyCooldownUntilTurn !== lastLevyCooldown) {
      levyCount++;
    }
    lastLevyCooldown = sample.levyCooldownUntilTurn;
    if (lastPosture !== undefined && sample.posture !== lastPosture) {
      postureChangeCount++;
    }
    lastPosture = sample.posture;
    samples.push(sample);
  }

  return { minorCivId, samples, finalState: nextState, levyCount, postureChangeCount };
}

/** Universal invariants every fixture's trace must satisfy, regardless of scenario. */
export function assertNoRunaway(trace: MinorCivScenarioTrace): void {
  const tuning = MINOR_CIV_ECONOMY_TUNING[resolveOpponentChallenge(trace.finalState)];
  for (const sample of trace.samples) {
    if (sample.destroyed) continue;
    // Each sample's own populationCeiling/unitCap were computed against that turn's state, not
    // retroactively from the run's final state — correct even if a ceiling/cap-affecting input
    // (e.g. a nearby major civ's era) legitimately shifts partway through a run.
    if (sample.population > sample.populationCeiling) {
      throw new Error(`turn ${sample.turn}: population ${sample.population} exceeded ceiling ${sample.populationCeiling}`);
    }
    if (sample.population < 0) {
      throw new Error(`turn ${sample.turn}: population went negative (${sample.population})`);
    }
    if (sample.liveUnitCount > sample.unitCap) {
      throw new Error(`turn ${sample.turn}: unit count ${sample.liveUnitCount} exceeded the max-across-postures cap ${sample.unitCap}`);
    }
    if (sample.pendingSpawnAttempts > tuning.pendingSpawnMaxAttempts) {
      throw new Error(`turn ${sample.turn}: pending spawn attempts ${sample.pendingSpawnAttempts} exceeded max ${tuning.pendingSpawnMaxAttempts}`);
    }
  }

  // Posture thrashing (#949's "posture transitions per N turns (no thrashing)" envelope): a
  // change every turn or two indicates a borderline-threshold flap, not a legitimate scenario arc
  // (settled -> mobilizing once, mobilizing -> recovering once, etc). A generous bound — no more
  // than one change per 4 turns on average — comfortably covers every fixture's real transitions
  // while still catching genuine oscillation.
  const maxLegitimatePostureChanges = Math.ceil(trace.samples.length / 4);
  if (trace.postureChangeCount > maxLegitimatePostureChanges) {
    throw new Error(
      `posture changed ${trace.postureChangeCount} times over ${trace.samples.length} turns `
      + `(max expected ${maxLegitimatePostureChanges}) — looks like thrashing, not a real scenario arc`,
    );
  }
}

/** Length of the longest run of consecutive samples satisfying `predicate`. */
export function longestConsecutiveRun<T>(items: T[], predicate: (item: T) => boolean): number {
  let longest = 0;
  let current = 0;
  for (const item of items) {
    current = predicate(item) ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

/** Largest recoveryTurns value across every difficulty tuning — a difficulty-generic upper bound. */
export const MAX_RECOVERY_TURNS = Math.max(...Object.values(MINOR_CIV_ECONOMY_TUNING).map(tuning => tuning.recoveryTurns));
