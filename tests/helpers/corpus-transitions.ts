import { workingStateOf } from '@/core/working-state';
import { owned, withOwnedState } from './owned-state';
import { expect } from 'vitest';
import { resolveOpponentChallenge } from '@/domain/civs/opponent-challenge.queries';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import type { GameState } from '@/core/types';
import { baseNewAirUnit, getAirBaseKind } from '@/systems/air-operations-system';
import { resolveUnitVsUnitAttack } from '@/domain/combat/attack-targeting.queries';
import { buildCombatContextForDefender } from '@/domain/combat/combat-context.queries';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { deterministicCombatSeed, resolveCombat } from '@/domain/combat/combat.queries';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy.commands';
import { resolveCombatEra } from '@/domain/research/era-resolution.queries';
import { createVisibilityMap, updateVisibility } from '@/domain/visibility/sight.commands';
import { mapNeighbors } from '@/kernel/hex-utils';
import { getMinorCivPopulationCeiling } from '@/domain/minor-civs/minor-civ-economy.queries';
import { graduateMinorCiv } from '@/domain/minor-civs/minor-civ-graduation-conversion.commands';
import { MINOR_CIV_GRADUATION_TUNING } from '@/domain/minor-civs/minor-civ-graduation-rules.catalog';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/domain/units/occupancy.queries';
import { buildSpawnPlacementIndex, isLegalSpawnTile } from '@/domain/units/spawn-placement.queries';
import { assertGameStateInvariants } from './game-state-invariants';
import { researchEraVariant } from './corpus-orders';

// df9ffcfef: use the normal capture family on a real undefended city with a based aircraft.
export function airfieldAssault(snapshot: GameState): GameState | undefined {
  const occupancy = buildUnitOccupancy(snapshot.units);
  for (const city of Object.values(snapshot.cities)) {
    if (!isMajorCivOwner(city.owner) || !snapshot.civilizations[city.owner] || getUnitIdsAtCoord(occupancy, city.position).length) continue;
    if (getAirBaseKind(snapshot, { kind: 'city', cityId: city.id })) continue;
    const attacker = Object.values(snapshot.civilizations).find(c => c.id !== city.owner && !c.isEliminated && !c.diplomacy.vassalage.overlord);
    if (!attacker) continue;
    const position = mapNeighbors(snapshot.map, city.position).find(coord =>
      isLegalSpawnTile(snapshot, { ownerId: attacker.id, unitType: 'warrior', stacking: 'empty-only' }, coord));
    if (!position) continue;
    const state = workingStateOf(declareMajorWar(structuredClone(snapshot), attacker.id, city.owner).state);
    owned(state.cities, city.id).buildings.push('airfield');
    const plane = createUnit('biplane', city.owner, city.position, state.idCounters);
    const based = withOwnedState(baseNewAirUnit(state, city.id, plane));
    if (!based.ok) throw new Error(based.reason);
    owned(based.state.civilizations, city.owner).units.push(plane.id);
    // The returned board owns its own counters; advancing the input's would let a later unit reuse this id.
    const unit = createUnit('warrior', attacker.id, position, based.state.idCounters);
    based.state.units[unit.id] = unit;
    const owner = owned(based.state.civilizations, attacker.id);
    owner.units.push(unit.id);
    // Add the warrior's sight without downgrading the rest of the seat's current vision.
    const sight = updateVisibility(createVisibilityMap(), [unit], based.state.map);
    Object.assign(owner.visibility.tiles, sight.visibility.tiles);
    return based.state;
  }
}

// 8097c8f0a: mature an existing city-state. Leave war, league and threat
// eligibility to the conversion so the resulting save includes its real relationships.
export function graduatedCampaign(snapshot: GameState): GameState | undefined {
  const tuning = MINOR_CIV_GRADUATION_TUNING[resolveOpponentChallenge(snapshot)];
  // #2305: a short campaign has not reached the world age or city-state age graduation needs; both are set here.
  const mature = researchEraVariant(snapshot, tuning.minWorldAge);
  for (const [id, minor] of Object.entries(mature.minorCivs)) {
    if (minor.isDestroyed || !mature.cities[minor.cityId]) continue;
    const state = workingStateOf(structuredClone(mature));
    // And old enough: the clock moves on so the city-state can have been founded `minAgeTurns` ago.
    state.turn = Math.max(state.turn, tuning.minAgeTurns + 1);
    const city = owned(state.cities, minor.cityId);
    owned(state.minorCivs, id).foundedTurn = state.turn - tuning.minAgeTurns;
    city.population = Math.max(city.population, getMinorCivPopulationCeiling(state, id));
    for (const building of ['barracks', 'marketplace', 'library', 'granary', 'walls', 'temple']) {
      if (city.buildings.length >= tuning.minBuildings) break;
      if (!city.buildings.includes(building)) city.buildings.push(building);
    }
    const result = graduateMinorCiv(state, id);
    if (result.ok) return result.state;
  }
}

// 910d95e6a: resolving the attack alone never touches owner rosters. Run
// through the combat outcome with an actual non-major attacker and a lethal hit.
export function checkCivilianRaid(snapshot: GameState, context: string): void {
  const state = workingStateOf(snapshot);
  const ownerId = state.currentPlayer;
  const raiders = buildSpawnPlacementIndex(state, 'barbarian');
  const workers = buildSpawnPlacementIndex(state, ownerId);
  for (const { coord } of Object.values(state.map.tiles)) {
    if (!isLegalSpawnTile(state, { ownerId, unitType: 'worker', stacking: 'empty-only' }, coord, workers)) continue;
    const origin = mapNeighbors(state.map, coord).find(p =>
      isLegalSpawnTile(state, { ownerId: 'barbarian', unitType: 'warrior', stacking: 'empty-only' }, p, raiders));
    if (!origin) continue;
    const attacker = createUnit('warrior', 'barbarian', origin, state.idCounters);
    const defender = { ...createUnit('worker', ownerId, coord, state.idCounters), health: 1 };
    state.units[attacker.id] = attacker;
    state.units[defender.id] = defender;
    owned(state.civilizations, ownerId).units.push(defender.id);
    assertGameStateInvariants(state, context + ' before raid');
    deepFreeze(state);
    expect(resolveUnitVsUnitAttack(state, attacker, defender, { requireVisibility: false }).ok).toBe(true);
    const seed = deterministicCombatSeed(state.gameId, state.turn, attacker.id, defender.id);
    const combat = resolveCombat(attacker, defender, state.map, seed,
      buildCombatContextForDefender(state, attacker, defender), resolveCombatEra(state, attacker, defender), state);
    const outcome = applyCombatOutcomeToState(state, combat, seed);
    expect(Object.keys(outcome.state.civilizations).sort(), context).toEqual(Object.keys(state.civilizations).sort());
    expect(outcome.state.units[defender.id], context).toBeUndefined();
    assertGameStateInvariants(outcome.state, context + ' after raid');
    return;
  }
  throw new Error(context + ': no legal civilian raid');
}
