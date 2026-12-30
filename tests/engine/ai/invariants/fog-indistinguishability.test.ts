/**
 * #2301: what an actor cannot perceive cannot change what it does. Each property decides twice and requires
 * byte-identical decisions: once with no foreign unit anywhere out of that actor's sight, and once with strangers,
 * cities and richer tiles put there.
 */
import { fc, test } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { processMajorCivStrategicTurn } from '@/engine/ai/ai-major-turn';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import type { HexCoord, UnitType } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { EventBus } from '@/kernel/event-bus';
import { mapDistance } from '@/kernel/hex-utils';
import { processPurposefulBarbarians } from '@/systems/barbarian-system';
import { processBeasts } from '@/systems/beast-system';
import { createNpcWorldSenses } from '@/domain/combat/npc-world-senses.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { planPurposefulMinorCivTurn } from '@/domain/minor-civs/minor-civ-tactics.commands';
import { choosePirateIntent } from '@/systems/pirate-behavior';
import {
  addBoar, boardSpec, buildBoard, buildSeaBoard, emptyLand, PROPERTY_SEED, seaSpec,
} from '../../../helpers/midgame-boards';
import { owned } from '../../../helpers/owned-state';

interface Change { at: number; kind: 'unit' | 'city' | 'tile'; type: number }

const changes = fc.array(fc.record({
  at: fc.nat(9999), kind: fc.constantFrom<Change['kind']>('unit', 'city', 'tile'), type: fc.nat(2),
}), { minLength: 1, maxLength: 6 });

const STRANGERS = ['warrior', 'swordsman', 'worker'] as const satisfies readonly UnitType[];

/** Take every unit that is not `actor`'s off the `hidden` tiles, so only what the actor can perceive is left. */
function empty(state: WorkingState, hidden: readonly HexCoord[], actor: string): void {
  const keys = new Set(hidden.map(coord => `${coord.q},${coord.r}`));
  const units = owned(state, 'units');
  for (const unit of Object.values(units)) {
    if (unit.owner === actor || !keys.has(`${unit.position.q},${unit.position.r}`)) continue;
    delete units[unit.id];
    const civ = state.civilizations[unit.owner];
    if (civ) owned(state.civilizations, unit.owner).units = civ.units.filter(id => id !== unit.id);
  }
}

/**
 * Put units of `stranger` (ships on water), a city and richer tiles on `hidden` only. Land stays land and water stays
 * water.
 */
function alterOutOfSight(
  state: WorkingState, hidden: readonly HexCoord[], list: readonly Change[], stranger: 'player' | 'barbarian' = 'player',
): void {
  const free = [...hidden];
  const map = owned(state, 'map');
  const units = owned(state, 'units');
  const cities = owned(state, 'cities');
  const player = owned(state.civilizations, 'player');
  list.forEach((change, index) => {
    if (free.length === 0) return;
    const [at] = free.splice(change.at % free.length, 1);
    const tile = map.tiles[`${at!.q},${at!.r}`]!;
    const occupied = Object.values(state.units).some(unit => unit.position.q === at!.q && unit.position.r === at!.r)
      || Object.values(state.cities).some(city => city.position.q === at!.q && city.position.r === at!.r);
    const water = tile.terrain === 'ocean' || tile.terrain === 'coast';
    if (change.kind === 'tile' || occupied || tile.terrain === 'mountain' || (water && change.kind === 'city')) {
      tile.resource = 'iron';
      if (!water && tile.terrain !== 'mountain') tile.terrain = 'hills';
      return;
    }
    if (change.kind === 'city') {
      const city = foundCity('player', at!, state.map, state.idCounters);
      city.id = `hidden-city-${index}`;
      cities[city.id] = city;
      player.cities.push(city.id);
      return;
    }
    const id = `hidden-unit-${index}`;
    units[id] = {
      id, type: water ? 'transport' : STRANGERS[change.type]!, owner: stranger, position: { ...at! }, movementPointsLeft: 2, health: 100,
      experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    if (stranger === 'player') player.units.push(id);
  });
}

function beyond(state: WorkingState, origins: readonly HexCoord[], radius: number): HexCoord[] {
  return Object.values(state.map.tiles).map(tile => tile.coord)
    .filter(coord => origins.every(origin => mapDistance(state.map, origin, coord) > radius));
}

describe('fog indistinguishability (#2301)', () => {
  test.prop([boardSpec({ maxUnits: 8 }), changes], { seed: PROPERTY_SEED, numRuns: 6 })(
    'the major AI ignores what it has never seen',
    (spec, list) => {
      const decide = (state: WorkingState) => {
        const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');
        const turn = processMajorCivStrategicTurn(state, prepared, new EventBus());
        return JSON.stringify([prepared.forceDemands, prepared.portfolio, turn.actions, turn.traces]);
      };
      const altered = buildBoard(spec);
      const seen = altered.civilizations['ai-1']!.visibility.tiles;
      const hidden = Object.entries(altered.map.tiles)
        .filter(([key]) => (seen[key] ?? 'unexplored') === 'unexplored').map(([, tile]) => tile.coord);
      fc.pre(hidden.length > 0);
      const base = buildBoard(spec);
      empty(base, hidden, 'ai-1');
      empty(altered, hidden, 'ai-1');
      alterOutOfSight(altered, hidden, list);

      expect(decide(altered)).toBe(decide(base));
    },
  );

  test.prop([boardSpec({ maxUnits: 6 }), changes], { seed: PROPERTY_SEED, numRuns: 30 })(
    'barbarians ignore what is beyond every camp and raider',
    (spec, list) => {
      const decide = (state: WorkingState) => {
        const planned = processPurposefulBarbarians(state);
        return JSON.stringify([
          planned.moveOrders, planned.attackOrders, planned.cityAttackOrders, planned.opponentAI.barbarianCamps,
        ]);
      };
      const altered = buildBoard(spec);
      const origins = [
        ...Object.values(altered.barbarianCamps).map(camp => camp.position),
        ...Object.values(altered.units).filter(unit => unit.owner === 'barbarian').map(unit => unit.position),
      ];
      const hidden = beyond(altered, origins, 7);
      fc.pre(hidden.length > 0);
      const base = buildBoard(spec);
      empty(base, hidden, 'barbarian');
      empty(altered, hidden, 'barbarian');
      alterOutOfSight(altered, hidden, list);

      expect(decide(altered)).toBe(decide(base));
    },
  );

  test.prop([boardSpec({ maxUnits: 8 }), fc.nat(195), changes], { seed: PROPERTY_SEED, numRuns: 24 })(
    'a city-state ignores what is beyond its city\'s reach',
    (spec, at, list) => {
      const land = emptyLand(buildBoard(spec));
      const home = land[at % land.length]!;
      const build = () => buildBoard(spec, 'standard', { minorCivs: [{ definitionId: 'sparta', at: home }] });
      const altered = build();
      const hidden = beyond(altered, [home], 6);
      fc.pre(hidden.length > 0);
      const base = build();
      empty(base, hidden, 'mc-sparta');
      empty(altered, hidden, 'mc-sparta');
      // Barbarians are hostile to everyone, so the city-state would go after one it could see.
      alterOutOfSight(altered, hidden, list, 'barbarian');

      expect(JSON.stringify(planPurposefulMinorCivTurn(altered, 'mc-sparta')))
        .toBe(JSON.stringify(planPurposefulMinorCivTurn(base, 'mc-sparta')));
    },
  );

  test.prop([boardSpec({ maxUnits: 8 }), fc.nat(195), changes], { seed: PROPERTY_SEED, numRuns: 24 })(
    'a beast ignores what is beyond its leash',
    (spec, at, list) => {
      const land = emptyLand(buildBoard(spec));
      const lair = land[at % land.length]!;
      const decide = (alter: boolean) => {
        const state = buildBoard(spec);
        addBoar(state, lair);
        const hidden = beyond(state, [lair], 3);
        empty(state, hidden, 'beasts');
        if (alter) alterOutOfSight(state, hidden, list);
        const units = Object.values(state.units);
        return JSON.stringify(processBeasts(
          Object.values(state.beasts!.lairs), state.map,
          units.filter(unit => unit.owner === 'player' || unit.owner === 'ai-1'),
          units.filter(unit => unit.owner === 'beasts'),
          () => 2, state.beasts!.mode, PROPERTY_SEED, createNpcWorldSenses(state, 'beasts'), new Set(), units,
        ));
      };

      expect(decide(true)).toBe(decide(false));
    },
  );

  test.prop([seaSpec, changes], { seed: PROPERTY_SEED, numRuns: 24 })(
    'a pirate fleet ignores what is beyond its horizon',
    (spec, list) => {
      const altered = buildSeaBoard(spec);
      const fleet = Object.values(altered.units).filter(unit => unit.owner === 'pirate-1').map(unit => unit.position);
      const hidden = beyond(altered, fleet, 21);
      const base = buildSeaBoard(spec);
      empty(base, hidden, 'pirate-1');
      empty(altered, hidden, 'pirate-1');
      alterOutOfSight(altered, hidden, list);

      expect(JSON.stringify(choosePirateIntent(altered, 'pirate-1')))
        .toBe(JSON.stringify(choosePirateIntent(base, 'pirate-1')));
    },
  );
});
