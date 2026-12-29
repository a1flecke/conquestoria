import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

export function makeVassalageFixture(vassalHuman = true, overlordHuman = true): WorkingState {
  const state = createHotSeatGame({
    playerCount: 3, mapSize: 'small',
    players: [
      { slotId: 'vassal', name: 'Egypt', civType: 'egypt', isHuman: vassalHuman },
      { slotId: 'overlord', name: 'Rome', civType: 'rome', isHuman: overlordHuman },
      { slotId: 'third', name: 'Greece', civType: 'greece', isHuman: true },
    ],
  }, 'issue-910-lifecycle');
  state.turn = 20;
  state.currentPlayer = 'vassal';
  state.pendingDiplomacyRequests = [];
  state.barbarianCamps = {};
  // The fixture has no city-states: their cities and units go with their records, so the state stays consistent
  // (the #1995 development oracle fails a completed round that leaves either behind).
  for (const minorCiv of Object.values(state.minorCivs)) {
    delete state.cities[minorCiv.cityId];
    for (const unitId of minorCiv.units) delete state.units[unitId];
  }
  state.minorCivs = {};
  for (const id of Object.keys(state.civilizations)) {
    const civ = owned(state.civilizations, id);
    const settler = state.units[fixtureValue(civ.units[0])];
    // Every starting unit but the settler (used below for the city's position) is replaced by the warriors below.
    for (const unitId of civ.units.slice(1)) delete state.units[unitId];
    const city = foundCity(id, fixtureValue(settler).position, state.map, state.idCounters);
    city.buildings = ['marketplace'];
    state.cities[city.id] = city;
    civ.cities = [city.id];
    civ.knownCivilizations = ['vassal', 'overlord', 'third'].filter(other => other !== id);
    owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= 2).map(tech => tech.id);
    ownedDiplomacy(civ).vassalage.peakCities = id === 'vassal' ? 3 : 1;
    ownedDiplomacy(civ).vassalage.peakMilitary = id === 'vassal' ? 6 : 4;
    civ.units = [];
    for (let i = 0; i < (id === 'vassal' ? 1 : 4); i++) {
      const unit = createUnit('warrior', id, { q: fixtureValue(settler).position.q + i, r: fixtureValue(settler).position.r }, state.idCounters);
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
    }
    delete state.units[fixtureValue(settler).id];
    for (const other of civ.knownCivilizations) ownedDiplomacy(civ).relationships[other] = 30;
  }
  state.defensiveLeagues = [{ id: 'league', members: ['vassal', 'third'], formedTurn: 1 }];
  return state;
}
