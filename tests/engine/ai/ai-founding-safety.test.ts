import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameState, HexCoord, UnitType } from '@/core/types';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { isFoundingSiteExposed } from '@/engine/ai/ai-founding-safety';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy-war.commands';
import { canFoundCityAt } from '@/domain/cities/founding-site.queries';
import { hexKey } from '@/kernel/hex-utils';
import { getTrustedLastSeenSnapshots } from '@/domain/visibility/viewer-military-intel.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';

/**
 * #2133: lh-late-era-medium, round 10. ai-3, at war with ai-1, founded a city on its settler's site with an ai-1 tank
 * in sight four tiles away (three moves plus a one-tile shot) and no defender anywhere near. The tank struck it that
 * round and razed it two rounds later; ai-3 stayed at one city for 45 rounds.
 */

function settlerSite(state: GameState): { settlerId: string; site: HexCoord } {
  const settler = Object.values(state.units).find(unit => unit.owner === 'ai-1' && unit.type === 'settler');
  if (!settler) throw new Error('missing ai-1 settler');
  return { settlerId: settler.id, site: { ...settler.position } };
}

/** ai-1 keeps only its settler; `owner` gets one unit of `type`, `rows` tiles south of the site, in ai-1's sight. */
function withStriker(seed: string, owner: string, type: UnitType, rows: number, visible = true) {
  const state = createNewGame(undefined, seed);
  const { settlerId, site } = settlerSite(state);
  for (const unit of Object.values(state.units)) {
    if (unit.owner === 'ai-1' && unit.id !== settlerId) delete state.units[unit.id];
  }
  owned(state.civilizations, 'ai-1').units = [settlerId];
  const position = { q: site.q, r: site.r + rows };
  const striker = createUnit(type, owner, position, state.idCounters);
  state.units[striker.id] = striker;
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(striker.id);
  owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(position)] = visible ? 'visible' : 'fog';
  return { state, settlerId, site, strikerId: striker.id };
}

describe('isFoundingSiteExposed (#2133)', () => {
  it('names a site an enemy tank in sight can reach and strike this turn', () => {
    const { state, site } = withStriker('founding-exposed', 'player', 'tank', 4);
    const atWar = declareMajorWar(state, 'ai-1', 'player').state;
    expect(isFoundingSiteExposed(atWar, 'ai-1', site)).toBe(true);
  });

  it('does not name a site one tile beyond the tank’s moves and shot', () => {
    const { state, site } = withStriker('founding-beyond', 'player', 'tank', 5);
    expect(isFoundingSiteExposed(declareMajorWar(state, 'ai-1', 'player').state, 'ai-1', site)).toBe(false);
  });

  it('does not name a site near a civ it is at peace with', () => {
    const { state, site } = withStriker('founding-peace', 'player', 'tank', 4);
    expect(isFoundingSiteExposed(state, 'ai-1', site)).toBe(false);
  });

  it('does not name a site near an enemy it cannot see', () => {
    const { state, site } = withStriker('founding-fog', 'player', 'tank', 4, false);
    expect(isFoundingSiteExposed(declareMajorWar(state, 'ai-1', 'player').state, 'ai-1', site)).toBe(false);
  });

  it('does not name a site its own soldier stands on', () => {
    const { state, site } = withStriker('founding-guarded', 'player', 'tank', 4);
    const guard = createUnit('warrior', 'ai-1', site, state.idCounters);
    state.units[guard.id] = guard;
    owned(state.civilizations, 'ai-1').units.push(guard.id);
    expect(isFoundingSiteExposed(declareMajorWar(state, 'ai-1', 'player').state, 'ai-1', site)).toBe(false);
    state.units[guard.id] = { ...guard, health: 0 };
    expect(isFoundingSiteExposed(declareMajorWar(state, 'ai-1', 'player').state, 'ai-1', site)).toBe(true);
  });

  // #2298: lh-standard-small ai-2, rounds 263-271. An enemy archer stood still within reach of the site, in sight from the
  // site and in fog one tile back. The settler arrived, saw it and turned away, forgot it and came back, four times.
  function strikerLostFromSight(rows: number) {
    const { state, site, strikerId } = withStriker('founding-remembered', 'player', 'tank', rows);
    const seen = refreshLastSeenPresentationsForCiv(declareMajorWar(state, 'ai-1', 'player').state, 'ai-1');
    const next = { ...structuredClone(seen), turn: seen.turn + 1 };
    const strikerKey = hexKey(fixtureValue(next.units[strikerId]).position);
    owned(owned(next.civilizations, 'ai-1'), 'visibility').tiles[strikerKey] = 'fog';
    return { seen, next, site, strikerKey };
  }

  it('is given a sighting of the enemy that has just passed from sight', () => {
    const { seen, next, site, strikerKey } = strikerLostFromSight(4);
    expect(isFoundingSiteExposed(seen, 'ai-1', site)).toBe(true);
    expect(getTrustedLastSeenSnapshots(next, 'ai-1').find(entry => entry.key === strikerKey)?.snapshot.units)
      .toEqual([expect.objectContaining({ type: 'tank', owner: 'player' })]);
  });

  it('still names the site the round after that enemy passes from sight', () => {
    const { next, site } = strikerLostFromSight(4);
    expect(isFoundingSiteExposed(next, 'ai-1', site)).toBe(true);
  });

  it('leaves barbarians to the camp rule: a roaming barbarian does not hold back a settler', () => {
    const { state, site } = withStriker('founding-barbarian', 'barbarian', 'warrior', 2);
    expect(isFoundingSiteExposed(state, 'ai-1', site)).toBe(false);
  });
});

/** The settler is an expansion settler: ai-1 already has a capital six tiles north. (A civ with no city founds where it
 *  stands through resettlement, at war or not: a civ left with no city is worse off than one with an exposed city.) */
function withCapital(seed: string) {
  const setup = withStriker(seed, 'player', 'tank', 3);
  const capital = foundCity('ai-1', { q: setup.site.q, r: setup.site.r - 6 }, setup.state.map, setup.state.idCounters);
  setup.state.cities[capital.id] = capital;
  owned(setup.state.civilizations, 'ai-1').cities = [capital.id];
  return setup;
}

describe('an AI settler at war (#2133)', () => {
  it('does not found a city where a visible enemy tank can strike it this turn', () => {
    const { state, settlerId, site } = withCapital('founding-turn-war');
    expect(canFoundCityAt(state, site)).toBe(true);
    const result = processNonHumanMajorRound(declareMajorWar(state, 'ai-1', 'player').state, new EventBus()).state;
    expect(Object.values(result.cities).filter(city => city.owner === 'ai-1').map(city => city.position)).not.toContainEqual(site);
    expect(result.units[settlerId]).toBeDefined();
  });

  it('founds on the same site at peace', () => {
    const { state, site } = withCapital('founding-turn-war');
    const result = processNonHumanMajorRound(state, new EventBus()).state;
    expect(Object.values(result.cities).filter(city => city.owner === 'ai-1').map(city => city.position)).toContainEqual(site);
  });
});
