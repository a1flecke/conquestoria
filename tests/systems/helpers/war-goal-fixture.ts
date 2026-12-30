import { published } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy.commands';
import type { EventBus } from '@/kernel/event-bus';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

/**
 * Two major civs ('attacker', 'defender') at war, each with a home city, plus
 * a second city for 'defender' ('defender-second') so overreach (taking more
 * than the declared target) is reachable. A third, uninvolved civ
 * ('bystander') exercises third-party/viewer-safety cases.
 */
export function makeWarGoalFixture(bus: EventBus, options?: { attackerHuman?: boolean; defenderHuman?: boolean }): WorkingState {
  let state = createHotSeatGame({
    playerCount: 3, mapSize: 'small',
    players: [
      { slotId: 'attacker', name: 'Rome', civType: 'rome', isHuman: options?.attackerHuman ?? true },
      { slotId: 'defender', name: 'Egypt', civType: 'egypt', isHuman: options?.defenderHuman ?? true },
      { slotId: 'bystander', name: 'Greece', civType: 'greece', isHuman: true },
    ],
  }, 'issue-988-war-goals');
  state.turn = 20;
  state.currentPlayer = 'attacker';
  state.pendingDiplomacyRequests = [];
  state.barbarianCamps = {};
  state.minorCivs = {};

  for (const id of Object.keys(state.civilizations)) {
    const civ = owned(state.civilizations, id);
    const settler = state.units[fixtureValue(civ.units[0])];
    const city = foundCity(id, fixtureValue(settler).position, state.map, state.idCounters);
    city.buildings = [];
    state.cities[city.id] = city;
    civ.cities = [city.id];
    civ.knownCivilizations = ['attacker', 'defender', 'bystander'].filter(other => other !== id);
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

  state = workingStateOf(published(bus, declareMajorWar(state, 'attacker', 'defender')));
  return state;
}
