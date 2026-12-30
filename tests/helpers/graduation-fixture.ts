import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from './fixture-value';
import { getMinorCivPopulationCeiling } from '@/domain/minor-civs/minor-civ-economy.queries';
import { planMinorCivGraduations } from '@/domain/minor-civs/minor-civ-graduation.queries';
import { MINOR_CIV_GRADUATION_TUNING } from '@/domain/minor-civs/minor-civ-graduation-rules.catalog';
import { advancePlayerCivToEra, fixturePeacefulIsolated } from '../systems/helpers/minor-civ-scenario-fixtures';
import { owned, ownedDiplomacy } from './owned-state';

/**
 * City-state graduation (#497) test fixture: a ripe, peaceful city-state on a cadence turn, and a search for a campaign
 * id whose seeded draw picks it. Shared by the round-phase test and the save/reload test so both exercise the same state.
 */

const TUNING = MINOR_CIV_GRADUATION_TUNING.standard;
const BUILDING_IDS = ['barracks', 'marketplace', 'library', 'granary', 'walls', 'temple', 'workshop', 'harbor'];
export const GRADUATION_TURN = 400;

export function ripeGraduationState(gameId: string): { state: WorkingState; minorCivId: string } {
  const { state, minorCivId } = fixturePeacefulIsolated('graduation-phase');
  state.gameId = gameId;
  state.opponentChallenge = 'standard';
  state.turn = GRADUATION_TURN;
  advancePlayerCivToEra(state, TUNING.minWorldAge);
  for (const civ of Object.values(state.civilizations)) owned(civ, 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed];
  const minorCiv = owned(state.minorCivs, minorCivId);
  minorCiv.foundedTurn = state.turn - TUNING.minAgeTurns;
  ownedDiplomacy(minorCiv).atWarWith = [];
  const city = owned(state.cities, minorCiv.cityId);
  city.population = getMinorCivPopulationCeiling(state, minorCivId) - TUNING.populationHeadroom;
  city.buildings = BUILDING_IDS.slice(0, TUNING.minBuildings);
  return { state, minorCivId };
}

/** A ripe state whose planner picks the city-state, found by trying campaign ids in order. */
export function ripeAndSelectedGraduationState(enabled: boolean): { state: WorkingState; minorCivId: string } {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const candidate = ripeGraduationState(`graduation-phase-${attempt}`);
    owned(candidate.state, 'settings').cityStateGraduation = enabled ? 'on' : 'off';
    const plan = planMinorCivGraduations(candidate.state);
    if (plan.status === 'evaluated' && plan.selectedMinorCivId === candidate.minorCivId) return candidate;
  }
  throw new Error('no campaign id produced a successful graduation draw');
}
