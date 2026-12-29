import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

/**
 * Four major civs, no war declared yet: 'attacker', 'defender', 'bystander'
 * (viewer-safety third party), and 'vassal' (pre-committed as 'attacker's
 * vassal, for drag-in tests). Each has one home city.
 */
export function makeWarHistoryFixture(): WorkingState {
  const state = createHotSeatGame({
    playerCount: 4, mapSize: 'small',
    players: [
      { slotId: 'attacker', name: 'Rome', civType: 'rome', isHuman: true },
      { slotId: 'defender', name: 'Egypt', civType: 'egypt', isHuman: true },
      { slotId: 'bystander', name: 'Greece', civType: 'greece', isHuman: true },
      { slotId: 'vassal', name: 'Carthage', civType: 'carthage', isHuman: true },
    ],
  }, 'issue-991-war-history');
  state.turn = 20;
  state.currentPlayer = 'attacker';
  state.pendingDiplomacyRequests = [];
  state.barbarianCamps = {};
  state.minorCivs = {};

  const allIds = ['attacker', 'defender', 'bystander', 'vassal'];
  for (const id of Object.keys(state.civilizations)) {
    const civ = owned(state.civilizations, id);
    const settler = state.units[fixtureValue(civ.units[0])];
    const city = foundCity(id, fixtureValue(settler).position, state.map, state.idCounters);
    city.buildings = [];
    state.cities[city.id] = city;
    civ.cities = [city.id];
    civ.knownCivilizations = allIds.filter(other => other !== id);
    owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= 2).map(tech => tech.id);
    civ.units = [];
    const unit = createUnit('warrior', id, { q: fixtureValue(settler).position.q, r: fixtureValue(settler).position.r + 3 }, state.idCounters);
    state.units[unit.id] = unit;
    civ.units.push(unit.id);
    delete state.units[fixtureValue(settler).id];
    for (const other of civ.knownCivilizations) ownedDiplomacy(civ).relationships[other] = 0;
  }

  // A second city for 'defender', far enough away to be a distinct capture target.
  const defenderCapitalCity = state.cities[fixtureValue(fixtureValue(state.civilizations['defender']).cities[0])];
  const secondCity = foundCity('defender', { q: fixtureValue(defenderCapitalCity).position.q + 6, r: fixtureValue(defenderCapitalCity).position.r + 6 }, state.map, state.idCounters);
  secondCity.buildings = [];
  state.cities[secondCity.id] = secondCity;
  owned(state.civilizations, 'defender').cities.push(secondCity.id);

  // 'vassal' is already attacker's committed vassal.
  ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.overlord = 'attacker';
  ownedDiplomacy(owned(state.civilizations, 'attacker')).vassalage.vassals = ['vassal'];
  ownedDiplomacy(owned(state.civilizations, 'vassal')).treaties = [{ type: 'vassalage', civA: 'vassal', civB: 'attacker', turnsRemaining: -1 }];
  ownedDiplomacy(owned(state.civilizations, 'attacker')).treaties = [{ type: 'vassalage', civA: 'vassal', civB: 'attacker', turnsRemaining: -1 }];

  return state;
}
