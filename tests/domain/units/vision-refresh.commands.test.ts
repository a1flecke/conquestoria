import { describe, expect, it } from 'vitest';
import { type WorkingState, workingStateOf } from '@/core/working-state';
import { assignNetworkPlan } from '@/domain/networks/network-plan.commands';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnitVisionBonus } from '@/domain/units/unit-vision.queries';
import { updateAndRefreshVisibility } from '@/domain/units/vision-refresh.commands';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import type { HexCoord } from '@/kernel/hex';
import { fixtureValue } from '../../helpers/fixture-value';
import { owned, ownedAutonomy } from '../../helpers/owned-state';

const CENTER: HexCoord = { q: 12, r: 12 };

/** One warrior on open grassland and a city far enough away that its own sight never overlaps the warrior's. */
function warriorOnGrassland(): { state: WorkingState; unitId: string } {
  const state = createNewGame('rome', 'network-vision', 'small');
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    Object.assign(tile, { terrain: 'grassland', wonder: null });
  }
  const [unitId, otherId] = [...owned(state.civilizations, 'player').units].sort((a, b) =>
    Number(fixtureValue(state.units[b]).type === 'warrior') - Number(fixtureValue(state.units[a]).type === 'warrior'));
  delete state.units[fixtureValue(otherId)];
  owned(state.civilizations, 'player').units = [fixtureValue(unitId)];
  Object.assign(owned(state.units, fixtureValue(unitId)), { position: { ...CENTER } });
  const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
  state.cities[city.id] = { ...city, buildings: ['space_center'] };
  owned(state.civilizations, 'player').cities.push(city.id);
  owned(state.civilizations, 'player').techState.completed = ['quantum-computing'];
  return { state, unitId: fixtureValue(unitId) };
}

/** Assigns a real Survey Grid plan, so a move does not cancel it as invalid, and puts it into effect. */
function linkSurveyGrid(state: WorkingState, unitId: string): WorkingState {
  const cityId = fixtureValue(owned(state.civilizations, 'player').cities[0]);
  const assigned = assignNetworkPlan(state, {
    ownerCivId: 'player', source: { kind: 'city', cityId }, definitionId: 'survey-grid',
    target: { kind: 'city', cityId }, linkedUnitIds: [unitId],
  });
  expect(assigned.validation).toEqual({ ok: true });
  const linked = workingStateOf(assigned.state);
  for (const plan of Object.values(ownedAutonomy(linked, 'player').plans)) plan.status = 'active';
  return linked;
}

function sightRadius(state: ReturnType<typeof updateAndRefreshVisibility>, from: HexCoord): number {
  const tiles = fixtureValue(state.civilizations.player).visibility.tiles;
  return Math.max(...Object.values(state.map.tiles)
    .filter(tile => tiles[hexKey(tile.coord)] === 'visible' && mapDistance(state.map, tile.coord, { q: 2, r: 2 }) > 4)
    .map(tile => mapDistance(state.map, tile.coord, from)));
}

describe('a civ keeps the sight its network gives its units', () => {
  it('sees one tile farther with a Survey Grid plan when its vision is refreshed', () => {
    const { state, unitId } = warriorOnGrassland();
    const without = sightRadius(updateAndRefreshVisibility(state, 'player'), CENTER);
    const linked = linkSurveyGrid(state, unitId);
    expect(sightRadius(updateAndRefreshVisibility(linked, 'player'), CENTER)).toBe(without + 1);
  });

  it('sees one tile farther with a Survey Grid plan after the unit moves', () => {
    const destination = fixtureValue(mapNeighbors(warriorOnGrassland().state.map, CENTER)[0]);
    const radiusAfterMove = (linked: boolean) => {
      const { state, unitId } = warriorOnGrassland();
      const moved = executeUnitMove(linked ? linkSurveyGrid(state, unitId) : state, unitId, destination, { actor: 'player', civId: 'player' });
      if (!moved.ok) throw new Error(`the move was refused: ${JSON.stringify(moved)}`);
      expect(moved.state.units[unitId]?.position).toEqual(destination);
      return sightRadius(moved.state, destination);
    };
    expect(radiusAfterMove(true)).toBe(radiusAfterMove(false) + 1);
  });

  it('adds the Lunar Gateway bonus for combat drones, and nothing for a unit without a source', () => {
    const { state, unitId } = warriorOnGrassland();
    const unit = fixtureValue(state.units[unitId]);
    expect(createUnitVisionBonus(state, 'player')(unit)).toBe(0);
    Object.assign(owned(state.units, unitId), { type: 'combat_drone' });
    state.completedLegendaryWonders = { 'lunar-gateway': { ownerId: 'player', cityId: 'city', turnCompleted: state.turn } };
    expect(createUnitVisionBonus(state, 'player')(fixtureValue(state.units[unitId]))).toBe(1);
  });
});
