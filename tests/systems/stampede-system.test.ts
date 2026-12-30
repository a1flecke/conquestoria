import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import {
  applyStampedePillage,
  advanceStampedePressure,
  consumeHerdingInsight,
  getStampedeLifecycleTransition,
  getStampedeProfile,
  normalizeStampedes,
  processHerdingInsight,
  processStampedeScheduling,
  resolveStampedeOutcome,
  processStampedeTurn as rawProcessStampedeTurn,
  startStampedeWarning,
} from '@/systems/stampede-system';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
const processStampedeTurn = (
  state: Parameters<typeof rawProcessStampedeTurn>[0],
  targetCivId: string,
  movementPort?: Parameters<typeof rawProcessStampedeTurn>[2],
  combatPort = fallbackCombatCommandPort,
) => rawProcessStampedeTurn(state, targetCivId, movementPort, combatPort);
import { hasActiveHerdingInsight } from '@/domain/cities/discount-charges.queries';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { owned, ownedAll } from '../helpers/owned-state';

describe('Stampede state', () => {
  it('reports a single target-scoped lifecycle transition from the mutation boundary', () => {
    const before = {
      targetCivId: 'player', phase: 'warning' as const, eligibleTurns: 0, activeTurns: 0,
      cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [],
    };
    const after = { ...before, phase: 'active' as const, activeTurns: 1 };

    expect(getStampedeLifecycleTransition(before, after)).toEqual({
      kind: 'activated', targetCivId: 'player', activeTurns: 1,
    });
    expect(getStampedeLifecycleTransition(undefined, before)).toEqual({
      kind: 'warning', targetCivId: 'player',
    });
    expect(getStampedeLifecycleTransition({ ...before, phase: undefined }, before)).toEqual({
      kind: 'warning', targetCivId: 'player',
    });
    expect(getStampedeLifecycleTransition(after, after)).toBeUndefined();
  });

  it('defines recurring pressure profiles for every player challenge', () => {
    expect(getStampedeProfile('explorer')).toEqual({
      cooldownTurns: 12, initialChancePercent: 3, growthPercent: 1, capPercent: 12, herdCount: 2,
    });
    expect(getStampedeProfile('standard')).toEqual({
      cooldownTurns: 8, initialChancePercent: 4, growthPercent: 2, capPercent: 18, herdCount: 3,
    });
    expect(getStampedeProfile('veteran')).toEqual({
      cooldownTurns: 5, initialChancePercent: 5, growthPercent: 3, capPercent: 25, herdCount: 4,
    });
  });

  it('drops malformed Stampede records without mutating valid game state', () => {
    const state = createNewGame('rome', 'stampede-normalization', 'small');
    const malformed = { ...state, stampedes: { player: { targetCivId: 'missing' } } };

    expect(normalizeStampedes(malformed as never).stampedes).toEqual({});
    expect(state.stampedes).toEqual({});
  });

  it('spawns the severity-sized herd force in a one-turn warning phase', () => {
    const state = createNewGame('rome', 'stampede-warning', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';

    const blocked = {
      ...state,
      rogueElephantHosts: {
        player: { targetCivId: 'player', forceId: 'host', phase: 'active' as const, createdTurn: state.turn },
      },
      crisisForces: {
        host: { id: 'host', targetCivId: 'player', severity: 'standard' as const, createdTurn: state.turn, unitIds: [] },
      },
    };
    expect(startStampedeWarning(blocked, 'player', 'standard')).toEqual(blocked);

    const next = startStampedeWarning(state, 'player', 'standard');

    expect(next.stampedes?.player).toMatchObject({ phase: 'warning', activeTurns: 0 });
    expect(Object.values(next.crisisForces ?? {})).toHaveLength(1);
    expect(Object.values(next.crisisForces ?? {})[0]?.unitIds).toHaveLength(3);
    expect(Object.values(next.units).find(unit => unit.owner === 'crisis-force')?.combatStrengthOverride).toBe(28);
  });

  it('never spawns a herd on a barbarian camp or pirate stronghold beside the city', () => {
    const state = createNewGame('rome', 'stampede-camps', 'small');
    const city = foundCity('player', { q: 3, r: 3 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    state.units = {};
    for (const civ of ownedAll(state.civilizations)) civ.units = [];
    const [campA, campB, anchor] = mapNeighbors(state.map, city.position).sort((a, b) => hexKey(a).localeCompare(hexKey(b)));
    state.barbarianCamps = {
      'camp-a': { id: 'camp-a', position: fixtureValue(campA), strength: 1, spawnCooldown: 5 },
      'camp-b': { id: 'camp-b', position: fixtureValue(campB), strength: 1, spawnCooldown: 5 },
    };
    state.pirates = {
      ...state.pirates,
      factions: { 'pirate-1': { id: 'pirate-1', headquarters: { kind: 'coastal-enclave', position: anchor } } },
    } as never;

    const next = startStampedeWarning(state, 'player', 'standard');

    const herd = Object.values(next.units).filter(unit => unit.owner === 'crisis-force');
    expect(herd).toHaveLength(3);
    const structures = new Set([campA, campB, anchor].map(coord => hexKey(fixtureValue(coord))));
    expect(herd.filter(unit => structures.has(hexKey(unit.position)))).toEqual([]);
  });

  // #1725: the candidate filter must see neighbours across the horizontal seam.
  it('spawns herds on wrapped neighbours across the seam', () => {
    const state = createNewGame('rome', 'stampede-wrap', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    owned(state, 'map').wrapsHorizontally = true;
    const wrappedQ = state.map.width - 1;
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    const wrapped = mapNeighbors(state.map, city.position).filter(position => position.q === wrappedQ).slice(0, 2);
    expect(wrapped).toHaveLength(2);
    for (const position of wrapped) {
      owned(state, 'map').tiles[hexKey(position)] = { ...draftOf(state.map.tiles[hexKey(position)]!), terrain: 'plains' };
    }
    state.units = {};
    for (const civ of ownedAll(state.civilizations)) civ.units = [];

    const next = startStampedeWarning(state, 'player', 'explorer');

    const herd = Object.values(next.units).filter(unit => unit.owner === 'crisis-force');
    expect(herd).toHaveLength(2);
    expect(herd.every(unit => unit.position.q === wrappedQ)).toBe(true);
  });

  it('uses a later eligible target city when the first city has no legal herd spawns', () => {
    const state = createNewGame('rome', 'stampede-later-city', 'small');
    const first = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    const second = foundCity('player', { q: 5, r: 0 }, state.map, state.idCounters);
    state.cities[first.id] = first;
    state.cities[second.id] = second;
    owned(state.civilizations, 'player').cities = [first.id, second.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    for (const position of mapNeighbors(state.map, first.position)) {
      const unit = { ...Object.values(state.units)[0]!, id: `block-${position.q}-${position.r}`, owner: 'player', position };
      state.units[unit.id] = unit;
    }

    const next = startStampedeWarning(state, 'player', 'explorer');
    expect(next.stampedes?.player?.phase).toBe('warning');
    expect(Object.values(next.units).filter(unit => unit.owner === 'crisis-force').every(unit => unit.position.q >= 4)).toBe(true);
  });

  it('does not use another city center as a herd spawn tile', () => {
    const state = createNewGame('rome', 'stampede-no-city-spawn', 'small');
    const first = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    const second = foundCity('player', { q: 1, r: 0 }, state.map, state.idCounters);
    state.cities[first.id] = first;
    state.cities[second.id] = second;
    owned(state.civilizations, 'player').cities = [first.id, second.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    for (const position of [first.position, second.position, { q: -1, r: 0 }]) {
      owned(state, 'map').tiles[`${position.q},${position.r}`] = { ...draftOf(state.map.tiles[`${position.q},${position.r}`]!), terrain: 'plains' };
    }

    expect(startStampedeWarning(state, 'player', 'explorer').stampedes?.player).toBeUndefined();
  });

  it('ends the one-target-turn warning by activating and running the first herd pass', () => {
    const state = createNewGame('rome', 'stampede-activation', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const warning = startStampedeWarning(state, 'player', 'explorer');
    const positions = Object.values(warning.units).filter(unit => unit.owner === 'crisis-force').map(unit => unit.position);

    const active = processStampedeTurn(warning, 'player');

    expect(active.stampedes?.player).toMatchObject({ phase: 'active', activeTurns: 1 });
    expect(Object.values(active.units).filter(unit => unit.owner === 'crisis-force').map(unit => unit.position)).not.toEqual(positions);
  });

  it('moves active herds for six passes then removes surviving actors', () => {
    const state = createNewGame('rome', 'stampede-expiry', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    let next = processStampedeTurn(startStampedeWarning(state, 'player', 'explorer'), 'player');
    const before = Object.values(next.units).filter(unit => unit.owner === 'crisis-force').map(unit => ({ ...unit.position }));

    for (let pass = 0; pass < 6; pass += 1) next = processStampedeTurn(next, 'player');

    expect(next.stampedes?.player).toMatchObject({ phase: 'resolved', outcome: 'contained', activeTurns: 6 });
    expect(Object.values(next.units).filter(unit => unit.owner === 'crisis-force')).toEqual([]);
    expect(before).not.toEqual([]);
  });

  it('classifies a force whose herds were defeated before its next target turn', () => {
    const state = createNewGame('rome', 'stampede-defeated', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const warning = startStampedeWarning(state, 'player', 'explorer');
    const active = processStampedeTurn(warning, 'player');
    const defeated = { ...active, units: {} };

    expect(processStampedeTurn(defeated, 'player').stampedes?.player).toMatchObject({ phase: 'resolved', outcome: 'defeated', rewardGranted: true });
  });

  it('rewards a defeated Stampede once with gold and Herding Insight', () => {
    const state = createNewGame('rome', 'stampede-reward', 'small');
    state.era = 4; // Global era must not affect a target-civilization reward.
    state.stampedes = { player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] } };
    const next = resolveStampedeOutcome(state, 'player', 'defeated');

    expect(fixtureValue(next.civilizations.player).gold).toBe(fixtureValue(state.civilizations.player).gold + 10);
    expect(next.stampedes?.player).toMatchObject({ phase: 'resolved', outcome: 'defeated', rewardGranted: true, herdingInsight: { expiresTurn: state.turn + 10 } });
    expect(fixtureValue(resolveStampedeOutcome(next, 'player', 'defeated').civilizations.player).gold).toBe(fixtureValue(next.civilizations.player).gold);
  });

  it('keeps a resolved survived outcome terminal when a lifecycle caller retries', () => {
    const state = createNewGame('rome', 'stampede-terminal-outcome', 'small');
    state.stampedes = {
      player: {
        targetCivId: 'player', eligibleTurns: 0, activeTurns: 6, cityDamage: 0, civilianDeaths: 0,
        pillagedTileKeys: ['0,0', '1,0', '2,0'], phase: 'resolved', outcome: 'survived', rewardGranted: false,
      },
    };

    expect(resolveStampedeOutcome(state, 'player', 'defeated')).toEqual(state);
  });

  it('treats non-finite herdingInsight.expiresTurn as inactive and expired in queries, status, and settlement', async () => {
    const { getStampedeStatusForViewer, processHerdingInsight } = await import('@/systems/stampede-system');
    const state = createNewGame('rome', 'stampede-inf-insight', 'small');
    state.stampedes = {
      player: {
        targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0,
        pillagedTileKeys: [], phase: 'resolved', outcome: 'defeated', rewardGranted: true,
        herdingInsight: { expiresTurn: Number.POSITIVE_INFINITY },
      },
    };
    expect(hasActiveHerdingInsight(state, 'player')).toBe(false);
    expect(getStampedeStatusForViewer(state, 'player')?.text).not.toContain('Infinity');
    const settled = processHerdingInsight(state, 'player');
    expect(settled.stampedes?.player?.herdingInsight?.consumed).toBe(true);
  });

  it('pillages at most two landed improvements during one active herd pass without crisis loot', () => {
    const state = createNewGame('rome', 'stampede-pillage', 'small');
    state.stampedes = { player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] } };
    const [first, second, third] = Object.values(state.map.tiles).filter(tile => tile.terrain !== 'ocean').slice(0, 3);
    for (const tile of [first, second, third]) owned(state, 'map').tiles[`${fixtureValue(tile).coord.q},${fixtureValue(tile).coord.r}`] = { ...draftOf(fixtureValue(tile)), owner: 'player', improvement: 'farm', improvementTurnsLeft: 0 };
    state.units.herd = { ...Object.values(state.units)[0]!, id: 'herd', owner: 'crisis-force', position: fixtureValue(first).coord };
    const firstPillage = applyStampedePillage(state, 'player', 'herd');
    const secondPillage = applyStampedePillage({ ...firstPillage, units: { ...firstPillage.units, herd: { ...firstPillage.units.herd!, position: fixtureValue(second).coord } } }, 'player', 'herd');
    const capped = applyStampedePillage({ ...secondPillage, units: { ...secondPillage.units, herd: { ...secondPillage.units.herd!, position: fixtureValue(third).coord } } }, 'player', 'herd');

    expect(capped.stampedes?.player?.pillagedTileKeys).toHaveLength(2);
    expect(capped.map.tiles[`${fixtureValue(third).coord.q},${fixtureValue(third).coord.r}`]?.improvement).toBe('farm');
    expect(fixtureValue(capped.civilizations.player).gold).toBe(fixtureValue(state.civilizations.player).gold);
  });

  it('uses the target civilization era for its reward and exposes an unspent charge only before expiry', () => {
    const state = createNewGame('rome', 'stampede-target-era', 'small');
    state.era = 8;
    state.stampedes = { player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] } };
    const rewarded = resolveStampedeOutcome(state, 'player', 'defeated');

    expect(fixtureValue(rewarded.civilizations.player).gold).toBe(fixtureValue(state.civilizations.player).gold + 10);
    expect(hasActiveHerdingInsight(rewarded, 'player')).toBe(true);
    expect(hasActiveHerdingInsight({ ...rewarded, turn: rewarded.turn + 10 }, 'player')).toBe(false);
  });

  it('consumes a valid charge only for its intended unit types', () => {
    const state = createNewGame('rome', 'stampede-consume-insight', 'small');
    const rewarded = resolveStampedeOutcome({
      ...state,
      stampedes: { player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] } },
    }, 'player', 'defeated');

    expect(consumeHerdingInsight(rewarded, 'player', 'warrior')).toEqual(rewarded);
    expect(fixtureValue(consumeHerdingInsight(rewarded, 'player', 'beast_handler').stampedes?.player).herdingInsight?.consumed).toBe(true);
  });

  it('limits pillage to two improvements per active Stampede pass without making that a whole-event cap', () => {
    const state = createNewGame('rome', 'stampede-pillage-pass-cap', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const warning = startStampedeWarning(state, 'player', 'explorer');
    const herd = Object.values(warning.units).find(unit => unit.owner === 'crisis-force')!;
    const tile = warning.map.tiles[`${herd.position.q},${herd.position.r}`]!;
    const active = {
      ...warning,
      map: { ...warning.map, tiles: { ...warning.map.tiles, [`${herd.position.q},${herd.position.r}`]: { ...tile, owner: 'player', improvement: 'farm' as const, improvementTurnsLeft: 0 } } },
      stampedes: { player: { ...warning.stampedes!.player!, phase: 'active' as const, pillagesThisTurn: 2 } },
    };

    expect(applyStampedePillage(active, 'player', herd.id).map.tiles[`${herd.position.q},${herd.position.r}`]?.improvement).toBe('farm');
  });

  it('never pillages a herd start tile when no legal landing was completed', () => {
    const state = createNewGame('rome', 'stampede-no-free-pillage', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const warning = startStampedeWarning(state, 'player', 'explorer');
    const herd = Object.values(warning.units).find(unit => unit.owner === 'crisis-force')!;
    for (const neighbor of mapNeighbors(warning.map, herd.position)) {
      owned(warning, 'map').tiles[`${neighbor.q},${neighbor.r}`] = { ...draftOf(warning.map.tiles[`${neighbor.q},${neighbor.r}`]!), terrain: 'ocean' };
    }
    owned(warning, 'map').tiles[`${herd.position.q},${herd.position.r}`] = {
      ...draftOf(warning.map.tiles[`${herd.position.q},${herd.position.r}`]!), owner: 'player', improvement: 'farm', improvementTurnsLeft: 0,
    };
    const active = { ...warning, stampedes: { player: { ...warning.stampedes!.player!, phase: 'active' as const } } };

    expect(processStampedeTurn(active, 'player').map.tiles[`${herd.position.q},${herd.position.r}`]?.improvement).toBe('farm');
  });

  it('converts an expired unreachable charge to gold exactly once', () => {
    const state = createNewGame('rome', 'stampede-expire-insight', 'small');
    const rewarded = resolveStampedeOutcome({
      ...state,
      stampedes: { player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] } },
    }, 'player', 'defeated');
    const expired = { ...rewarded, turn: rewarded.turn + 10 };

    const converted = processHerdingInsight(expired, 'player');
    expect(fixtureValue(converted.civilizations.player).gold).toBe(fixtureValue(expired.civilizations.player).gold + 20);
    expect(fixtureValue(processHerdingInsight(converted, 'player').civilizations.player).gold).toBe(fixtureValue(converted.civilizations.player).gold);
  });
});

describe('Stampede recurrence', () => {
  it('accumulates eligible pressure but pauses it while the target has an active crisis', () => {
    const state = createNewGame('rome', 'stampede-pressure', 'small');
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    state.era = 3;

    const eligible = advanceStampedePressure(state, 'player');
    const blocked = advanceStampedePressure({
      ...eligible,
      activeCrises: {
        crisis: { id: 'crisis', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'player', cityIds: [city.id], tileKeys: [], startedTurn: 1, stage: 'active', turnsInStage: 1 },
      },
    }, 'player');

    expect(eligible.stampedes?.player?.eligibleTurns).toBe(1);
    expect(blocked.stampedes?.player?.eligibleTurns).toBe(1);
  });

  it('does not advance hidden pressure when the target has no legal spawn opportunity', () => {
    const state = createNewGame('rome', 'stampede-no-spawn-pressure', 'small');
    const completed = [2, 3].flatMap(era => {
      const techs = getEraAdvancementTechs(era);
      return techs.slice(0, Math.ceil(techs.length * 0.6)).map(tech => tech.id);
    });
    owned(owned(state.civilizations, 'player'), 'techState').completed = completed;

    expect(processStampedeScheduling(state).stampedes?.player).toBeUndefined();
  });

  it('ignores eliminated civilizations in advanceStampedePressure and startStampedeWarning', () => {
    const state = createNewGame('rome', 'stampede-eliminated', 'small');
    const eliminatedId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const civ = owned(state.civilizations, eliminatedId);
    for (const unitId of civ.units) delete state.units[unitId];
    for (const cityId of civ.cities) delete state.cities[cityId];
    civ.units = [];
    civ.cities = [];

    expect(advanceStampedePressure(state, eliminatedId)).toBe(state);
    expect(startStampedeWarning(state, eliminatedId, 'standard')).toBe(state);

    const elimOutcomeState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...fixtureValue(state.civilizations.player), isEliminated: true },
      },
      stampedes: {
        player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] },
      },
    };
    expect(resolveStampedeOutcome(elimOutcomeState, 'player', 'defeated')).toBe(elimOutcomeState);
  });

  it('ignores dead and air-based units when finding stampede spawn positions', () => {
    const state = createNewGame('rome', 'stampede-dead-air-spawn', 'small');
    const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const sampleUnit = Object.values(state.units)[0]!;
    state.units = {};
    for (const neighbor of mapNeighbors(state.map, city.position)) {
      state.units[`dead-${neighbor.q}-${neighbor.r}`] = {
        ...sampleUnit,
        id: `dead-${neighbor.q}-${neighbor.r}`,
        health: 0,
        position: neighbor,
      };
    }
    const warning = startStampedeWarning(state, 'player', 'explorer');
    expect(warning.stampedes?.player?.phase).toBe('warning');
    expect(Object.values(warning.units).some(u => u.owner === 'crisis-force')).toBe(true);
  });

  it('skips eliminated civs in processHerdingInsight, dead herds in pillage, and resolves defeated when all herds have zero health', () => {
    const state = createNewGame('rome', 'stampede-dead-herds-elim', 'small');
    const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const warning = startStampedeWarning(state, 'player', 'explorer');
    const herdIds = warning.crisisForces?.[warning.stampedes!.player!.forceId!]?.unitIds ?? [];
    const firstHerdId = herdIds[0]!;
    const firstHerd = warning.units[firstHerdId]!;
    const tileKey = `${firstHerd.position.q},${firstHerd.position.r}`;
    owned(warning, 'map').tiles[tileKey] = {
      ...draftOf(warning.map.tiles[tileKey]!), owner: 'player', improvement: 'farm', improvementTurnsLeft: 0,
    };

    const deadHerdsState: typeof warning = {
      ...warning,
      units: Object.fromEntries(
        Object.entries(warning.units).map(([id, unit]) => herdIds.includes(id) ? [id, { ...unit, health: 0 }] : [id, unit]),
      ),
      stampedes: { player: { ...warning.stampedes!.player!, phase: 'active' as const } },
    };
    expect(applyStampedePillage(deadHerdsState, 'player', firstHerdId)).toBe(deadHerdsState);
    const resolved = processStampedeTurn(deadHerdsState, 'player');
    expect(resolved.stampedes?.player?.phase).toBe('resolved');
    expect(resolved.stampedes?.player?.outcome).toBe('defeated');

    const elimInsightState = {
      ...resolved,
      turn: resolved.turn + 10,
      civilizations: {
        ...resolved.civilizations,
        player: { ...fixtureValue(resolved.civilizations.player), isEliminated: true },
      },
    };
    expect(processHerdingInsight(elimInsightState, 'player')).toBe(elimInsightState);
  });

  it('sanitizes non-finite gold in stampede rewards and insight conversion, and rejects non-finite-health herds in pillage', () => {
    const state = createNewGame('rome', 'stampede-nan-gold', 'small');
    owned(state.civilizations, 'player').gold = Number.NaN;
    state.stampedes = { player: { targetCivId: 'player', eligibleTurns: 0, activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [] } };

    const rewarded = resolveStampedeOutcome(state, 'player', 'defeated');
    expect(fixtureValue(rewarded.civilizations.player).gold).toBe(10);

    const expiredNanGold = {
      ...rewarded,
      turn: rewarded.turn + 10,
      civilizations: {
        ...rewarded.civilizations,
        player: { ...fixtureValue(rewarded.civilizations.player), gold: Number.NaN },
      },
    };
    const converted = processHerdingInsight(expiredNanGold, 'player');
    expect(fixtureValue(converted.civilizations.player).gold).toBe(20);

    const tile = Object.values(state.map.tiles).find(t => t.terrain !== 'ocean')!;
    owned(state, 'map').tiles[`${tile.coord.q},${tile.coord.r}`] = { ...draftOf(tile), owner: 'player', improvement: 'farm', improvementTurnsLeft: 0 };
    state.units.herd = { ...Object.values(state.units)[0]!, id: 'herd', owner: 'crisis-force', position: tile.coord, health: Number.NaN };
    expect(applyStampedePillage(state, 'player', 'herd')).toBe(state);
  });

  it('ignores non-finite-health units when finding stampede spawn positions', () => {
    const state = createNewGame('rome', 'stampede-inf-health-spawn', 'small');
    const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const sampleUnit = Object.values(state.units)[0]!;
    state.units = {};
    for (const neighbor of mapNeighbors(state.map, city.position)) {
      state.units[`inf-${neighbor.q}-${neighbor.r}`] = {
        ...sampleUnit,
        id: `inf-${neighbor.q}-${neighbor.r}`,
        health: Number.POSITIVE_INFINITY,
        position: neighbor,
      };
    }
    const warning = startStampedeWarning(state, 'player', 'explorer');
    expect(warning.stampedes?.player?.phase).toBe('warning');
  });

  it('does not lock out stampede scheduling when lastResolvedTurn is Infinity', async () => {
    const { getStampedeStatusForViewer } = await import('@/systems/stampede-system');
    const state = createNewGame('rome', 'stampede-inf-cooldown', 'small');
    const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    state.units = {};
    const completed = [2, 3].flatMap(era => {
      const techs = getEraAdvancementTechs(era);
      return techs.slice(0, Math.ceil(techs.length * 0.6)).map(tech => tech.id);
    });
    owned(owned(state.civilizations, 'player'), 'techState').completed = completed;
    state.stampedes = {
      player: {
        targetCivId: 'player',
        eligibleTurns: 0,
        activeTurns: 0,
        cityDamage: 0,
        civilianDeaths: 0,
        pillagedTileKeys: [],
        lastResolvedTurn: Number.POSITIVE_INFINITY,
      },
    };
    const next = processStampedeScheduling(state);
    expect(next.stampedes?.player?.eligibleTurns).toBe(1);

    const nanActiveState = {
      ...state,
      stampedes: {
        player: {
          targetCivId: 'player',
          phase: 'active' as const,
          eligibleTurns: 0,
          activeTurns: Number.NaN,
          cityDamage: 0,
          civilianDeaths: 0,
          pillagedTileKeys: [],
        },
      },
    };
    const status = getStampedeStatusForViewer(nanActiveState, 'player');
    expect(status?.text).toContain('6 turns remain');
    expect(status?.text).not.toContain('NaN');

    const nanTurnWarningState = { ...state, turn: Number.NaN, stampedes: undefined };
    expect(startStampedeWarning(nanTurnWarningState, 'player', 'explorer')).toBe(nanTurnWarningState);

    const nanTurnResolveState = { ...nanActiveState, turn: Number.NaN };
    expect(resolveStampedeOutcome(nanTurnResolveState, 'player', 'defeated')).toBe(nanTurnResolveState);

    const elimViewerState = {
      ...nanActiveState,
      civilizations: {
        ...nanActiveState.civilizations,
        player: { ...fixtureValue(nanActiveState.civilizations.player), isEliminated: true },
      },
    };
    expect(getStampedeStatusForViewer(elimViewerState, 'player')).toBeUndefined();
  });
});

