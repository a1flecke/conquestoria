import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import {
  breakRogueElephantHostCommand,
  getRogueElephantHostProfile,
  getRogueElephantStrength,
  getRogueHandlerStrength,
  getRogueElephantHostLifecycleTransition,
  getRogueElephantHostTarget,
  processRogueElephantHostTurn,
  startRogueElephantHostWarning,
} from '@/systems/rogue-elephant-host-system';
import { getRogueElephantCommandFact } from '@/domain/combat/world-actor.queries';
import { createNewGame } from '@/engine/setup/game-state';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { executeAIUnitAttack } from '@/engine/ai/ai-unit-attack-execution';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { EventBus } from '@/kernel/event-bus';
import type { CombatResult } from '@/core/types';
import { owned, ownedAll } from '../helpers/owned-state';

describe('Rogue Elephant Host definitions', () => {
  it('emits one target-scoped warning transition when a Host is first scheduled', () => {
    expect(getRogueElephantHostLifecycleTransition(undefined, {
      targetCivId: 'player', phase: 'warning', createdTurn: 8,
    })).toEqual({ kind: 'warning', targetCivId: 'player' });
  });

  it.each([
    [4, 22, 40],
    [6, 28, 48],
    [9, 37, 60],
  ])('uses the exact era-%i Handler and elephant strengths', (era, handler, elephant) => {
    expect(getRogueHandlerStrength(era)).toBe(handler);
    expect(getRogueElephantStrength(era)).toBe(elephant);
  });

  it.each([
    ['explorer', 1],
    ['standard', 2],
    ['veteran', 3],
  ] as const)('assigns %i elephants to the %s human-target profile', (severity, elephantCount) => {
    expect(getRogueElephantHostProfile(severity, true).elephantCount).toBe(elephantCount);
  });

  it('never raises the Host on a barbarian camp beside the target city', () => {
    const state = createNewGame('rome', 'rogue-host-camps', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    const neighbours = mapNeighbors(state.map, city.position).filter(position => state.map.tiles[hexKey(position)]);
    for (const position of neighbours) {
      const key = hexKey(position);
      owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'plains' };
    }
    state.units = {};
    for (const civ of ownedAll(state.civilizations)) civ.units = [];
    const camps = [...neighbours].sort((a, b) => hexKey(a).localeCompare(hexKey(b))).slice(0, 2);
    state.barbarianCamps = Object.fromEntries(camps.map((position, index) => [
      `camp-${index}`, { id: `camp-${index}`, position, strength: 1, spawnCooldown: 5 },
    ]));

    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');

    const host = Object.values(warning.units).filter(unit => unit.owner === 'crisis-force');
    expect(host).toHaveLength(3);
    const campKeys = new Set(camps.map(hexKey));
    expect(host.filter(unit => campKeys.has(hexKey(unit.position)))).toEqual([]);
  });

  // #1725: the Host candidate filter must see neighbours across the horizontal seam.
  it('raises the Host on wrapped neighbours across the seam', () => {
    const state = createNewGame('rome', 'rogue-host-wrap', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const city = foundCity(targetCivId, { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities = { [city.id]: city };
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

    const warning = startRogueElephantHostWarning(state, targetCivId, 'explorer');

    const host = Object.values(warning.units).filter(unit => unit.owner === 'crisis-force');
    expect(host).toHaveLength(2);
    expect(host.every(unit => unit.position.q === wrappedQ)).toBe(true);
  });

  it('keeps AI-targeted Host pressure at Standard severity', () => {
    expect(getRogueElephantHostProfile('explorer', false).elephantCount).toBe(2);
    expect(getRogueElephantHostProfile('veteran', false).elephantCount).toBe(2);
  });

  it('creates a one-turn warning with one Handler and the selected severity’s elephants', () => {
    const state = createNewGame('rome', 'rogue-host-warning', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    state.units = Object.fromEntries(Object.entries(state.units).filter(([, unit]) =>
      !mapNeighbors(state.map, city.position).some(position => hexKey(position) === hexKey(unit.position)),
    ));

    const blocked = {
      ...state,
      stampedes: {
        [targetCivId]: {
          targetCivId, phase: 'active' as const, eligibleTurns: 0, activeTurns: 1,
          cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [],
        },
      },
    };
    expect(startRogueElephantHostWarning(blocked, targetCivId, 'standard')).toEqual(blocked);

    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');
    const forceId = warning.rogueElephantHosts?.[targetCivId]?.forceId;

    expect(warning.rogueElephantHosts?.[targetCivId]).toMatchObject({ phase: 'warning', targetCivId });
    expect(warning.crisisForces?.[forceId!]?.unitIds).toHaveLength(3);
    expect(Object.values(warning.units).filter(unit => unit.owner === 'crisis-force').every(unit => unit.hasActed === false)).toBe(true);
  });

  it('applies one command fact only while the active Handler is within two hexes', () => {
    const state = createNewGame('rome', 'rogue-host-command', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    state.units = Object.fromEntries(Object.entries(state.units).filter(([, unit]) =>
      !mapNeighbors(state.map, city.position).some(position => hexKey(position) === hexKey(unit.position)),
    ));
    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');
    const active = processRogueElephantHostTurn({ ...warning, turn: warning.turn + 1 }, targetCivId);
    const elephant = Object.values(active.units).find(unit => unit.type === 'rogue_elephant')!;
    expect(getRogueElephantCommandFact(active, elephant.id)).toMatchObject({ percent: 20 });
  });

  it('chooses the least-defended legal approach when no improved tile or Fort is available', () => {
    const state = createNewGame('rome', 'rogue-host-weak-approach', 'small');
    const targetCivId = state.currentPlayer;
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    const approaches = mapNeighbors(state.map, city.position)
      .filter(position => state.map.tiles[hexKey(position)])
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)));
    for (const position of approaches) owned(state, 'map').tiles[hexKey(position)] = { ...draftOf(state.map.tiles[hexKey(position)]!), terrain: 'plains' };
    const guarded = approaches[0]!;
    const weak = approaches[1]!;
    const guard = createUnit('warrior', targetCivId, guarded, state.idCounters);
    state.units[guard.id] = guard;

    expect(getRogueElephantHostTarget(state, targetCivId)).toEqual({
      kind: 'city-approach', cityId: city.id, tileKey: hexKey(weak),
    });
  });

  it('converts surviving elephants to a three-turn dispersal force when its Handler dies', () => {
    const state = createNewGame('rome', 'rogue-host-break', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    state.units = Object.fromEntries(Object.entries(state.units).filter(([, unit]) =>
      !mapNeighbors(state.map, city.position).some(position => hexKey(position) === hexKey(unit.position)),
    ));
    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');
    const active = processRogueElephantHostTurn({ ...warning, turn: warning.turn + 1 }, targetCivId);
    const handler = Object.values(active.units).find(unit => unit.type === 'rogue_handler')!;

    const converted = breakRogueElephantHostCommand(active, handler.id);

    expect(Object.values(converted.units).filter(unit => unit.type === 'rogue_elephant')).toHaveLength(0);
    expect(converted.stampedes?.[targetCivId]).toBeUndefined();
    expect(converted.rogueElephantHosts?.[targetCivId]).toMatchObject({ phase: 'dispersing', dispersalTurnsRemaining: 3 });

    const first = processRogueElephantHostTurn(converted, targetCivId);
    const herd = Object.values(converted.units).find(unit => unit.type === 'beast_stampede_herd')!;
    expect(first.crisisForces?.[converted.rogueElephantHosts![targetCivId]!.forceId!]?.herdRoutes?.[herd.id]?.steps.length).toBeGreaterThan(0);
    expect(first.units[herd.id]?.position).not.toEqual(herd.position);
    const second = processRogueElephantHostTurn(first, targetCivId);
    const resolved = processRogueElephantHostTurn(second, targetCivId);
    expect(resolved.rogueElephantHosts?.[targetCivId]).toMatchObject({ phase: 'resolved', outcome: 'dispersed', rewardGranted: true, recoveredHarnesses: { expiresTurn: resolved.turn + 10 } });
    expect(resolved.civilizations[targetCivId]!.gold).toBe(state.civilizations[targetCivId]!.gold + 48);
    expect(Object.values(resolved.units).some(unit => unit.type === 'beast_stampede_herd')).toBe(false);
  });

  it('sanitizes non-finite gold and treats non-finite recoveredHarnesses.expiresTurn as expired', async () => {
    const { processRecoveredHarnesses, getRogueElephantHostStatusForViewer } = await import('@/systems/rogue-elephant-host-system');
    const state = createNewGame('rome', 'rogue-host-nan-gold', 'small');
    const targetCivId = state.currentPlayer;
    owned(state.civilizations, targetCivId).gold = Number.NaN;
    state.rogueElephantHosts = {
      [targetCivId]: {
        targetCivId,
        phase: 'resolved',
        outcome: 'dispersed',
        createdTurn: 1,
        recoveredHarnesses: { expiresTurn: Number.POSITIVE_INFINITY },
      },
    };
    const status = getRogueElephantHostStatusForViewer(state, targetCivId);
    expect(status?.text).not.toContain('Infinity');
    const settled = processRecoveredHarnesses(state, targetCivId);
    expect(settled.rogueElephantHosts?.[targetCivId]?.recoveredHarnesses?.consumed).toBe(true);
    expect(Number.isFinite(fixtureValue(settled.civilizations[targetCivId]).gold)).toBe(true);
  });

  it('stays under its Handler when an elephant dies, even in a hit on the Handler itself (#2308)', () => {
    const state = createNewGame('rome', 'rogue-host-elephant-dies', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');
    const active = processRogueElephantHostTurn({ ...warning, turn: warning.turn + 1 }, targetCivId);
    const handler = Object.values(active.units).find(unit => unit.type === 'rogue_handler')!;
    const elephant = Object.values(active.units).find(unit => unit.type === 'rogue_elephant')!;
    const forceId = active.rogueElephantHosts![targetCivId]!.forceId!;

    const after = applyCombatOutcomeToState(active, {
      attackerId: settler.id, defenderId: handler.id, attackerDamage: 0, defenderDamage: 10, attackerSurvived: true, defenderSurvived: true,
      attackerStrength: 10, defenderStrength: 10, attackerPosition: settler.position, defenderPosition: handler.position,
      splashHits: [{ unitId: elephant.id, damage: elephant.health }],
    }, 1).state;

    expect(after.units[elephant.id]).toBeUndefined();
    expect(after.units[handler.id]).toMatchObject({ type: 'rogue_handler', health: handler.health - 10 });
    expect(after.rogueElephantHosts?.[targetCivId]?.phase).toBe('active');
    expect(after.crisisForces?.[forceId]?.unitIds).toEqual(active.crisisForces![forceId]!.unitIds.filter(id => id !== elephant.id));
    expect(Object.values(after.units).some(unit => unit.type === 'beast_stampede_herd')).toBe(false);
  });

  it('#1830: AI unit attacks pass state to resolveCombat so Handler command and rocket splash hits apply', () => {
    const state = createNewGame('rome', 'rogue-host-ai-combat', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    state.units = Object.fromEntries(Object.entries(state.units).filter(([, unit]) =>
      !mapNeighbors(state.map, city.position).some(position => hexKey(position) === hexKey(unit.position)),
    ));
    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');
    const active = workingStateOf(processRogueElephantHostTurn({ ...warning, turn: warning.turn + 1 }, targetCivId));
    const elephant = Object.values(active.units).find(unit => unit.type === 'rogue_elephant')!;
    const handler = Object.values(active.units).find(unit => unit.type === 'rogue_handler')!;

    // Place an AI rocket_artillery within range 2 of the rogue elephant and mark both elephant & handler visible.
    const aiCivId = Object.keys(active.civilizations).find(id => id !== targetCivId)!;
    const artilleryPos = mapNeighbors(active.map, elephant.position)
      .flatMap(n => mapNeighbors(active.map, n))
      .find(pos =>
        active.map.tiles[hexKey(pos)]
        && active.map.tiles[hexKey(pos)]!.terrain !== 'ocean'
        && hexKey(pos) !== hexKey(elephant.position)
        && hexKey(pos) !== hexKey(handler.position)
        && !Object.values(active.units).some(u => hexKey(u.position) === hexKey(pos)),
      )!;
    const artillery = createUnit('rocket_artillery', aiCivId, artilleryPos, active.idCounters);
    active.units[artillery.id] = artillery;
    owned(active.civilizations, aiCivId).units.push(artillery.id);
    owned(owned(active.civilizations, aiCivId), 'visibility').tiles[hexKey(elephant.position)] = 'visible';
    owned(owned(active.civilizations, aiCivId), 'visibility').tiles[hexKey(handler.position)] = 'visible';
    // Ensure handler is adjacent to elephant so bounded splash can hit it.
    const adjToElephant = mapNeighbors(active.map, elephant.position).find(pos =>
      active.map.tiles[hexKey(pos)]
      && hexKey(pos) !== hexKey(artilleryPos)
      && !Object.values(active.units).some(u => u.id !== handler.id && hexKey(u.position) === hexKey(pos)),
    )!;
    active.units[handler.id] = { ...handler, position: adjToElephant };
    owned(owned(active.civilizations, aiCivId), 'visibility').tiles[hexKey(adjToElephant)] = 'visible';

    const bus = new EventBus();
    const resolvedEvents: CombatResult[] = [];
    bus.on('combat:resolved', payload => { resolvedEvents.push(payload.result); });

    executeAIUnitAttack(active, artillery.id, elephant.id, aiCivId, bus, false);

    expect(resolvedEvents).toHaveLength(1);
    const combat = resolvedEvents[0]!;
    // Defender (rogue elephant near its handler) must receive Handler Command ×1.20.
    expect(combat.modifierFacts?.defender.some(f => f.key === 'rogue-elephant-host:handler-command')).toBe(true);
    // Rocket artillery must populate splashHits on CombatResult (for both state application and notifications).
    expect(combat.splashHits?.length).toBeGreaterThan(0);
  });

  it('scopes handler-death conversion to the broken host herd and ignores eliminated civs in resolveRogueElephantHostOutcome', async () => {
    const { resolveRogueElephantHostOutcome } = await import('@/systems/rogue-elephant-host-system');
    const state = createNewGame('rome', 'rogue-host-scoped-break', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities = { [city.id]: city };
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    state.units = Object.fromEntries(Object.entries(state.units).filter(([, unit]) =>
      !mapNeighbors(state.map, city.position).some(position => hexKey(position) === hexKey(unit.position)),
    ));
    const warning = startRogueElephantHostWarning(state, targetCivId, 'standard');
    const active = workingStateOf(processRogueElephantHostTurn({ ...warning, turn: warning.turn + 1 }, targetCivId));
    const handler = Object.values(active.units).find(unit => unit.type === 'rogue_handler')!;
    const otherElephant = createUnit('rogue_elephant', 'crisis-force', { q: 0, r: 0 }, active.idCounters);
    active.units[otherElephant.id] = otherElephant;

    const converted = breakRogueElephantHostCommand(active, handler.id);
    expect(converted.units[otherElephant.id]?.type).toBe('rogue_elephant');

    const elimState = {
      ...active,
      civilizations: {
        ...active.civilizations,
        [targetCivId]: { ...active.civilizations[targetCivId]!, isEliminated: true },
      },
    };
    expect(resolveRogueElephantHostOutcome(elimState, targetCivId, 'defeated')).toBe(elimState);

    // Zero-health host units must resolve as defeated instead of keeping the host active.
    const forceId = active.rogueElephantHosts![targetCivId]!.forceId!;
    const hostUnitIds = active.crisisForces![forceId]!.unitIds;
    const deadForceState = {
      ...active,
      units: Object.fromEntries(
        Object.entries(active.units).map(([id, unit]) => hostUnitIds.includes(id) ? [id, { ...unit, health: 0 }] : [id, unit]),
      ),
    };
    const defeated = processRogueElephantHostTurn(deadForceState, targetCivId);
    expect(defeated.rogueElephantHosts?.[targetCivId]?.phase).toBe('resolved');
    expect(defeated.rogueElephantHosts?.[targetCivId]?.outcome).toBe('defeated');

    // Eliminated civs do not receive harness expiry gold.
    const { processRecoveredHarnesses, getRogueElephantHostTarget } = await import('@/systems/rogue-elephant-host-system');
    const elimHarnessState = {
      ...defeated,
      turn: defeated.turn + 10,
      civilizations: {
        ...defeated.civilizations,
        [targetCivId]: { ...defeated.civilizations[targetCivId]!, isEliminated: true },
      },
    };
    expect(processRecoveredHarnesses(elimHarnessState, targetCivId)).toBe(elimHarnessState);

    // Air-based and embarked units do not inflate approach defense.
    const approachNeighbors = mapNeighbors(state.map, city.position)
      .filter(pos => {
        const tile = state.map.tiles[hexKey(pos)];
        return tile && tile.terrain !== 'ocean' && tile.terrain !== 'coast' && tile.terrain !== 'mountain';
      })
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)));
    const firstApproach = approachNeighbors[0]!;
    const airDefState = workingStateOf(state);
    airDefState.units['based-plane'] = {
      ...createUnit('warrior', targetCivId, firstApproach, airDefState.idCounters),
      id: 'based-plane',
      airBase: { kind: 'city', cityId: city.id },
    };
    expect(getRogueElephantHostTarget(airDefState, targetCivId)).toEqual({
      kind: 'city-approach',
      cityId: city.id,
      tileKey: hexKey(firstApproach),
    });

    const { getRogueElephantCommandFact } = await import('@/domain/combat/world-actor.queries');
    const { hasActiveRecoveredHarnesses } = await import('@/domain/cities/discount-charges.queries');
    const hostElephant = Object.values(active.units).find(unit => unit.type === 'rogue_elephant' && hostUnitIds.includes(unit.id))!;
    const badHandlerState = {
      ...active,
      units: {
        ...active.units,
        [handler.id]: { ...handler, position: hostElephant.position, health: Number.POSITIVE_INFINITY },
      },
    };
    expect(getRogueElephantCommandFact(badHandlerState, hostElephant.id)).toBeUndefined();
    expect(hasActiveRecoveredHarnesses({ ...defeated, turn: Number.NaN }, targetCivId)).toBe(false);

    const nanDispersalState = {
      ...active,
      rogueElephantHosts: {
        ...active.rogueElephantHosts,
        [targetCivId]: {
          ...active.rogueElephantHosts![targetCivId]!,
          phase: 'dispersing' as const,
          dispersalTurnsRemaining: Number.POSITIVE_INFINITY,
        },
      },
    };
    const resolvedDispersal = processRogueElephantHostTurn(nanDispersalState, targetCivId);
    expect(resolvedDispersal.rogueElephantHosts?.[targetCivId]?.phase).toBe('resolved');

    const { getRogueElephantHostStatusForViewer } = await import('@/systems/rogue-elephant-host-system');
    expect(getRogueElephantHostStatusForViewer(nanDispersalState, targetCivId)?.text).toContain('0 turns');
    expect(getRogueElephantHostStatusForViewer(elimState, targetCivId)).toBeUndefined();
    const deadElephantState = {
      ...active,
      units: {
        ...active.units,
        [hostElephant.id]: { ...hostElephant, health: 0 },
      },
    };
    expect(getRogueElephantCommandFact(deadElephantState, hostElephant.id)).toBeUndefined();
    const nanTurnState = { ...state, turn: Number.NaN };
    expect(startRogueElephantHostWarning(nanTurnState, targetCivId, 'standard')).toBe(nanTurnState);
  });
});

