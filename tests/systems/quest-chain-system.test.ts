import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import type { GameState, Quest } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus, publish } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance, hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { assertNoIllegalBlockingOccupancy } from '../helpers/save-state-invariants';
import { grantTestResourceAccess } from '../helpers/resource-access-fixtures';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import {
  applyQuestGameplayAction,
  minorCivQuestTransitionEvents,
  getMinorCivRelationshipStatus,
  isMinorCivAllianceActive,
  reconcileMinorCivQuestTurn,
} from '@/domain/minor-civs/quest-chain.queries';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function chainState(seed: string, definitionId = 'alexandria') {
  const state = createNewGame(undefined, seed, 'small');
  const minorCivId = fixtureValue(Object.keys(state.minorCivs)[0]);
  const minorCiv = owned(state.minorCivs, fixtureValue(minorCivId));
  minorCiv.definitionId = definitionId;
  minorCiv.chainStatusByCiv = {};
  minorCiv.questCooldownUntilByCiv = {};
  minorCiv.lastNotifiedStatusByCiv = {};
  const city = state.cities[minorCiv.cityId];
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'visible';
  owned(state.civilizations, 'player').gold = 500;
  return { state, minorCivId, minorCiv };
}

function normalGiftQuest(turn: number, reward = 10): Quest {
  return {
    id: 'quest-normal',
    type: 'gift_gold',
    description: 'Gift 25 gold',
    target: { type: 'gift_gold', amount: 25 },
    reward: { relationshipBonus: reward },
    progress: 0,
    status: 'active',
    turnIssued: turn,
    expiresOnTurn: turn + 20,
  };
}

describe('minor-civ quest-chain state machine', () => {
  it('initializes typed quest-chain maps for every placed minor civilization', () => {
    const state = createNewGame(undefined, 'quest-chain-initial-maps', 'small');
    for (const minorCiv of Object.values(state.minorCivs)) {
      expect(minorCiv.chainStatusByCiv).toEqual({});
      expect(minorCiv.questCooldownUntilByCiv).toEqual({});
      expect(minorCiv.lastNotifiedStatusByCiv).toEqual({});
    }
  });

  it('applies the normal reward before evaluating Friendly chain eligibility', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-eligibility');
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = 25;
    fixtureValue(minorCiv).activeQuests.player = normalGiftQuest(state.turn, 10);

    const result = applyQuestGameplayAction(state, {
      type: 'gift_gold', actorCivId: 'player', minorCivId, amount: 25, turn: state.turn,
    });

    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(35);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player).toMatchObject({
      chainId: 'festivals-and-exchange',
      stepIndex: 0,
    });
  });

  it('allows completion on the inclusive expiry turn and expires one turn later', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-expiry');
    fixtureValue(minorCiv).activeQuests.player = { ...normalGiftQuest(state.turn), expiresOnTurn: 20 };

    const valid = reconcileMinorCivQuestTurn(state, fixtureValue(minorCivId), 'player', 20);
    expect(valid.transitions).toHaveLength(0);

    const expired = reconcileMinorCivQuestTurn(state, fixtureValue(minorCivId), 'player', 21);
    expect(expired.transitions[0]?.type).toBe('expired');
    expect(fixtureValue(expired.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(-5);
  });

  it('clears pending after ten retry turns without a relationship penalty', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-pending-timeout');
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = 40;
    fixtureValue(minorCiv).chainStatusByCiv.player = {
      chainId: 'festivals-and-exchange',
      status: 'pending',
      statusTurn: 10,
      pendingStepIndex: 1,
      pendingExpiresOnTurn: 20,
    };

    const result = reconcileMinorCivQuestTurn(state, fixtureValue(minorCivId), 'player', 21);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).chainStatusByCiv.player).toBeUndefined();
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(40);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).questCooldownUntilByCiv.player).toBe(24);
  });

  it('does not extend the pending deadline when each retry remains infeasible', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-pending-fixed-deadline');
    owned(state.civilizations, 'player').gold = -10_000;
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = 40;
    fixtureValue(minorCiv).chainStatusByCiv.player = {
      chainId: 'festivals-and-exchange',
      status: 'pending',
      statusTurn: 10,
      pendingStepIndex: 1,
      pendingExpiresOnTurn: 20,
    };

    let current = workingStateOf(state);
    for (let turn = 11; turn <= 21; turn++) {
      current = workingStateOf(reconcileMinorCivQuestTurn(current, fixtureValue(minorCivId), 'player', turn).state);
    }

    expect(fixtureValue(current.minorCivs[fixtureValue(minorCivId)]).chainStatusByCiv.player).toBeUndefined();
    expect(fixtureValue(current.minorCivs[fixtureValue(minorCivId)]).questCooldownUntilByCiv.player).toBe(24);
  });

  it('floors final relationship, stores alliance, and never rewards twice', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-final-alliance');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('pottery');
    grantTestResourceAccess(state, 'player', ['wine']);
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = 40;
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-final',
      type: 'sponsor_festival',
      description: 'Sponsor the Grand Festival',
      target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true },
      reward: { relationshipBonus: 25 },
      progress: 0,
      status: 'active',
      turnIssued: state.turn,
      expiresOnTurn: state.turn + 20,
      chainId: 'festivals-and-exchange',
      stepIndex: 2,
    };

    const action = { type: 'sponsor_festival', actorCivId: 'player', minorCivId, turn: state.turn } as const;
    const first = applyQuestGameplayAction(state, action);
    const second = applyQuestGameplayAction(first.state, action);

    expect(fixtureValue(first.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(65);
    expect(first.transitions.filter(transition => transition.type === 'allied')).toHaveLength(1);
    expect(second.transitions).toHaveLength(0);
    expect(fixtureValue(second.state.civilizations.player).gold).toBe(fixtureValue(first.state.civilizations.player).gold);
    expect(isMinorCivAllianceActive(first.state, 'player', fixtureValue(minorCivId))).toBe(true);
    expect(getMinorCivRelationshipStatus(first.state, 'player', fixtureValue(minorCivId))).toBe('allied');
    expect(fixtureValue(first.state.minorCivs[fixtureValue(minorCivId)]).lastNotifiedStatusByCiv.player).toBe('allied');
  });

  it('retargets an invalidated chain objective without awarding another actor credit', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-retarget', 'sparta');
    state.barbarianCamps['camp-old'] = {
      id: 'camp-old', position: { ...fixtureValue(state.cities[fixtureValue(minorCiv).cityId]).position }, strength: 5, spawnCooldown: 0,
    };
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-old-camp', type: 'destroy_camp', description: 'Destroy the old camp',
      target: { type: 'destroy_camp', campId: 'camp-old', position: { ...fixtureValue(state.cities[fixtureValue(minorCiv).cityId]).position } }, reward: { relationshipBonus: 15 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      chainId: 'military-assistance', stepIndex: 0,
    };
    delete state.barbarianCamps['camp-old'];

    const result = reconcileMinorCivQuestTurn(state, fixtureValue(minorCivId), 'player', state.turn + 1);

    expect(result.transitions.some(transition => transition.type === 'retargeted' || transition.type === 'pending')).toBe(true);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(0);
  });

  it('does not reveal a camp destruction while the target tile is hidden', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-hidden-camp', 'sparta');
    const position = { ...fixtureValue(state.cities[fixtureValue(minorCiv).cityId]).position };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(position)] = 'fog';
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-hidden-camp', type: 'destroy_camp', description: 'Destroy the hidden camp',
      target: { type: 'destroy_camp', campId: 'camp-hidden', position }, reward: { relationshipBonus: 15 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      chainId: 'military-assistance', stepIndex: 0,
    };

    const result = reconcileMinorCivQuestTurn(state, fixtureValue(minorCivId), 'player', state.turn + 1);

    expect(result.transitions).toEqual([]);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player?.id).toBe('quest-hidden-camp');
  });

  it('clamps expiry relationship penalties at the diplomacy minimum', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-chain-expiry-clamp');
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = -100;
    fixtureValue(minorCiv).activeQuests.player = { ...normalGiftQuest(state.turn), expiresOnTurn: state.turn };

    const result = reconcileMinorCivQuestTurn(state, fixtureValue(minorCivId), 'player', state.turn + 1);

    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(-100);
  });

  it('allows one attributed defeat to satisfy multiple independently matching issuers', () => {
    const state = createNewGame(undefined, 'quest-shared-military-credit', 'small');
    const minorCivIds = Object.keys(state.minorCivs).slice(0, 2);
    expect(minorCivIds).toHaveLength(2);
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    for (const minorCivId of minorCivIds) {
      owned(state.minorCivs, minorCivId).activeQuests.player = {
        id: `quest-${minorCivId}`, type: 'defeat_units', description: 'Defeat the nearby enemy',
        target: { type: 'defeat_units', count: 1, nearPosition: { q: 2, r: 2 }, radius: 4 },
        reward: { relationshipBonus: 10 }, progress: 0, status: 'active',
        turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      };
    }

    const result = applyQuestGameplayAction(state, {
      type: 'unit_defeated', actorCivId: 'player', defeatedOwnerId: 'ai-1',
      unitId: 'enemy-1', position: { q: 3, r: 2 }, turn: state.turn,
    });

    expect(result.transitions.filter(transition => transition.type === 'completed')).toHaveLength(2);
  });
});

function rewardState(seed: string) {
  const { state, minorCivId, minorCiv } = chainState(seed);
  // A clean square of grassland far from everything, holding one player city.
  const center = { q: Math.floor(state.map.width / 2), r: state.map.height - 3 };
  state.barbarianCamps = {};
  for (const unit of Object.values(state.units)) {
    if (hexDistance(unit.position, center) <= 1) throw new Error('fixture tile is not clear');
  }
  for (const coord of [center, ...hexNeighbors(center)]) {
    owned(state, 'map').tiles[hexKey(coord)] = {
      coord, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none',
      owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
  }
  const city = foundCity('player', center, state.map, state.idCounters);
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities = [city.id];
  ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = 0;
  fixtureValue(minorCiv).activeQuests.player = { ...normalGiftQuest(state.turn, 5), reward: { relationshipBonus: 5, freeUnit: 'warrior' } };
  const garrison = createUnit('warrior', 'player', center, state.idCounters);
  state.units[garrison.id] = garrison;
  owned(state.civilizations, 'player').units.push(garrison.id);
  return { state, minorCivId, center, garrisonId: garrison.id };
}

describe('free-unit quest reward placement', () => {
  const reward = (state: GameState, minorCivId: string) => applyQuestGameplayAction(state, {
    type: 'gift_gold', actorCivId: 'player', minorCivId, amount: 25, turn: state.turn,
  }).state;

  const newUnits = (before: GameState, after: GameState) =>
    Object.values(after.units).filter(unit => !before.units[unit.id]);

  it('a science reward that finishes the current tech announces it, as research does', () => {
    const { state, minorCivId } = rewardState('quest-free-unit-norse');
    const quest = fixtureValue(state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player!;
    owned(state.minorCivs, fixtureValue(minorCivId)).activeQuests.player = { ...quest, reward: { relationshipBonus: 5, science: 50 } };
    const techState = owned(owned(state.civilizations, 'player'), 'techState');
    techState.completed = techState.completed.filter(id => id !== 'gathering');
    techState.currentResearch = 'gathering';
    techState.researchProgress = 0;
    const bus = new EventBus();
    const announced: string[] = [];
    bus.on('tech:completed', ({ civId, techId }) => { if (civId === 'player') announced.push(techId); });

    const result = applyQuestGameplayAction(state, {
      type: 'gift_gold', actorCivId: 'player', minorCivId, amount: 25, turn: state.turn,
    });
    publish(bus, minorCivQuestTransitionEvents(result.transitions));

    expect(fixtureValue(result.state.civilizations.player).techState.completed).toContain('gathering');
    expect(announced).toEqual(['gathering']);
  });

  it('a Viking reward warrior carries the raiders\' +1 movement, as a trained one does', () => {
    const { state, minorCivId } = rewardState('quest-free-unit-norse');
    owned(state.civilizations, 'player').civType = 'viking';

    const after = reward(state, fixtureValue(minorCivId));

    const [created] = newUnits(state, after);
    expect(created).toMatchObject({ type: 'warrior', owner: 'player', movementBonus: 1 });
  });

  it('joins its own garrison rather than walking onto water beside the city', () => {
    const { state, minorCivId, center } = rewardState('quest-free-unit-water');
    for (const coord of hexNeighbors(center)) fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).terrain = 'ocean';

    const after = reward(state, fixtureValue(minorCivId));

    const created = newUnits(state, after);
    expect(created.map(unit => [unit.type, unit.owner, unit.position])).toEqual([['warrior', 'player', center]]);
    assertNoIllegalBlockingOccupancy(after);
  });

  it('never shares a tile with a foreign unit or a camp', () => {
    const { state, minorCivId, center, garrisonId } = rewardState('quest-free-unit-foreign');
    // The city centre holds a foreign unit only (its garrison left); the neighbours are a camp,
    // water, and one open plain.
    state.units[garrisonId] = { ...fixtureValue(state.units[garrisonId]), position: { q: 0, r: 0 } };
    const rival = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const visitor = createUnit('warrior', rival, center, state.idCounters);
    state.units[visitor.id] = visitor;
    owned(state.civilizations, rival).units.push(visitor.id);
    const [campTile, ...rest] = hexNeighbors(center);
    state.barbarianCamps = { ...state.barbarianCamps, 'camp-q': { id: 'camp-q', position: fixtureValue(campTile), strength: 1, spawnCooldown: 5 } };
    const open = rest[rest.length - 1];
    for (const coord of rest.slice(0, -1)) fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).terrain = 'ocean';

    const after = reward(state, fixtureValue(minorCivId));

    expect(newUnits(state, after).map(unit => unit.position)).toEqual([open]);
  });

  it('grants nothing when no tile near any city is legal', () => {
    const { state, minorCivId, center, garrisonId } = rewardState('quest-free-unit-none');
    state.units[garrisonId] = { ...fixtureValue(state.units[garrisonId]), position: { q: 0, r: 0 } };
    const rival = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const visitor = createUnit('warrior', rival, center, state.idCounters);
    state.units[visitor.id] = visitor;
    for (const coord of hexNeighbors(center)) fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).terrain = 'ocean';

    const after = reward(state, fixtureValue(minorCivId));

    expect(newUnits(state, after)).toEqual([]);
    expect(fixtureValue(after.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(5);
  });

  it('skips stale foreign cities for free-unit spawns and skips rewards for eliminated civs', () => {
    const { state, minorCivId } = rewardState('quest-free-unit-foreign-city');
    const playerCityId = fixtureValue(state.civilizations.player).cities[0]!;
    owned(state.cities, playerCityId).owner = 'ai-1';

    const afterForeign = reward(state, fixtureValue(minorCivId));
    expect(newUnits(state, afterForeign)).toEqual([]);

    const { state: elimState, minorCivId: elimMcId } = rewardState('quest-elim-reward');
    const relBefore = fixtureValue(elimState.minorCivs[fixtureValue(elimMcId)]).diplomacy.relationships.player ?? 0;
    owned(elimState.civilizations, 'player').isEliminated = true;
    const afterElim = reward(elimState, fixtureValue(elimMcId));
    expect(newUnits(elimState, afterElim)).toEqual([]);
    expect(fixtureValue(afterElim.minorCivs[fixtureValue(elimMcId)]).diplomacy.relationships.player ?? 0).toBe(relBefore);
  });
});

describe('quest transitions copy only the records they write (#1934)', () => {
  function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
    if (!value || typeof value !== 'object' || seen.has(value as object)) return value;
    seen.add(value as object);
    for (const child of Object.values(value as object)) deepFreeze(child, seen);
    return Object.freeze(value);
  }

  /**
   * Runs `run` on a frozen input: a write to any object the input owns throws. Returns the result and how many
   * whole game states were copied with `structuredClone` on the way.
   */
  function onFrozenInput<T>(state: GameState, run: (input: GameState) => T): { result: T; wholeStateCopies: number } {
    const before = structuredClone(state);
    deepFreeze(state);
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      const result = run(state);
      const wholeStateCopies = clone.mock.calls
        .filter(([value]) => !!value && typeof value === 'object' && 'civilizations' in value && 'minorCivs' in value)
        .length;
      assertSimulationEquivalent(state, before, 'the input state');
      return { result, wholeStateCopies };
    } finally {
      clone.mockRestore();
    }
  }

  it('a gift that completes a quest, grants a unit and a tech and opens the chain writes only its own records', () => {
    const { state, minorCivId } = rewardState('quest-copy-gift');
    const minorCiv = owned(state.minorCivs, fixtureValue(minorCivId));
    ownedDiplomacy(minorCiv).relationships.player = 25;
    minorCiv.activeQuests.player = {
      ...normalGiftQuest(state.turn, 10), reward: { relationshipBonus: 10, freeUnit: 'warrior', science: 50 },
    };
    const techState = owned(owned(state.civilizations, 'player'), 'techState');
    techState.completed = techState.completed.filter(id => id !== 'gathering');
    techState.currentResearch = 'gathering';
    techState.researchProgress = 0;
    const unitsBefore = Object.keys(state.units).length;
    const questIdBefore = state.idCounters.nextQuestId;

    const { result, wholeStateCopies } = onFrozenInput(state, input => applyQuestGameplayAction(input, {
      type: 'gift_gold', actorCivId: 'player', minorCivId, amount: 25, turn: input.turn,
    }));

    expect(wholeStateCopies).toBe(0);
    expect(result.transitions.map(transition => transition.type)).toEqual(['completed', 'issued']);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(35);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player).toMatchObject({ chainId: 'festivals-and-exchange', stepIndex: 0 });
    expect(fixtureValue(result.state.civilizations.player).techState.completed).toContain('gathering');
    expect(Object.keys(result.state.units)).toHaveLength(unitsBefore + 1);
    expect(result.state.idCounters.nextQuestId).toBe(questIdBefore + 1);
    // Untouched parts of the world are shared, not copied.
    expect(result.state.map).toBe(state.map);
    expect(result.state.cities).toBe(state.cities);
  });

  it('sanitizes non-finite civ gold when applying a quest gold reward', () => {
    const { state, minorCivId } = rewardState('quest-nan-gold-reward');
    owned(state.civilizations, 'player').gold = Number.NaN;
    const minorCiv = owned(state.minorCivs, fixtureValue(minorCivId));
    minorCiv.activeQuests.player = {
      id: 'quest-defeat', type: 'defeat_units', description: 'Defeat one enemy',
      target: { type: 'defeat_units', count: 1, nearPosition: { q: 2, r: 2 }, radius: 4 },
      reward: { relationshipBonus: 10, gold: 40 }, progress: 0, status: 'active',
      turnIssued: state.turn, expiresOnTurn: state.turn + 20,
    };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];

    const result = applyQuestGameplayAction(state, {
      type: 'unit_defeated', actorCivId: 'player', defeatedOwnerId: 'ai-1',
      unitId: 'enemy-1', position: { q: 3, r: 2 }, turn: state.turn,
    });
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(40);
  });

  it('the final festival stores the alliance without writing to the input', () => {
    const { state, minorCivId, minorCiv } = chainState('quest-copy-alliance');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('pottery');
    grantTestResourceAccess(state, 'player', ['wine']);
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = 40;
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-final', type: 'sponsor_festival', description: 'Sponsor the Grand Festival',
      target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true }, reward: { relationshipBonus: 25 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      chainId: 'festivals-and-exchange', stepIndex: 2,
    };

    const { result, wholeStateCopies } = onFrozenInput(state, input => applyQuestGameplayAction(input, {
      type: 'sponsor_festival', actorCivId: 'player', minorCivId, turn: input.turn,
    }));

    expect(wholeStateCopies).toBe(0);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(65);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).chainStatusByCiv.player?.status).toBe('allied');
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).lastNotifiedStatusByCiv.player).toBe('allied');
  });

  it('progress short of completion writes only the quest', () => {
    const state = createNewGame(undefined, 'quest-copy-progress', 'small');
    const minorCivId = fixtureValue(Object.keys(state.minorCivs)[0]);
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(state.minorCivs, fixtureValue(minorCivId)).activeQuests.player = {
      id: 'quest-defeat', type: 'defeat_units', description: 'Defeat two enemies',
      target: { type: 'defeat_units', count: 2, nearPosition: { q: 2, r: 2 }, radius: 4 },
      reward: { relationshipBonus: 10 }, progress: 0, status: 'active',
      turnIssued: state.turn, expiresOnTurn: state.turn + 20,
    };

    const { result, wholeStateCopies } = onFrozenInput(state, input => applyQuestGameplayAction(input, {
      type: 'unit_defeated', actorCivId: 'player', defeatedOwnerId: 'ai-1',
      unitId: 'enemy-1', position: { q: 3, r: 2 }, turn: input.turn,
    }));

    expect(wholeStateCopies).toBe(0);
    expect(result.transitions.map(transition => transition.type)).toEqual(['progressed']);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player?.progress).toBe(1);
    expect(result.state.units).toBe(state.units);
  });

  it('every turn reconciliation (expiry, retarget, pending, cancel, retry) writes only its own records', () => {
    const expiry = chainState('quest-copy-expiry');
    fixtureValue(expiry.minorCiv).activeQuests.player = { ...normalGiftQuest(expiry.state.turn), expiresOnTurn: 20 };

    const retarget = chainState('quest-copy-retarget', 'sparta');
    const retargetCity = fixtureValue(retarget.state.cities[fixtureValue(retarget.minorCiv).cityId]).position;
    fixtureValue(retarget.minorCiv).activeQuests.player = {
      id: 'quest-old-camp', type: 'destroy_camp', description: 'Destroy the old camp',
      target: { type: 'destroy_camp', campId: 'camp-gone', position: { ...retargetCity } }, reward: { relationshipBonus: 15 },
      progress: 0, status: 'active', turnIssued: retarget.state.turn, expiresOnTurn: retarget.state.turn + 20,
      chainId: 'military-assistance', stepIndex: 0,
    };

    const pendingStatus = {
      chainId: 'festivals-and-exchange', status: 'pending' as const, statusTurn: 10, pendingStepIndex: 1 as const, pendingExpiresOnTurn: 20,
    };
    const cancel = chainState('quest-copy-cancel');
    fixtureValue(cancel.minorCiv).chainStatusByCiv.player = { ...pendingStatus };
    const retry = chainState('quest-copy-retry');
    ownedDiplomacy(fixtureValue(retry.minorCiv)).relationships.player = 40;
    fixtureValue(retry.minorCiv).chainStatusByCiv.player = { ...pendingStatus };

    const cases = [
      { name: 'expiry', fixture: expiry, turn: 21, expected: ['expired'] },
      { name: 'retarget', fixture: retarget, turn: retarget.state.turn + 1, expected: null },
      { name: 'cancel', fixture: cancel, turn: 21, expected: ['cancelled'] },
      { name: 'retry', fixture: retry, turn: 15, expected: ['issued'] },
    ];
    for (const { name, fixture, turn, expected } of cases) {
      const { result, wholeStateCopies } = onFrozenInput(
        fixture.state,
        input => reconcileMinorCivQuestTurn(input, fixtureValue(fixture.minorCivId), 'player', turn),
      );
      expect(wholeStateCopies, name).toBe(0);
      expect(result.transitions.length, name).toBe(1);
      if (expected) expect(result.transitions.map(transition => transition.type), name).toEqual(expected);
      expect(result.state.map, name).toBe(fixture.state.map);
    }
  });

  it('ignores eliminated major civs and destroyed minor civs in quest actions, reconciliation, and alliance queries', async () => {
    const { isMinorCivAllianceActive } = await import('@/domain/minor-civs/quest-chain.queries');
    const { state, minorCivId, minorCiv } = chainState('quest-elim-and-destroyed');
    fixtureValue(minorCiv).activeQuests.player = normalGiftQuest(state.turn, 5);
    fixtureValue(minorCiv).chainStatusByCiv.player = {
      chainId: 'festivals-and-exchange',
      status: 'allied',
      statusTurn: state.turn,
      earnedTurn: state.turn,
    };

    const destroyedMinorState: GameState = {
      ...state,
      minorCivs: {
        ...state.minorCivs,
        [fixtureValue(minorCivId)]: { ...fixtureValue(state.minorCivs[fixtureValue(minorCivId)]), isDestroyed: true },
      },
    };
    const destroyedAction = applyQuestGameplayAction(destroyedMinorState, {
      type: 'gift_gold', actorCivId: 'player', minorCivId: fixtureValue(minorCivId), amount: 25, turn: state.turn,
    });
    expect(destroyedAction.state).toBe(destroyedMinorState);
    expect(destroyedAction.transitions).toEqual([]);
    const destroyedReconcile = reconcileMinorCivQuestTurn(destroyedMinorState, fixtureValue(minorCivId), 'player', state.turn + 30);
    expect(destroyedReconcile.state).toBe(destroyedMinorState);
    expect(destroyedReconcile.transitions).toEqual([]);

    const eliminatedMajorState: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...fixtureValue(state.civilizations.player), isEliminated: true },
      },
    };
    expect(isMinorCivAllianceActive(eliminatedMajorState, fixtureValue(minorCivId), 'player')).toBe(false);
    const elimAction = applyQuestGameplayAction(eliminatedMajorState, {
      type: 'gift_gold', actorCivId: 'player', minorCivId: fixtureValue(minorCivId), amount: 25, turn: state.turn,
    });
    expect(elimAction.state).toBe(eliminatedMajorState);
    expect(elimAction.transitions).toEqual([]);
    const elimReconcile = reconcileMinorCivQuestTurn(eliminatedMajorState, fixtureValue(minorCivId), 'player', state.turn + 30);
    expect(elimReconcile.state).toBe(eliminatedMajorState);
    expect(elimReconcile.transitions).toEqual([]);

    const mc = fixtureValue(state.minorCivs[fixtureValue(minorCivId)]);
    const activeQuest = mc.activeQuests.player;
    if (activeQuest) {
      const nanExpiryState: GameState = {
        ...state,
        minorCivs: {
          ...state.minorCivs,
          [mc.id]: {
            ...mc,
            activeQuests: {
              ...mc.activeQuests,
              player: { ...activeQuest, expiresOnTurn: Number.NaN },
            },
          },
        },
      };
      const reconciled = reconcileMinorCivQuestTurn(nanExpiryState, mc.id, 'player', state.turn);
      expect(reconciled.transitions.some(t => t.type === 'expired')).toBe(true);
    }

    const nanTurn = reconcileMinorCivQuestTurn(state, mc.id, 'player', Number.NaN);
    expect(nanTurn.state).toBe(state);
    expect(nanTurn.transitions).toEqual([]);

    const missingMajor = reconcileMinorCivQuestTurn(state, mc.id, 'missing-civ', state.turn);
    expect(missingMajor.state).toBe(state);
    expect(missingMajor.transitions).toEqual([]);
  });
});
