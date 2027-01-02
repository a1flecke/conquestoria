import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import {
  getHeroicCommandEligibility, spendHeroicCommandCharge, getRallyPreview, issueRally,
  getSeizeTheMomentEligibleUnits, issueSeizeTheMoment,
  getLastStandPreview, issueLastStand, resolveLastStandDefenseBonus,
  getBreachPreview, getBreachTargetCityIds, issueBreach,
} from '@/domain/generals/great-general-abilities.queries';
import { canUnitAttackTarget, getAttackTargets } from '@/domain/combat/attack-targeting.queries';
import { canSpendUnitAction, isUnitAwaitingOrders } from '@/domain/units/order-state.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { healUnit } from '@/domain/units/healing.commands';
import { evaluateUnitUpgrade } from '@/systems/unit-upgrade-system';
import { applyPillageToState } from '@/domain/logistics/pillage.commands';
import { usePropagandistAction } from '@/systems/propagandist-system';
import { applyWorkerAction } from '@/domain/units/worker-actions.commands';
import { canLoadUnitOntoTransport, canUnloadUnitFromTransport } from '@/domain/units/transport.queries';
import { getRestActionAvailability } from '@/domain/units/rest.queries';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState, GeneralCareerEvent, HexCoord, Unit } from '@/core/types';
import { getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { CITY_BREACH_ASSAULT_MULTIPLIER, createCityBreach, isCityBreachedBy } from '@/domain/combat/city-breach.queries';
import { calculateCityAssaultStrengths, expireCityBreaches } from '@/domain/combat/city-siege.queries';
import { previewUnitCityBombardment, resolveUnitCityBombardment } from '@/domain/combat/city-bombardment.commands';
import { describeGeneralAbilityMoment } from '@/domain/generals/great-general-ability.view';
import { chooseGeneralCommandAction, evaluateBreachOpportunity } from '@/engine/ai/ai-general-command';

export function makeGeneral(overrides: Partial<Unit> = {}): Unit {
  return {
    id: 'gen-1',
    type: 'great_general',
    owner: 'player',
    position: { q: 0, r: 0 },
    movementPointsLeft: 3,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
    generalDefinitionId: 'gen_hannibal',
    ...overrides,
  } as Unit;
}

describe('getHeroicCommandEligibility', () => {
  it('is eligible with full charges, no cooldown, and no spawn-turn restriction', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-1' });
    const result = getHeroicCommandEligibility(state, makeGeneral());
    expect(result.eligible).toBe(true);
    expect(result.chargesRemaining).toBe(3);
    expect(result.isFinalCharge).toBe(false);
  });

  it('is ineligible on the General\'s spawn turn (contract §13/§17)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-2' });
    const result = getHeroicCommandEligibility(state, makeGeneral({ generalNoCommandThisTurn: true }));
    expect(result.eligible).toBe(false);
    expect(result.reason).toMatch(/next turn/i);
  });

  it('is ineligible with zero charges remaining', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-3' });
    const result = getHeroicCommandEligibility(state, makeGeneral({ generalCommandChargesUsed: 3 }));
    expect(result.eligible).toBe(false);
    expect(result.chargesRemaining).toBe(0);
  });

  it('is ineligible while on cooldown, and reports turns remaining', () => {
    const state = { ...createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-4' }), turn: 5 };
    const result = getHeroicCommandEligibility(state, makeGeneral({ generalCommandCooldownUntilTurn: 12 }));
    expect(result.eligible).toBe(false);
    expect(result.cooldownTurnsRemaining).toBe(7);
  });

  it('flags the 3rd charge as isFinalCharge (Final Command, contract §21)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-5' });
    const result = getHeroicCommandEligibility(state, makeGeneral({ generalCommandChargesUsed: 2 }));
    expect(result.eligible).toBe(true);
    expect(result.chargesRemaining).toBe(1);
    expect(result.isFinalCharge).toBe(true);
  });
});

describe('spendHeroicCommandCharge', () => {
  it('increments generalCommandChargesUsed and starts the shared cooldown from the definition', () => {
    const state = { ...createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-6' }), turn: 8 };
    state.units['gen-1'] = makeGeneral();
    const result = spendHeroicCommandCharge(state, 'gen-1');
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBe(1);
    expect(fixtureValue(result.units['gen-1']).generalCommandCooldownUntilTurn).toBe(18); // turn 8 + cooldownTurns 10
  });

  it('is a no-op state pass-through when the unit id does not resolve to a General', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-7' });
    const result = spendHeroicCommandCharge(state, 'nonexistent');
    expect(result).toBe(state);
  });

  it('ends the General\'s remaining action/movement (contract §17: "ends General\'s remaining action/movement")', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'abil-8' });
    // A General that has already moved partway and then takes command: the command
    // consumes whatever action/movement it had left, exactly like every other action.
    state.units['gen-1'] = makeGeneral({ hasMoved: true, movementPointsLeft: 1 });
    const result = spendHeroicCommandCharge(state, 'gen-1');
    expect(fixtureValue(result.units['gen-1']).hasActed).toBe(true);
    expect(fixtureValue(result.units['gen-1']).movementPointsLeft).toBe(0);
  });
});

function makeUnit(overrides: Partial<Unit> = {}): Unit {
  return {
    id: 'unit-1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
    movementPointsLeft: 1, health: 40, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    ...overrides,
  } as Unit;
}

describe('getRallyPreview / issueRally', () => {
  function setup(severity: 'grace' | 'degraded' | 'severe' = 'severe', health = 40) {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'rally-1' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = makeUnit({
      health,
      landSupply: { state: severity, hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    return state;
  }

  it('previews the stage transition: severe -> degraded', () => {
    const preview = getRallyPreview(setup('severe'), 'gen-1');
    expect(preview.targets).toHaveLength(1);
    expect(fixtureValue(preview.targets[0]).stageBefore).toBe('severe');
    expect(fixtureValue(preview.targets[0]).stageAfter).toBe('degraded');
  });

  it('previews the stage transition: degraded -> grace', () => {
    const preview = getRallyPreview(setup('degraded'), 'gen-1');
    expect(fixtureValue(preview.targets[0]).stageAfter).toBe('grace');
  });

  it('grace does not reduce further (contract §18: "no extra stage reduction")', () => {
    const preview = getRallyPreview(setup('grace'), 'gen-1');
    expect(fixtureValue(preview.targets[0]).stageAfter).toBe('grace');
  });

  it('restores bounded HP up to 100, never above', () => {
    const preview = getRallyPreview(setup('severe', 90), 'gen-1');
    expect(fixtureValue(preview.targets[0]).healthAfter).toBe(100);
    expect(fixtureValue(preview.targets[0]).healthAfter).toBeLessThanOrEqual(100);
  });

  it('does NOT set Full Supply (contract §18: "Rally does not make units Full Supply")', () => {
    const state = setup('severe');
    const result = issueRally(state, 'gen-1');
    expect(fixtureValue(result.units['unit-1']).landSupply!.state).not.toBe('full');
    expect(fixtureValue(result.units['unit-1']).landSupply!.state).toBe('degraded');
  });

  it('sets rallyProtectedThisRound on every targeted unit', () => {
    const result = issueRally(setup('severe'), 'gen-1');
    expect(fixtureValue(result.units['unit-1']).rallyProtectedThisRound).toBe(true);
  });

  it('spends exactly one charge and starts the shared cooldown', () => {
    const state = { ...setup('severe'), turn: 3 };
    const result = issueRally(state, 'gen-1');
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBe(1);
    expect(fixtureValue(result.units['gen-1']).generalCommandCooldownUntilTurn).toBe(13);
  });

  it('is a no-op when the General is ineligible (e.g. on cooldown)', () => {
    const state = setup('severe');
    state.units['gen-1'] = { ...fixtureValue(state.units['gen-1']), generalCommandCooldownUntilTurn: 999 };
    const result = issueRally(state, 'gen-1');
    expect(result).toBe(state);
  });

  it('does NOT spend a charge when there are zero eligible targets (review fix: never waste a lifetime charge on a no-op)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'rally-4' });
    state.units['gen-1'] = makeGeneral(); // no other units in range at all
    owned(state.civilizations, 'player').units = ['gen-1'];
    const result = issueRally(state, 'gen-1');
    expect(result).toBe(state);
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBeUndefined();
  });

  it('excludes full-supply and stable-unsupported units from targeting', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'rally-2' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = makeUnit({ landSupply: { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 } });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    expect(getRallyPreview(state, 'gen-1').targets).toHaveLength(0);
  });

  it('prioritizes by missing HP and stage severity, capped at commandCapacity', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'rally-3' });
    state.units['gen-1'] = makeGeneral(); // V1 commandCapacity = 3
    for (let i = 1; i <= 4; i++) {
      state.units[`unit-${i}`] = makeUnit({
        id: `unit-${i}`, health: 100 - i * 10,
        landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
      });
    }
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1', 'unit-2', 'unit-3', 'unit-4'];
    const preview = getRallyPreview(state, 'gen-1');
    expect(preview.targets).toHaveLength(3);
    // unit-4 has the most missing HP (60) -- must be included over unit-1 (least missing HP, 90)
    expect(preview.targets.map(t => t.unitId)).toContain('unit-4');
    expect(preview.targets.map(t => t.unitId)).not.toContain('unit-1');
  });
});

describe('issuing a heroic command ends the General\'s own remaining action/movement (contract §17)', () => {
  // Movement legality never re-reads hasActed (the resolver, the range preview and the
  // selected-unit highlights all gate on movementPointsLeft alone), so §17's "ends
  // General's remaining action/movement" must be written by the issuance itself —
  // through spendHeroicCommandCharge, the one layer every issue* executor already
  // flows through. These regressions pin the live consequence: a General that has
  // moved partway and then commanded cannot spend its leftover movement afterward.
  const ENTERABLE_TERRAINS = new Set(['grassland', 'plains', 'desert', 'tundra', 'forest', 'jungle', 'hills']);

  function findEnterableAdjacentPair(state: GameState): { from: HexCoord; to: HexCoord } {
    for (const tile of Object.values(state.map.tiles)) {
      if (!ENTERABLE_TERRAINS.has(tile.terrain)) continue;
      for (const neighbor of hexNeighbors(tile.coord)) {
        const neighborTile = state.map.tiles[hexKey(neighbor)];
        if (neighborTile && ENTERABLE_TERRAINS.has(neighborTile.terrain)) {
          return { from: tile.coord, to: neighbor };
        }
      }
    }
    throw new Error('fixture map has no adjacent enterable land pair');
  }

  it('a General that moved partway and then issued Rally cannot spend its leftover movement', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'rally-17' });
    const pair = findEnterableAdjacentPair(state);
    state.units['gen-1'] = makeGeneral({ position: pair.from, hasMoved: true, movementPointsLeft: 1 });
    state.units['unit-1'] = makeUnit({
      id: 'unit-1', position: pair.to,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];

    // Fixture precondition: the leftover move is otherwise legal before the command —
    // the exploit is exactly that it stays legal after issuing one.
    const before = resolveUnitMoveIntent(state, 'gen-1', pair.to, { actor: 'player', civId: 'player' });
    expect(before.ok).toBe(true);

    const after = issueRally(state, 'gen-1');
    expect(fixtureValue(after.units['unit-1']).landSupply!.state).toBe('degraded'); // the ability itself resolved

    expect(fixtureValue(after.units['gen-1']).hasActed).toBe(true);
    expect(fixtureValue(after.units['gen-1']).movementPointsLeft).toBe(0);
    expect(getMovementRangeDetails(after, 'gen-1').reachable).toHaveLength(0);
    const moved = resolveUnitMoveIntent(after, 'gen-1', pair.to, { actor: 'player', civId: 'player' });
    expect(moved.ok).toBe(false);
  });

  it('a General that issued Rally is no longer awaiting orders at end of turn', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'rally-18' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = makeUnit({
      id: 'unit-1', position: { q: 1, r: 0 },
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];

    expect(isUnitAwaitingOrders(state.units['gen-1'])).toBe(true); // fixture precondition
    const after = issueRally(state, 'gen-1');
    // The command ended the General's turn, so the end-of-turn "unmoved units" prompt
    // must not list a General that has already commanded.
    expect(isUnitAwaitingOrders(fixtureValue(after.units['gen-1']))).toBe(false);
  });
});

describe('getSeizeTheMomentEligibleUnits / issueSeizeTheMoment', () => {
  function setup() {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'seize-1' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = makeUnit({ id: 'unit-1', position: { q: 1, r: 0 }, hasActed: true, hasMoved: true, movementPointsLeft: 0 });
    state.units['unit-2'] = makeUnit({ id: 'unit-2', position: { q: 1, r: 1 }, hasActed: false, hasMoved: false, movementPointsLeft: 2 });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1', 'unit-2'];
    return state;
  }

  it('lists only units that have already acted this turn (contract §19: "must have already used normal action")', () => {
    const { eligible } = getSeizeTheMomentEligibleUnits(setup(), 'gen-1');
    expect(eligible.map(e => e.unitId)).toEqual(['unit-1']);
  });

  it('labels each eligible unit with its real display name and HP, not the raw internal type string (review fix)', () => {
    const { eligible } = getSeizeTheMomentEligibleUnits(setup(), 'gen-1');
    expect(fixtureValue(eligible[0]).label).not.toBe('warrior'); // not the bare UnitType string
    expect(fixtureValue(eligible[0]).label).toMatch(/warrior/i); // UNIT_DEFINITIONS.warrior.name contains "Warrior"
    expect(fixtureValue(eligible[0]).label).toContain('HP');
  });

  it('grants the Moment without resetting hasActed — the grant is a typed budget, not a fresh action (#1807)', () => {
    const result = issueSeizeTheMoment(setup(), 'gen-1', ['unit-1']);
    const granted = result.units['unit-1']!;
    // The unit stays "acted": every movement-free executor (upgrade, pillage,
    // propagandist, spy commands, worker, load/unload, fortify, rest) keeps refusing it
    // through its own !hasActed gate, so the #1807 absorptions close by omission.
    expect(granted.hasActed).toBe(true);
    // The budget: one bounded movement point funding §19's "reposition, or make another
    // legal attack", gated by the per-turn marker (unspent at issuance).
    expect(granted.movementPointsLeft).toBe(1); // SEIZE_GRANT_MOVEMENT_POINTS
    expect(granted.seizeGrantedBy).toMatchObject({ generalDefinitionId: 'gen_hannibal', turn: result.turn });
    expect(granted.seizeGrantedBy!.spent).toBeUndefined();
  });

  it('keeps hasMoved set (contract §19: only hasActed is cleared — a bounded extra action, not a reset)', () => {
    const result = issueSeizeTheMoment(setup(), 'gen-1', ['unit-1']);
    // unit-1 had moved before being seized; Seize grants one more attack, never a
    // movement/turn reset, so the round-end "did this unit act" flags must stay honest.
    expect(fixtureValue(result.units['unit-1']).hasMoved).toBe(true);
  });

  it('the granted budget funds the advertised attack with hasActed still set (#1807)', () => {
    const state = setup();
    state.units['enemy-1'] = makeUnit({ id: 'enemy-1', owner: 'ai-1', position: { q: 2, r: 0 } });
    state.civilizations['ai-1'] = {
      ...state.civilizations['ai-1']!,
      units: ['enemy-1'],
      diplomacy: { ...state.civilizations['ai-1']!.diplomacy, atWarWith: ['player'] },
    };
    owned(state.civilizations, 'player').diplomacy = draftOf({ ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] });

    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    const attacker = result.units['unit-1']!;

    // The gate and the highlight layer agree: the granted action is offered and executes.
    expect(canSpendUnitAction(attacker, result.turn)).toBe(true);
    expect(canUnitAttackTarget(result, attacker, { q: 2, r: 0 })).toMatchObject({ ok: true });
    expect(getAttackTargets(result, attacker).map(target => target.coord)).toContainEqual({ q: 2, r: 0 });
    // The budget is bounded: exactly the granted point, never the unit's full allowance.
    expect(attacker.movementPointsLeft).toBe(1);
    expect(attacker.movementPointsLeft).toBeLessThan(UNIT_DEFINITIONS.warrior.movementPoints);
  });

  it('a unit that fought through its grant collects no idle round-end heal (the #1796 rule extended to the grant)', () => {
    const state = setup();
    state.units['unit-1'] = makeUnit({ id: 'unit-1', position: { q: 1, r: 0 }, health: 40 });
    const seized = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    // Exactly what the granted attack leaves behind: acted, moved, budget spent — and
    // the round-end recovery gates must see all of it.
    const fought = seized.units['unit-1']!;
    const afterFight: Unit = { ...fought, hasMoved: true, movementPointsLeft: 0 };
    expect(healUnit(afterFight, false, false).health).toBe(40);
  });

  it('supersedes a rest commitment, so a unit that rests and then uses the granted action does not also collect the rest heal', () => {
    const state = setup();
    // Rest spends the action and the movement but leaves hasMoved false; this unit was
    // eligible for Seize precisely because it had rested.
    state.units['unit-1'] = makeUnit({
      id: 'unit-1', position: { q: 1, r: 0 }, health: 40,
      hasActed: true, hasMoved: false, movementPointsLeft: 0, isResting: true,
    });

    const seized = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    const restored = seized.units['unit-1']!;

    expect(restored.isResting).toBe(false);
    // The round-end heal loop prefers `isResting` (+15) over everything else outside a
    // city. A seized unit has been told to act again, so that commitment is over: after
    // it uses the granted action it must not be paid the rest heal as well.
    const acted: GameState = {
      ...seized,
      units: { ...seized.units, 'unit-1': { ...restored, hasActed: true, movementPointsLeft: 0 } },
    };
    const healed = healUnit(acted.units['unit-1']!, false, false);
    expect(healed.health).toBe(40);
  });

  it('a seized unit whose granted budget is spent cannot attack again without another Seize', () => {
    const state = setup();
    state.units['enemy-1'] = makeUnit({ id: 'enemy-1', owner: 'ai-1', position: { q: 2, r: 0 } });
    state.civilizations['ai-1'] = {
      ...state.civilizations['ai-1']!,
      units: ['enemy-1'],
      diplomacy: { ...state.civilizations['ai-1']!.diplomacy, atWarWith: ['player'] },
    };
    owned(state.civilizations, 'player').diplomacy = draftOf({ ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] });

    const seized = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    // Exactly what applyCombatOutcomeToState writes after the granted attack resolves:
    // the granted budget is spent with it, so the same grant cannot fund a second attack.
    const spent: GameState = {
      ...seized,
      units: { ...seized.units, 'unit-1': { ...seized.units['unit-1']!, hasActed: true, hasMoved: true, movementPointsLeft: 0 } },
    };
    expect(canUnitAttackTarget(spent, spent.units['unit-1'], { q: 2, r: 0 })).toMatchObject({ ok: false, reason: 'no-action-points' });
  });

  it('leaves an unselected eligible unit untouched', () => {
    const result = issueSeizeTheMoment(setup(), 'gen-1', ['unit-1']);
    expect(fixtureValue(result.units['unit-2']).hasActed).toBe(false); // was already false, unchanged
    expect(fixtureValue(result.units['unit-2']).hasMoved).toBe(false);
  });

  it('ignores a selected id that is not actually eligible, and does not spend a charge if that leaves zero valid activations', () => {
    const state = setup();
    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-2']); // unit-2 has NOT acted -- ineligible, so toActivate ends up empty
    expect(fixtureValue(result.units['unit-2']).hasActed).toBe(false); // unchanged from its already-false starting value
    expect(result).toBe(state); // review fix: no valid activation -> no charge spent
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBeUndefined();
  });

  it('spends exactly one charge regardless of how many units were selected', () => {
    const state = { ...setup(), turn: 2 };
    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBe(1);
  });

  it('ends the issuing General\'s own remaining action/movement (contract §17)', () => {
    const state = setup();
    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    // Seize refreshes its targets, never its General: the command consumes whatever
    // action/movement the issuing General still had, like every heroic command.
    expect(fixtureValue(result.units['gen-1']).hasActed).toBe(true);
    expect(fixtureValue(result.units['gen-1']).movementPointsLeft).toBe(0);
  });

  it('does NOT spend a charge when confirmed with an empty selection', () => {
    const state = setup();
    const result = issueSeizeTheMoment(state, 'gen-1', []);
    expect(result).toBe(state); // referential no-op
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBeUndefined();
  });

  it('caps eligible-unit selection at commandCapacity when previewing', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'seize-2' });
    state.units['gen-1'] = makeGeneral(); // V1 commandCapacity = 3
    for (let i = 1; i <= 4; i++) {
      state.units[`unit-${i}`] = makeUnit({ id: `unit-${i}`, position: { q: 1, r: 0 }, hasActed: true });
    }
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1', 'unit-2', 'unit-3', 'unit-4'];
    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-1', 'unit-2', 'unit-3', 'unit-4']);
    // #1807: a grant is a typed marker write, so count the granted units by the marker,
    // not by hasActed (which the grant no longer clears).
    const grantedCount = ['unit-1', 'unit-2', 'unit-3', 'unit-4']
      .filter(id => fixtureValue(result.units[id]).seizeGrantedBy?.turn === result.turn).length;
    expect(grantedCount).toBe(3);
  });

  it('drops air-domain and route-committed units from the pool — a grant they cannot spend is never offered (#1807)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'seize-3' });
    state.units['gen-1'] = makeGeneral();
    state.units['air-1'] = { ...makeUnit({ id: 'air-1', position: { q: 1, r: 0 }, hasActed: true }), type: 'biplane' };
    state.units['trader-1'] = makeUnit({ id: 'trader-1', position: { q: 1, r: 0 }, hasActed: true, committedToRouteId: 'route-1', movementPointsLeft: 1 });
    state.units['unit-1'] = makeUnit({ id: 'unit-1', position: { q: 1, r: 0 }, hasActed: true });
    owned(state.civilizations, 'player').units = ['gen-1', 'air-1', 'trader-1', 'unit-1'];

    const { eligible } = getSeizeTheMomentEligibleUnits(state, 'gen-1');
    expect(eligible.map(e => e.unitId)).toEqual(['unit-1']);
  });

  it('marks a candidate with a target in spendable range as spendable (#1807 wasted-charge guard)', () => {
    const state = setup();
    state.units['enemy-1'] = makeUnit({ id: 'enemy-1', owner: 'ai-1', position: { q: 2, r: 0 } });
    state.civilizations['ai-1'] = {
      ...state.civilizations['ai-1']!,
      units: ['enemy-1'],
      diplomacy: { ...state.civilizations['ai-1']!.diplomacy, atWarWith: ['player'] },
    };
    owned(state.civilizations, 'player').diplomacy = draftOf({ ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] });

    const { eligible } = getSeizeTheMomentEligibleUnits(state, 'gen-1');
    expect(eligible.find(e => e.unitId === 'unit-1')!.spendable).toBe(true);
  });

  it('marks a candidate that can spend nothing as unspendable with a reason, and refuses to burn the charge on it (#1807 wasted-charge guard)', () => {
    const state = setup();
    // Aboard a transport, with no attack target in range: cargo never walks and there is
    // nothing to attack, so the grant would buy nothing.
    state.units['ship-1'] = { ...makeUnit({ id: 'ship-1', position: { q: 1, r: 0 } }), type: 'transport' };
    state.units['unit-1'] = makeUnit({ id: 'unit-1', hasActed: true, transportId: 'ship-1' });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1', 'ship-1'];

    const pool = getSeizeTheMomentEligibleUnits(state, 'gen-1');
    expect(pool.eligible.map(e => e.unitId)).toEqual(['unit-1']);
    expect(fixtureValue(pool.eligible[0]).spendable).toBe(false);
    expect(fixtureValue(pool.eligible[0]).reason).toBe('No target or open tile in reach.');

    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    expect(result).toBe(state); // nothing spendable -> no charge spent
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBeUndefined();
  });

  it('#1807 — a granted unit is refused by every movement-free executor, in one table (closed by omission: the grant never clears hasActed)', () => {
    // The unit exactly as the grant leaves it: acted, one granted point, live marker.
    function grantedUnitState(seed: string, unit: Unit): WorkingState {
      const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed });
      state.units['unit-1'] = {
        ...unit,
        id: 'unit-1',
        hasActed: true,
        movementPointsLeft: 1,
        seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
      };
      owned(state.civilizations, 'player').units = ['unit-1'];
      return state;
    }
    const warriorAt = (position: { q: number; r: number }) =>
      makeUnit({ id: 'unit-1', position, hasActed: true, hasMoved: true, movementPointsLeft: 0 });

    type RowKind = 'missing-list' | 'ok-result' | 'rest-availability';
    const cases: Array<{ label: string; kind: RowKind; refusal: () => unknown }> = [
      {
        label: 'upgrade (the #1807 issue\'s first absorption)',
        kind: 'missing-list',
        refusal: () => {
          const state = grantedUnitState('abs-upgrade', warriorAt({ q: 1, r: 0 }));
          return evaluateUnitUpgrade(state, 'unit-1', 'spearman').missing;
        },
      },
      {
        label: 'pillage (the #1807 issue\'s heal+gold double dip)',
        kind: 'ok-result',
        refusal: () => {
          const state = grantedUnitState('abs-pillage', warriorAt({ q: 1, r: 0 }));
          const key = hexKey({ q: 1, r: 0 });
          owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), hasRoad: true, owner: 'ai-1' };
          return applyPillageToState(state, 'unit-1');
        },
      },
      {
        label: 'propagandist Rally/Undermine (the #1807 issue\'s double civic action)',
        kind: 'ok-result',
        refusal: () => {
          const state = grantedUnitState('abs-propagandist', {
            ...warriorAt({ q: 1, r: 0 }), type: 'propagandist',
          });
          state.cities['own-city'] = {
            ...fixtureValue(state.cities[Object.keys(state.cities)[0]!]),
            id: 'own-city', name: 'Own City', owner: 'player', position: { q: 2, r: 0 },
          };
          return usePropagandistAction(state, 'unit-1', 'rally', 'own-city');
        },
      },
      {
        label: 'worker action',
        kind: 'ok-result',
        refusal: () => {
          const state = grantedUnitState('abs-worker', { ...warriorAt({ q: 1, r: 0 }), type: 'worker' });
          return applyWorkerAction(state, 'unit-1', 'farm');
        },
      },
      {
        label: 'transport load',
        kind: 'ok-result',
        refusal: () => {
          const state = grantedUnitState('abs-load', warriorAt({ q: 1, r: 0 }));
          state.units['ship-1'] = { ...makeUnit({ id: 'ship-1', position: { q: 0, r: 0 } }), type: 'transport' };
          owned(state.civilizations, 'player').units = ['unit-1', 'ship-1'];
          return canLoadUnitOntoTransport(state, 'unit-1', 'ship-1');
        },
      },
      {
        label: 'transport unload (the civilian logistics action — only the granted assault opens)',
        kind: 'ok-result',
        refusal: () => {
          const state = grantedUnitState('abs-unload', warriorAt({ q: 1, r: 0 }));
          state.units['unit-1'] = {
            ...state.units['unit-1']!,
            transportId: 'ship-1',
            position: { q: 0, r: 0 },
          };
          state.units['ship-1'] = {
            ...makeUnit({ id: 'ship-1', position: { q: 0, r: 0 } }),
            type: 'transport',
            cargoUnitIds: ['unit-1'],
          };
          owned(state.civilizations, 'player').units = ['unit-1', 'ship-1'];
          return canUnloadUnitFromTransport(state, 'ship-1', 'unit-1', { q: 1, r: 0 });
        },
      },
      {
        label: 'rest (the #1796-restored supply-gated panel action)',
        kind: 'rest-availability',
        refusal: () => {
          const state = grantedUnitState('abs-rest', {
            ...warriorAt({ q: 1, r: 0 }), health: 40,
            landSupply: { state: 'grace', hostileUnsupportedTurns: 2, suppliedTurnsSinceRecovery: 0 },
          });
          return getRestActionAvailability(state.units['unit-1']!);
        },
      },
    ];

    for (const { label, kind, refusal } of cases) {
      const outcome = refusal();
      // Every movement-free executor keeps its own !hasActed gate, which the grant
      // never clears — each row must refuse, and the table proves it at once.
      if (kind === 'missing-list') {
        expect(outcome, label).toContainEqual({ kind: 'action-already-spent' });
      } else if (kind === 'rest-availability') {
        expect((outcome as ReturnType<typeof getRestActionAvailability>).available, label).toBe(false);
      } else {
        expect((outcome as { ok: boolean }).ok, label).toBe(false);
      }
    }
  });
});

describe('getLastStandPreview / issueLastStand', () => {
  function setup() {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'ls-1' });
    state.units['gen-1'] = makeGeneral(); // position { q:0, r:0 }, V1 commandRange=2, commandCapacity=3
    state.units['unit-1'] = makeUnit({ id: 'unit-1', position: { q: 1, r: 0 } }); // in the target area
    state.units['worker-1'] = { ...makeUnit({ id: 'worker-1', position: { q: 1, r: 0 } }), type: 'worker' }; // civilian -- must be excluded
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1', 'worker-1'];
    return state;
  }

  it('rejects a missing center even when a neighbor could hold', () => {
    const state = setup();
    delete owned(state, 'map').tiles['1,1'];
    expect(getLastStandPreview(state, 'gen-1', { q: 1, r: 1 }).targets).toEqual([]);
    expect(issueLastStand(state, 'gen-1', { q: 1, r: 1 }) === state).toBe(true);
  });

  it('does not protect a former ally left in the roster', () => {
    const state = setup();
    owned(state.units, 'unit-1').owner = 'ai-1';
    expect(getLastStandPreview(state, 'gen-1', { q: 1, r: 0 }).targets).toEqual([]);
  });

  it('rejects a target hex outside commandRange', () => {
    const state = setup();
    const preview = getLastStandPreview(state, 'gen-1', { q: 10, r: 10 });
    expect(preview.targets).toHaveLength(0);
  });

  it('includes combat units in the target area but excludes civilians', () => {
    const state = setup();
    const preview = getLastStandPreview(state, 'gen-1', { q: 1, r: 0 });
    const ids = preview.targets.map(t => t.unitId);
    expect(ids).toContain('unit-1');
    expect(ids).not.toContain('worker-1');
    expect(preview.area.every(coord => Boolean(state.map.tiles[`${coord.q},${coord.r}`]))).toBe(true);
  });

  it('caps affected units at commandCapacity', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'ls-2' });
    state.units['gen-1'] = makeGeneral();
    for (let i = 1; i <= 4; i++) {
      state.units[`unit-${i}`] = makeUnit({ id: `unit-${i}`, position: { q: 1, r: 0 } });
    }
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1', 'unit-2', 'unit-3', 'unit-4'];
    const preview = getLastStandPreview(state, 'gen-1', { q: 1, r: 0 });
    expect(preview.targets).toHaveLength(3);
  });

  it('issuing sets lastStandHold on every affected unit, sharing one formationId', () => {
    const result = issueLastStand(setup(), 'gen-1', { q: 1, r: 0 });
    const hold = fixtureValue(result.units['unit-1']).lastStandHold;
    expect(hold!.formationId).toMatch(/\S/);
    expect(hold!.defenseBonusMultiplier).toBeGreaterThan(1);
  });

  it('spends exactly one charge on issuance', () => {
    const state = { ...setup(), turn: 4 };
    const result = issueLastStand(state, 'gen-1', { q: 1, r: 0 });
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBe(1);
  });

  it('persists even conceptually after the General dies -- issuance does not reference the General again', () => {
    const state = { ...setup(), turn: 4 };
    const result = issueLastStand(state, 'gen-1', { q: 1, r: 0 });
    const withoutGeneral = { ...result, units: { ...result.units } };
    delete withoutGeneral.units['gen-1'];
    // resolveLastStandDefenseBonus reads only the unit's own lastStandHold, never the General
    expect(resolveLastStandDefenseBonus(fixtureValue(withoutGeneral.units['unit-1']), withoutGeneral.turn).multiplier).toBeGreaterThan(1);
  });

  it('does NOT spend a charge when there are zero eligible targets in the area', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'ls-3' });
    state.units['gen-1'] = makeGeneral();
    owned(state.civilizations, 'player').units = ['gen-1'];
    const result = issueLastStand(state, 'gen-1', { q: 1, r: 0 });
    expect(result).toBe(state);
    expect(fixtureValue(result.units['gen-1']).generalCommandChargesUsed).toBeUndefined();
  });
});

describe('#888 — a generated-identity General is mechanically identical to an authored one', () => {
  const generatedId = 'generated:rome:3:abcd1234';
  function stateWithGeneratedGeneral(seed: string) {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed });
    state.generatedGenerals = {
      [generatedId]: {
        id: generatedId,
        name: 'Marcus Valerius, the Steadfast',
        civTypeEligibility: ['rome'],
        era: 3,
        descriptor: 'Legatus. A Roman field commander, risen through the ranks of the host.',
        portraitIcon: '🦅',
        origin: 'generated',
        commandRange: 2,
        commandCapacity: 3,
        abilityIds: ['rally', 'seize_the_moment', 'last_stand'],
        maxCommandCharges: 3,
        cooldownTurns: 10,
      },
    };
    return state;
  }

  it('heroic command eligibility resolves through the registry (charges, final-charge flag)', () => {
    const state = stateWithGeneratedGeneral('gen888-elig');
    const eligible = getHeroicCommandEligibility(state, makeGeneral({ generalDefinitionId: generatedId }));
    expect(eligible.eligible).toBe(true);
    expect(eligible.chargesRemaining).toBe(3);
    const final = getHeroicCommandEligibility(state, makeGeneral({ generalDefinitionId: generatedId, generalCommandChargesUsed: 2 }));
    expect(final.isFinalCharge).toBe(true);
  });

  it('Rally / Seize / Last Stand all issue and spend a charge exactly as for an authored General', () => {
    // Rally
    let state = stateWithGeneratedGeneral('gen888-rally');
    state.units['gen-1'] = makeGeneral({ generalDefinitionId: generatedId });
    state.units['unit-1'] = makeUnit({
      id: 'unit-1', position: { q: 1, r: 0 },
      landSupply: { state: 'severe', hostileUnsupportedTurns: 6, suppliedTurnsSinceRecovery: 0 },
    });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    const rallyPreview = getRallyPreview(state, 'gen-1');
    expect(rallyPreview.eligibility.eligible).toBe(true);
    expect(rallyPreview.targets.length).toBeGreaterThan(0);
    const rallied = issueRally(state, 'gen-1');
    expect(fixtureValue(rallied.units['gen-1']).generalCommandChargesUsed).toBe(1);

    // Seize the Moment
    state = stateWithGeneratedGeneral('gen888-seize');
    state.units['gen-1'] = makeGeneral({ generalDefinitionId: generatedId });
    state.units['unit-1'] = makeUnit({ id: 'unit-1', position: { q: 1, r: 0 }, hasActed: true, hasMoved: true, movementPointsLeft: 0 });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    const { eligibility: seizeElig, eligible } = getSeizeTheMomentEligibleUnits(state, 'gen-1');
    expect(seizeElig.eligible).toBe(true);
    expect(eligible.length).toBeGreaterThan(0);
    const seized = issueSeizeTheMoment(state, 'gen-1', [eligible[0]!.unitId]);
    expect(fixtureValue(seized.units['gen-1']).generalCommandChargesUsed).toBe(1);

    // Last Stand
    state = stateWithGeneratedGeneral('gen888-laststand');
    state.units['gen-1'] = makeGeneral({ generalDefinitionId: generatedId });
    state.units['unit-1'] = makeUnit({ id: 'unit-1', type: 'warrior', position: { q: 1, r: 0 } });
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    const lsPreview = getLastStandPreview(state, 'gen-1', { q: 1, r: 0 });
    expect(lsPreview.eligibility.eligible).toBe(true);
    const held = issueLastStand(state, 'gen-1', { q: 1, r: 0 });
    expect(fixtureValue(held.units['gen-1']).generalCommandChargesUsed).toBe(1);
  });

  it('a General whose id is missing from the registry degrades safely (ineligible, no throw)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'gen888-missing' });
    const result = getHeroicCommandEligibility(state, makeGeneral({ generalDefinitionId: 'generated:rome:3:missing00' }));
    expect(result.eligible).toBe(false);
    expect(result.chargesRemaining).toBe(0);
  });
});

describe('resolveLastStandDefenseBonus', () => {
  it('returns multiplier 1 for a unit with no lastStandHold', () => {
    expect(resolveLastStandDefenseBonus(makeUnit(), 5).multiplier).toBe(1);
  });

  it('returns the bonus multiplier while unexpired', () => {
    const unit = makeUnit({ lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 10 } });
    const result = resolveLastStandDefenseBonus(unit, 8);
    expect(result.multiplier).toBe(1.15);
    expect(result.label).toBe('Last Stand +15%');
  });

  it('returns multiplier 1 once expired', () => {
    const unit = makeUnit({ lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 10 } });
    expect(resolveLastStandDefenseBonus(unit, 11).multiplier).toBe(1);
  });
});

// ===========================================================================
// #885 — per-specialty ability magnitudes
// ===========================================================================

const G = (overrides = {}) => createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 's885', ...overrides });

describe('#885 specialty-resolved command stats / charges / cooldown', () => {
  it('a Tireless (endurance) General has 4 charges remaining at full', () => {
    const r = getHeroicCommandEligibility(G(), makeGeneral({ generalDefinitionId: 'gen_shaka' }));
    expect(r.chargesRemaining).toBe(4);
    expect(r.isFinalCharge).toBe(false);
  });

  it('a Tireless General is on its final charge only at used=3', () => {
    const r = getHeroicCommandEligibility(G(), makeGeneral({ generalDefinitionId: 'gen_shaka', generalCommandChargesUsed: 3 }));
    expect(r.eligible).toBe(true);
    expect(r.isFinalCharge).toBe(true);
  });

  it('a Bold (initiative) General starts a 7-turn cooldown when it spends a charge', () => {
    const state = { ...G(), turn: 8 };
    state.units['gen-1'] = makeGeneral({ generalDefinitionId: 'gen_caesar' });
    const after = spendHeroicCommandCharge(state, 'gen-1');
    expect(after.units['gen-1']!.generalCommandCooldownUntilTurn).toBe(15); // 8 + 7
  });

  it('a Supply Master (logistician) General starts a 13-turn cooldown', () => {
    const state = { ...G(), turn: 2 };
    state.units['gen-1'] = makeGeneral({ generalDefinitionId: 'gen_yuefei' });
    const after = spendHeroicCommandCharge(state, 'gen-1');
    expect(after.units['gen-1']!.generalCommandCooldownUntilTurn).toBe(15); // 2 + 13
  });
});

function stateWithHurtUnit(seed: string, generalId: string, hp = 40) {
  const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed });
  state.units['gen-1'] = makeGeneral({ generalDefinitionId: generalId });
  state.units['u1'] = {
    id: 'u1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
    movementPointsLeft: 1, health: hp, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
  } as Unit;
  owned(state.civilizations, 'player').units = ['gen-1', 'u1'];
  return state;
}

describe('#885 Rally heal scales with specialty', () => {
  it('baseline (generalist) heals +30', () => {
    expect(getRallyPreview(stateWithHurtUnit('r-base', 'gen_hannibal'), 'gen-1').targets[0]!.healthAfter).toBe(70);
  });
  it('Supply Master (logistician) heals +50', () => {
    expect(getRallyPreview(stateWithHurtUnit('r-log', 'gen_yuefei'), 'gen-1').targets[0]!.healthAfter).toBe(90);
  });
  it('Tireless (endurance) heals +20', () => {
    expect(getRallyPreview(stateWithHurtUnit('r-end', 'gen_shaka'), 'gen-1').targets[0]!.healthAfter).toBe(60);
  });
  it('never exceeds 100', () => {
    expect(getRallyPreview(stateWithHurtUnit('r-cap', 'gen_yuefei', 80), 'gen-1').targets[0]!.healthAfter).toBe(100);
  });
});

function stateWithFormation(seed: string, generalId: string) {
  const state = createNewGame({ civType: 'england', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed });
  state.units['gen-1'] = makeGeneral({ generalDefinitionId: generalId });
  state.units['u1'] = {
    id: 'u1', type: 'swordsman', owner: 'player', position: { q: 1, r: 0 },
    movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
  } as Unit;
  owned(state.civilizations, 'player').units = ['gen-1', 'u1'];
  return state;
}

describe('#885 Last Stand scales with specialty', () => {
  it('baseline (generalist): +15% for 2 turns', () => {
    const p = getLastStandPreview(stateWithFormation('ls-base', 'gen_hannibal'), 'gen-1', { q: 1, r: 0 });
    expect(p.defenseBonusPercent).toBe(15);
    expect(p.durationTurns).toBe(2);
  });
  it('Defensive Commander: +25% for 3 turns; the issued hold carries 1.25', () => {
    const s = stateWithFormation('ls-def', 'gen_wellington');
    const p = getLastStandPreview(s, 'gen-1', { q: 1, r: 0 });
    expect(p.defenseBonusPercent).toBe(25);
    expect(p.durationTurns).toBe(3);
    const after = issueLastStand(s, 'gen-1', { q: 1, r: 0 });
    expect(after.units['u1']!.lastStandHold!.defenseBonusMultiplier).toBe(1.25);
    expect(after.units['u1']!.lastStandHold!.expiresTurn).toBe(s.turn + 3);
  });
  it('Bold Commander: weaker +10% Last Stand', () => {
    const p = getLastStandPreview(stateWithFormation('ls-init', 'gen_caesar'), 'gen-1', { q: 1, r: 0 });
    expect(p.defenseBonusPercent).toBe(10);
  });
});

function stateWithActedUnits(seed: string, generalId: string, n: number) {
  const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed });
  state.units['gen-1'] = makeGeneral({ generalDefinitionId: generalId });
  const ids: string[] = ['gen-1'];
  for (let i = 0; i < n; i++) {
    const id = `w${i}`;
    state.units[id] = {
      id, type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true, hasActed: true, isResting: false,
    } as Unit;
    ids.push(id);
  }
  // #1807: every candidate must be spendable (a hostile unit in attack range) so the
  // activation counts stay about capacity, not about the generated map's terrain.
  state.units['enemy-1'] = {
    id: 'enemy-1', type: 'warrior', owner: 'ai-1', position: { q: 2, r: 0 },
    movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
  } as Unit;
  state.civilizations['ai-1'] = {
    ...state.civilizations['ai-1']!,
    units: ['enemy-1'],
    diplomacy: { ...state.civilizations['ai-1']!.diplomacy, atWarWith: ['player'] },
  };
  owned(state.civilizations, 'player').diplomacy = draftOf({
    ...fixtureValue(state.civilizations.player).diplomacy,
    atWarWith: ['ai-1'],
  });
  owned(state.civilizations, 'player').units = [...ids, 'enemy-1'];
  return { state, ids: ids.slice(1) };
}

describe('#885 Seize the Moment extra-target for Bold Commander', () => {
  it('counts each selected unit only once against capacity', () => {
    const { state, ids } = stateWithActedUnits('sz-base', 'gen_hannibal', 5);
    const after = issueSeizeTheMoment(state, 'gen-1', [fixtureValue(ids[0]), ...ids]);
    expect(ids.filter(id => after.units[id]?.seizeGrantedBy)).toEqual(ids.slice(0, 3));
  });

  it('baseline (generalist) activates at most commandCapacity (3) units', () => {
    const { state, ids } = stateWithActedUnits('sz-base', 'gen_hannibal', 5);
    const after = issueSeizeTheMoment(state, 'gen-1', ids);
    // #1807: a grant is a typed marker write, so count grants, not hasActed clears.
    expect(ids.filter(id => after.units[id]!.seizeGrantedBy?.turn === after.turn)).toHaveLength(3);
  });
  it('Bold Commander activates commandCapacity + 1 (4) units', () => {
    const { state, ids } = stateWithActedUnits('sz-init', 'gen_caesar', 5);
    const after = issueSeizeTheMoment(state, 'gen-1', ids);
    expect(ids.filter(id => after.units[id]!.seizeGrantedBy?.turn === after.turn)).toHaveLength(4);
  });
  it('Bold Commander adds an extra target and still grants only the bounded budget, never a full allowance', () => {
    const { state, ids } = stateWithActedUnits('sz-mov', 'gen_caesar', 2);
    const after = issueSeizeTheMoment(state, 'gen-1', ids);
    // The specialty widens Seize to one more unit; the budget stays the one granted
    // point, and the action comes from the per-turn grant instead of a refresh.
    expect(after.units[ids[0]!]!.movementPointsLeft).toBe(1);
    expect(after.units[ids[0]!]!.movementPointsLeft).toBeLessThan(3);
    expect(canSpendUnitAction(after.units[ids[0]!]!, after.turn)).toBe(true);
  });

  it('reports the same activation capacity the picker must enforce and the executor trims to', () => {
    const baseline = stateWithActedUnits('sz-cap', 'gen_hannibal', 5);
    expect(getSeizeTheMomentEligibleUnits(baseline.state, 'gen-1').capacity).toBe(3);
    const bold = stateWithActedUnits('sz-cap-bold', 'gen_caesar', 5);
    expect(getSeizeTheMomentEligibleUnits(bold.state, 'gen-1').capacity).toBe(4);
  });
});

// ===========================================================================
// #887 MR1 — career events at ability issuance points
// ===========================================================================

function withHistory(state: ReturnType<typeof createNewGame>, generalId = 'gen_hannibal') {
  owned(state.civilizations, 'player').generalHistory = [
    { unitId: 'gen-1', generalDefinitionId: generalId, spawnedTurn: 1, careerEvents: [{ type: 'spawned', turn: 1 }] },
  ];
  return state;
}
function events(state: ReturnType<typeof createNewGame>): readonly GeneralCareerEvent[] {
  return fixtureValue(state.civilizations.player).generalHistory![0]!.careerEvents ?? [];
}

describe('#887 Rally records exactly one rally-used with counts', () => {
  function hurtState(seed: string, generalId = 'gen_hannibal') {
    const state = withHistory(createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed }), generalId);
    state.units['gen-1'] = makeGeneral({ generalDefinitionId: generalId });
    state.units['u1'] = {
      id: 'u1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 40, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    owned(state.civilizations, 'player').units = ['gen-1', 'u1'];
    return state;
  }
  it('successful Rally → one rally-used (unitsAffected 1, totalHpRestored 30)', () => {
    const after = workingStateOf(issueRally(hurtState('c887-r1'), 'gen-1'));
    const ev = events(after).filter(e => e.type === 'rally-used');
    expect(ev).toEqual([{ type: 'rally-used', turn: 1, unitsAffected: 1, totalHpRestored: 30 }]);
  });
  it('ineligible Rally (nothing in range) → no rally-used', () => {
    const s = withHistory(createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'c887-r2' }));
    s.units['gen-1'] = makeGeneral();
    owned(s.civilizations, 'player').units = ['gen-1'];
    const after = workingStateOf(issueRally(s, 'gen-1'));
    expect(events(after).some(e => e.type === 'rally-used')).toBe(false);
  });
});

describe('#887 Seize records seize-used + tags units with seizeGrantedBy', () => {
  function actedState(seed: string) {
    const state = withHistory(createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed }));
    state.units['gen-1'] = makeGeneral();
    state.units['w0'] = { id: 'w0', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true, hasActed: true, isResting: false } as Unit;
    owned(state.civilizations, 'player').units = ['gen-1', 'w0'];
    return state;
  }
  it('successful Seize → one seize-used; the refreshed unit carries seizeGrantedBy for this turn', () => {
    const after = workingStateOf(issueSeizeTheMoment(actedState('c887-s1'), 'gen-1', ['w0']));
    expect(events(after).filter(e => e.type === 'seize-used')).toEqual([{ type: 'seize-used', turn: 1, unitsRefreshed: 1 }]);
    expect(after.units['w0']!.seizeGrantedBy).toEqual({ generalDefinitionId: 'gen_hannibal', turn: 1 });
  });
  it('empty selection → no seize-used', () => {
    const after = workingStateOf(issueSeizeTheMoment(actedState('c887-s2'), 'gen-1', []));
    expect(events(after).some(e => e.type === 'seize-used')).toBe(false);
  });
});

describe('#887 Last Stand records last-stand-issued + stamps the hold with the issuer id', () => {
  it('successful Last Stand → last-stand-issued; every protected unit hold.generalDefinitionId is the General id', () => {
    const state = withHistory(createNewGame({ civType: 'england', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'c887-ls' }));
    state.units['gen-1'] = makeGeneral();
    state.units['u1'] = { id: 'u1', type: 'swordsman', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false } as Unit;
    owned(state.civilizations, 'player').units = ['gen-1', 'u1'];
    const after = workingStateOf(issueLastStand(state, 'gen-1', { q: 1, r: 0 }));
    expect(events(after).filter(e => e.type === 'last-stand-issued')).toEqual([{ type: 'last-stand-issued', turn: 1, unitsProtected: 1 }]);
    expect(after.units['u1']!.lastStandHold!.generalDefinitionId).toBe('gen_hannibal');
  });
});

describe('#887 Final Command is recorded on the last charge only', () => {
  it('spending the charge that reaches the resolved max records final-command; earlier charges do not', () => {
    const base = withHistory(createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'c887-fc' }));
    base.units['gen-1'] = makeGeneral({ generalCommandChargesUsed: 0 });
    const after1 = workingStateOf(spendHeroicCommandCharge(base, 'gen-1')); // used 1 of 3
    expect(events(after1).some(e => e.type === 'final-command')).toBe(false);
    const s2 = { ...after1 };
    s2.units = { ...s2.units, 'gen-1': { ...s2.units['gen-1']!, generalCommandChargesUsed: 2 } };
    const after3 = workingStateOf(spendHeroicCommandCharge(s2, 'gen-1')); // used 3 of 3
    expect(events(after3).filter(e => e.type === 'final-command')).toEqual([{ type: 'final-command', turn: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// #939 -- Breach the Walls (the Siegemaster's signature command) and what an open wall changes in the siege.
// Lives here, not in its own file, so no new default-discovered test file has to be assigned to a CI shard.
// ---------------------------------------------------------------------------

const BREACH_CITY = { q: 0, r: 0 };

function breachUnit(id: string, type: string, owner: string, position: { q: number; r: number }, extra: Partial<Unit> = {}): Unit {
  return {
    id, type, owner, position, movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false, ...extra,
  } as Unit;
}

/**
 * `player` (a Siegemaster, Mehmed, two hexes from the city, with a cannon beside it) besieges `ai-1`'s walled city at
 * (0,0), at war and with the city currently visible. Hand-built so every rule under test is isolated.
 */
function makeBreachSiege(options: { garrison?: boolean; general?: string; visible?: boolean; atWar?: boolean; walls?: boolean } = {}): GameState {
  return {
    turn: 30,
    map: { width: 12, height: 12, wrapsHorizontally: false, rivers: [], tiles: {} },
    cities: {
      fort: {
        id: 'fort', name: 'Fort Hesse', owner: 'ai-1', position: BREACH_CITY,
        population: 4, food: 0, foodNeeded: 15, buildings: options.walls === false ? [] : ['walls'],
        productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced',
        maturity: 'city', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, hp: 100,
      },
    },
    units: {
      cannon: breachUnit('cannon', 'cannon', 'player', { q: 1, r: 0 }),
      gen: breachUnit('gen', 'great_general', 'player', { q: 2, r: 0 }, { generalDefinitionId: options.general ?? 'gen_mehmed' }),
      ...(options.garrison ? { guard: breachUnit('guard', 'spearman', 'ai-1', BREACH_CITY) } : {}),
    },
    civilizations: {
      player: {
        id: 'player', cities: [], units: ['cannon', 'gen'], gold: 100, techState: { completed: [] },
        visibility: { tiles: options.visible === false ? {} : { '0,0': 'visible' } },
        diplomacy: { atWarWith: options.atWar === false ? [] : ['ai-1'], relationships: {}, treaties: [] },
      },
      'ai-1': {
        id: 'ai-1', cities: ['fort'], units: options.garrison ? ['guard'] : [], gold: 100, techState: { completed: [] },
        diplomacy: { atWarWith: options.atWar === false ? [] : ['player'], relationships: {}, treaties: [] },
      },
    },
  } as unknown as GameState;
}

describe('the breach marker (#939)', () => {
  it('opens the walls to one civ only, and lasts its duration including the turn it was opened', () => {
    const breach = createCityBreach('player', 'gen_mehmed', 30, 2);
    expect(breach).toEqual({ byCivId: 'player', generalDefinitionId: 'gen_mehmed', expiresTurn: 31 });
    expect(isCityBreachedBy({ breach }, 'player')).toBe(true);
    expect(isCityBreachedBy({ breach }, 'ai-1')).toBe(false);
    expect(isCityBreachedBy({}, 'player')).toBe(false);
  });

  it('is swept at the end of the round whose turn is its last, and not before', () => {
    const state = makeBreachSiege();
    const open: GameState = {
      ...state,
      cities: { fort: { ...state.cities.fort!, breach: createCityBreach('player', 'gen_mehmed', 30, 2) } },
    };
    expect(expireCityBreaches({ ...open, turn: 30 }).cities.fort!.breach).toEqual(open.cities.fort!.breach);
    expect(expireCityBreaches({ ...open, turn: 31 }).cities.fort!.breach).toBeUndefined();
  });

  it('returns the very same state when nothing expired, so an idle round moves no digest', () => {
    const state = makeBreachSiege();
    expect(expireCityBreaches(state)).toBe(state);
  });

  it('ends inside a real round: a breach expiring this turn is gone from the processed state', () => {
    const base = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'breach-round' });
    const cityId = Object.keys(base.cities)[0]!;
    const owner = base.cities[cityId]!.owner;
    const other = Object.keys(base.civilizations).find(id => id !== owner)!;
    const state: GameState = {
      ...base,
      cities: { ...base.cities, [cityId]: { ...base.cities[cityId]!, breach: createCityBreach(other, 'gen_mehmed', base.turn, 1) } },
    };
    expect(processTurn(state, new EventBus()).cities[cityId]?.breach).toBeUndefined();
  });

  it('a save from before the field existed processes a round unchanged (additive, no migration)', () => {
    const base = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'breach-legacy' });
    for (const city of Object.values(base.cities)) expect(city.breach).toBeUndefined();
    for (const city of Object.values(processTurn(base, new EventBus()).cities)) expect(city.breach).toBeUndefined();
  });
});

describe('what a breach changes in the siege (#939)', () => {
  function breached(state: GameState, civId = 'player'): GameState {
    return { ...state, cities: { fort: { ...state.cities.fort!, breach: createCityBreach(civId, 'gen_mehmed', state.turn, 2) } } };
  }

  it('lets a deliberate bombardment fire through a garrison at full strength instead of half', () => {
    const closed = makeBreachSiege({ garrison: true });
    const open = breached(closed);
    const closedPreview = previewUnitCityBombardment(closed, closed.units.cannon!, closed.cities.fort!);
    const openPreview = previewUnitCityBombardment(open, open.units.cannon!, open.cities.fort!);
    expect(closedPreview.hasGarrison).toBe(true);
    expect(openPreview.hpLoss).toBeGreaterThan(closedPreview.hpLoss);
  });

  it('stops the walls answering the breaching civ, in the preview and in the resolved shot', () => {
    const closed = makeBreachSiege();
    const open = breached(closed);
    const closedPreview = previewUnitCityBombardment(closed, closed.units.cannon!, closed.cities.fort!);
    const openPreview = previewUnitCityBombardment(open, open.units.cannon!, open.cities.fort!);
    expect(closedPreview.counterFire).toBeGreaterThan(0); // control: the walls do shoot back
    expect(openPreview.counterFire).toBe(0);

    const closedShot = resolveUnitCityBombardment(closed, { attackerUnitId: 'cannon', cityId: 'fort', source: 'player' });
    const openShot = resolveUnitCityBombardment(open, { attackerUnitId: 'cannon', cityId: 'fort', source: 'player' });
    expect(closedShot.ok && closedShot.counterFireDamage).toBeGreaterThan(0);
    expect(openShot.ok && openShot.counterFireDamage).toBe(0);
  });

  it('does not change the #974 per-turn cap: a breach cannot floor a city in one turn', () => {
    const open = breached(makeBreachSiege({ garrison: true }));
    const preview = previewUnitCityBombardment(open, open.units.cannon!, open.cities.fort!);
    expect(preview.hpLoss).toBeLessThanOrEqual(20);
    expect(preview.capRemaining).toBe(20);
  });

  it('strengthens only the breaching civ\'s land assault', () => {
    const closed = makeBreachSiege();
    const open = breached(closed);
    const attacker = breachUnit('rifle', 'swordsman', 'player', { q: 1, r: 0 });
    const outsider = breachUnit('rival', 'swordsman', 'ai-2', { q: 1, r: 0 });
    const base = calculateCityAssaultStrengths(attacker, closed.cities.fort!, [], closed.map, { defenderBonus: undefined }).attackerStrength;
    const boosted = calculateCityAssaultStrengths(attacker, open.cities.fort!, [], open.map, { defenderBonus: undefined }).attackerStrength;
    const otherCiv = calculateCityAssaultStrengths(outsider, open.cities.fort!, [], open.map, { defenderBonus: undefined }).attackerStrength;
    expect(boosted).toBeCloseTo(base * CITY_BREACH_ASSAULT_MULTIPLIER, 6);
    expect(otherCiv).toBeCloseTo(base, 6);
  });
});

describe('issueBreach (#939)', () => {
  it.each([{ transportId: 'ship' }, { airBase: { kind: 'city', cityId: 'fort' } }])('ignores non-garrison occupants %o', fields => {
    const state = makeBreachSiege({ garrison: true });
    Object.assign(fixtureValue(state.units.guard), fields);
    expect(getBreachPreview(state, 'gen', 'fort').hasGarrison).toBe(false);
  });

  it('does not disclose a hidden city or its defenders', () => {
    const state = makeBreachSiege({ garrison: true, visible: false });
    expect(getBreachPreview(state, 'gen', 'fort')).toEqual({ ...getBreachPreview(state, 'gen', 'missing'), cityId: 'fort' });
  });

  it('offers no cities during cooldown', () => {
    const state = makeBreachSiege();
    owned(state.units, 'gen').generalCommandCooldownUntilTurn = state.turn + 1;
    expect(getBreachTargetCityIds(state, 'gen')).toEqual([]);
  });

  it('opens the walls, spends one charge and starts the Siegemaster\'s 12-turn cooldown', () => {
    const state = makeBreachSiege();
    const after = issueBreach(state, 'gen', 'fort');
    expect(after.cities.fort!.breach).toEqual({ byCivId: 'player', generalDefinitionId: 'gen_mehmed', expiresTurn: 31 });
    expect(after.units.gen!.generalCommandChargesUsed).toBe(1);
    expect(after.units.gen!.generalCommandCooldownUntilTurn).toBe(42);
    expect(state.cities.fort!.breach).toBeUndefined(); // the input is never mutated
  });

  it('is a Siegemaster-only command: any other General is refused and keeps its charge', () => {
    for (const general of ['gen_hannibal', 'gen_wellington', 'gen_genghis', 'gen_napoleon']) {
      const state = makeBreachSiege({ general });
      expect(getBreachPreview(state, 'gen', 'fort').available, general).toBe(false);
      expect(issueBreach(state, 'gen', 'fort'), general).toBe(state);
    }
  });

  it.each([
    ['not at war', { atWar: false }, 'Choose a visible hostile city within your General\'s command range whose walls are not already open.'],
    ['not currently visible', { visible: false }, 'No such General or city.'],
  ])('refuses a city that is %s, spends nothing and says why', (_label, options, denial) => {
    const state = makeBreachSiege(options);
    expect(getBreachTargetCityIds(state, 'gen')).toEqual([]);
    expect(getBreachPreview(state, 'gen', 'fort').denial).toBe(denial);
    expect(issueBreach(state, 'gen', 'fort')).toBe(state);
  });

  it('refuses a city beyond command range', () => {
    const state = makeBreachSiege();
    const far: GameState = { ...state, units: { ...state.units, gen: { ...state.units.gen!, position: { q: 5, r: 0 } } } };
    expect(getBreachTargetCityIds(far, 'gen')).toEqual([]);
    expect(issueBreach(far, 'gen', 'fort')).toBe(far);
  });

  it('refuses one civ\'s own city and a city already open to this civ', () => {
    const state = makeBreachSiege();
    const own: GameState = { ...state, cities: { fort: { ...state.cities.fort!, owner: 'player' } } };
    expect(getBreachTargetCityIds(own, 'gen')).toEqual([]);
    const once = issueBreach(state, 'gen', 'fort');
    expect(getBreachTargetCityIds(once, 'gen')).toEqual([]);
    expect(issueBreach(once, 'gen', 'fort')).toBe(once);
  });

  it('respects the shared charge and cooldown gate', () => {
    const state = makeBreachSiege();
    const cooling: GameState = { ...state, units: { ...state.units, gen: { ...state.units.gen!, generalCommandCooldownUntilTurn: 35 } } };
    expect(getHeroicCommandEligibility(cooling, cooling.units.gen!).eligible).toBe(false);
    expect(issueBreach(cooling, 'gen', 'fort')).toBe(cooling);
  });

  it('refuses Heroic Commands from an embarked Great General and excludes embarked/based units from Rally and Last Stand', () => {
    const state = makeBreachSiege();
    const embarkedGen = { ...state.units.gen!, transportId: 'ship-1' };
    expect(getHeroicCommandEligibility(state, embarkedGen).eligible).toBe(false);

    const genPos = state.units.gen!.position;
    const withOffMap: GameState = {
      ...state,
      map: {
        ...state.map,
        tiles: {
          ...state.map.tiles,
          [hexKey(genPos)]: {
            coord: genPos,
            terrain: 'plains',
            elevation: 'flat',
            features: [],
            resource: null,
            improvement: null,
            owner: null,
            cityId: null,
            hasRoad: false,
          } as unknown as GameState['map']['tiles'][string],
        },
      },
      units: {
        ...state.units,
        cargo: {
          ...state.units.gen!,
          id: 'cargo',
          type: 'warrior',
          position: genPos,
          health: 40,
          transportId: 'ship-1',
          generalDefinitionId: undefined,
          landSupply: { state: 'severe', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
        },
        plane: {
          ...state.units.gen!,
          id: 'plane',
          type: 'biplane',
          position: genPos,
          health: 50,
          airBase: { kind: 'city', cityId: 'home' },
          generalDefinitionId: undefined,
          landSupply: { state: 'severe', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
        },
        ground: {
          ...state.units.gen!,
          id: 'ground',
          type: 'warrior',
          position: genPos,
          health: 80,
          generalDefinitionId: undefined,
          landSupply: { state: 'grace', hostileUnsupportedTurns: 1, suppliedTurnsSinceRecovery: 0 },
        },
      },
      civilizations: {
        ...state.civilizations,
        player: { ...state.civilizations.player!, units: [...state.civilizations.player!.units, 'cargo', 'plane', 'ground'] },
      },
    };
    expect(getRallyPreview(withOffMap, 'gen').targets.map(t => t.unitId)).toEqual(['ground']);
    expect(getLastStandPreview(withOffMap, 'gen', genPos).targets.map(t => t.unitId)).not.toContain('cargo');
    expect(getLastStandPreview(withOffMap, 'gen', genPos).targets.map(t => t.unitId)).not.toContain('plane');
    expect(getLastStandPreview(withOffMap, 'gen', genPos).targets.map(t => t.unitId)).toContain('ground');

    const withDead: GameState = {
      ...withOffMap,
      units: { ...withOffMap.units, ground: { ...withOffMap.units.ground!, health: 0 } },
    };
    expect(getRallyPreview(withDead, 'gen').targets).toEqual([]);

    const eliminatedOwner: GameState = {
      ...withOffMap,
      civilizations: { ...withOffMap.civilizations, player: { ...withOffMap.civilizations.player!, isEliminated: true } },
    };
    expect(spendHeroicCommandCharge(eliminatedOwner, 'gen')).toBe(eliminatedOwner);
    expect(getRallyPreview(eliminatedOwner, 'gen').targets).toEqual([]);
  });
});

describe('the Breach moment the player sees (#939)', () => {
  it('names the city, its hex and the duration, from the state difference', () => {
    const before = makeBreachSiege();
    const after = issueBreach(before, 'gen', 'fort');
    const moment = describeGeneralAbilityMoment('breach', before, after, 'gen');
    expect(moment!.kind).toBe('breach');
    expect(moment!.affectedCoords).toEqual([BREACH_CITY]);
    expect(moment!.summary).toContain('Fort Hesse');
    expect(moment!.summary).toContain('2 turns');
  });

  it('is null when the command changed nothing, so a refused Breach is never celebrated', () => {
    const state = makeBreachSiege({ atWar: false });
    expect(describeGeneralAbilityMoment('breach', state, issueBreach(state, 'gen', 'fort'), 'gen')).toBeNull();
  });
});

describe('the AI uses Breach (#939)', () => {
  it('breaches a visible hostile city when its own siege army is in position', () => {
    const state = makeBreachSiege({ garrison: true });
    const chosen = evaluateBreachOpportunity(state, 'gen');
    expect(chosen?.ability).toBe('breach');
    expect(chosen!.execute(state).cities.fort!.breach?.byCivId).toBe('player');
  });

  it('does nothing without an army near the city, in the fog, or in peace', () => {
    const withArmy = makeBreachSiege();
    const noArmy: GameState = {
      ...withArmy,
      units: { gen: withArmy.units.gen! },
      civilizations: { ...withArmy.civilizations, player: { ...withArmy.civilizations.player!, units: ['gen'] } },
    };
    expect(evaluateBreachOpportunity(noArmy, 'gen')).toBeNull();
    expect(evaluateBreachOpportunity(makeBreachSiege({ visible: false }), 'gen')).toBeNull();
    expect(evaluateBreachOpportunity(makeBreachSiege({ atWar: false }), 'gen')).toBeNull();
  });

  it('is offered through the shared command chooser and never to a General without the specialty', () => {
    expect(chooseGeneralCommandAction(makeBreachSiege({ garrison: true }), 'gen')?.ability).toBe('breach');
    expect(evaluateBreachOpportunity(makeBreachSiege({ garrison: true, general: 'gen_hannibal' }), 'gen')).toBeNull();
  });

  it('spendHeroicCommandCharge and heroic commands ignore dead, embarked, or air-based generals', () => {
    const deadState = G();
    deadState.units['gen-1'] = makeGeneral({ health: 0 });
    deadState.units['w-1'] = makeUnit({ id: 'w-1', position: { q: 1, r: 0 }, health: 40 });
    expect(spendHeroicCommandCharge(deadState, 'gen-1')).toBe(deadState);
    expect(getHeroicCommandEligibility(deadState, deadState.units['gen-1']!).eligible).toBe(false);
    expect(issueRally(deadState, 'gen-1')).toBe(deadState);

    const embarkedState = G();
    embarkedState.units['gen-1'] = makeGeneral({ transportId: 'ship-1' });
    expect(spendHeroicCommandCharge(embarkedState, 'gen-1')).toBe(embarkedState);
    expect(getHeroicCommandEligibility(embarkedState, embarkedState.units['gen-1']!).eligible).toBe(false);

    const airState = G();
    airState.units['gen-1'] = makeGeneral({ airBase: { kind: 'city', cityId: 'c1' } });
    airState.units['w-1'] = makeUnit({ id: 'w-1', position: { q: 1, r: 0 }, health: 40 });
    expect(spendHeroicCommandCharge(airState, 'gen-1')).toBe(airState);
    expect(getHeroicCommandEligibility(airState, airState.units['gen-1']!).eligible).toBe(false);
    expect(issueRally(airState, 'gen-1')).toBe(airState);
  });

  it('sanitizes non-finite chargesUsed, cooldownUntilTurn, and health in heroic command eligibility and spend', async () => {
    const state = G();
    const nanCharges = makeGeneral({ generalCommandChargesUsed: Number.NaN });
    const chargesResult = getHeroicCommandEligibility(state, nanCharges);
    expect(chargesResult.eligible).toBe(false);
    expect(chargesResult.chargesRemaining).toBe(0);

    const nanHealth = makeGeneral({ health: Number.NaN });
    expect(getHeroicCommandEligibility(state, nanHealth).eligible).toBe(false);

    state.units['gen-1'] = makeGeneral({ generalCommandChargesUsed: Number.NaN });
    const afterSpend = spendHeroicCommandCharge(state, 'gen-1');
    expect(afterSpend.units['gen-1']?.generalCommandChargesUsed).toBe(1);

    const rallyState = G();
    rallyState.units['gen-1'] = makeGeneral();
    rallyState.units['u-inf'] = {
      ...makeUnit({ id: 'u-inf', position: { q: 1, r: 0 }, health: Number.POSITIVE_INFINITY }),
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    owned(rallyState.civilizations, 'player').units = ['gen-1', 'u-inf'];
    expect(getRallyPreview(rallyState, 'gen-1').targets).toEqual([]);

    const { createCityBreach, isCityBreachExpired } = await import('@/domain/combat/city-breach.queries');
    const breach = createCityBreach('player', 'siegemaster', Number.NaN, Number.POSITIVE_INFINITY);
    expect(Number.isFinite(breach.expiresTurn)).toBe(true);
    expect(isCityBreachExpired({ expiresTurn: Number.NaN }, 10)).toBe(true);
    expect(isCityBreachExpired({ expiresTurn: Number.POSITIVE_INFINITY }, 10)).toBe(true);

    const nanTurnState = { ...state, turn: Number.NaN };
    expect(getHeroicCommandEligibility(nanTurnState, makeGeneral()).eligible).toBe(false);
    expect(spendHeroicCommandCharge(nanTurnState, 'gen-1')).toBe(nanTurnState);

    const { resolveLastStandDefenseBonus } = await import('@/domain/generals/great-general-abilities.queries');
    const unitWithInfHold = makeUnit({
      id: 'hold-inf',
      lastStandHold: { formationId: 'f-1', generalDefinitionId: 'gen_leonidas', defenseBonusMultiplier: 1.35, expiresTurn: Number.POSITIVE_INFINITY },
    });
    expect(resolveLastStandDefenseBonus(unitWithInfHold, 10).multiplier).toBe(1);
    expect(resolveLastStandDefenseBonus(unitWithInfHold, Number.NaN).multiplier).toBe(1);
  });
});
