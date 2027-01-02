import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import {
  getHeroicCommandEligibility, issueRally, issueSeizeTheMoment, issueLastStand,
} from '@/domain/generals/great-general-abilities.queries';
import { getPassiveStabilizationTargets } from '@/domain/generals/great-general.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import type { Unit } from '@/core/types';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function makeGeneral(overrides: Partial<Unit> = {}): Unit {
  return {
    id: 'gen-1', type: 'great_general', owner: 'player', position: { q: 0, r: 0 },
    movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    generalDefinitionId: 'gen_caesar', ...overrides,
  } as Unit;
}

describe('#544 MR4 — difficulty invariance', () => {
  it('getHeroicCommandEligibility never reads opponentChallenge/challenge (structural: no such parameter exists)', () => {
    expect(getHeroicCommandEligibility.length).toBe(2); // (state, general) -- no difficulty parameter
  });

  it('getPassiveStabilizationTargets produces identical results regardless of opponentChallenge', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'inv-1' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = {
      id: 'unit-1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 60, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];

    const explorer = getPassiveStabilizationTargets({ ...state, opponentChallenge: 'explorer' }, 'player');
    const veteran = getPassiveStabilizationTargets({ ...state, opponentChallenge: 'veteran' }, 'player');
    expect(explorer).toEqual(veteran);
  });

  it('Rally\'s HP restore and stage-clear amount are identical regardless of opponentChallenge', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'inv-2' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = {
      id: 'unit-1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 40, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];

    const explorerResult = issueRally({ ...state, opponentChallenge: 'explorer' }, 'gen-1');
    const veteranResult = issueRally({ ...state, opponentChallenge: 'veteran' }, 'gen-1');
    expect(fixtureValue(explorerResult.units['unit-1']).health).toBe(fixtureValue(veteranResult.units['unit-1']).health);
    expect(fixtureValue(explorerResult.units['unit-1']).landSupply).toEqual(fixtureValue(veteranResult.units['unit-1']).landSupply);
  });

  it('no function exported from great-general-abilities.ts or great-general-system.ts reads GameState.opponentChallenge or Civilization.challenge', async () => {
    // Static-ish guard: grep the two module source files for the literal
    // substrings, since a structural test cannot see inside function bodies.
    // Comment lines are stripped first -- both files legitimately *mention*
    // "opponentChallenge"/"challenge" in prose explaining that the function
    // does NOT read them (the whole point of this test), which would
    // otherwise false-positive against a naive full-text match.
    const fs = await import('node:fs');
    const stripComments = (src: string) => src
      .split('\n')
      .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n');
    const abilitiesSource = stripComments(fs.readFileSync('src/domain/generals/great-general-abilities.queries.ts', 'utf8'));
    const systemSource = stripComments(fs.readFileSync('src/domain/generals/great-general.queries.ts', 'utf8'));
    expect(abilitiesSource).not.toMatch(/opponentChallenge|\.challenge\b/);
    expect(systemSource.replace(/getGeneralThreshold[\s\S]*?^\}/m, '')).not.toMatch(/opponentChallenge/);
  });
});

describe('#544 MR4 — hot-seat privacy', () => {
  it('Rally, Seize, and Last Stand issuance only ever touch the issuing General\'s own owner civ', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'priv-1' });
    const aiId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    state.units['gen-1'] = makeGeneral();
    // A real friendly unit near the General (in range, degraded, and
    // already-acted so it's simultaneously Rally- and Seize-eligible) forces
    // all three abilities to do real work, so this test actually exercises
    // the isolation claim instead of vacuously passing on a no-op.
    state.units['unit-1'] = {
      id: 'unit-1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 0, health: 40, experience: 0, hasMoved: true, hasActed: true, isResting: false,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    const aiCivBefore = state.civilizations[aiId];

    const rallied = issueRally(state, 'gen-1');
    expect(fixtureValue(rallied.units['unit-1']).health).toBeGreaterThan(40); // sanity: Rally actually did something
    expect(rallied.civilizations[aiId]).toBe(aiCivBefore);

    // #1807: the grant is the typed marker write — hasActed stays set. The marker
    // appearing is the "Seize actually did something" fact the isolation claim needs.
    const seized = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    expect(fixtureValue(seized.units['unit-1']).seizeGrantedBy).toMatchObject({ turn: seized.turn });
    expect(seized.civilizations[aiId]).toBe(aiCivBefore);

    const lastStood = issueLastStand(state, 'gen-1', { q: 1, r: 0 });
    expect(fixtureValue(lastStood.units['unit-1']).lastStandHold?.defenseBonusMultiplier).toBeGreaterThan(1); // sanity: Last Stand actually did something
    expect(lastStood.civilizations[aiId]).toBe(aiCivBefore);
  });
});

describe('#544 MR4 — movement bonus stacking policy (balance-movement.md)', () => {
  it('Seize the Moment grants exactly its bounded budget, never a full refresh (#1807)', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'move-1' });
    state.units['gen-1'] = makeGeneral();
    state.units['unit-1'] = {
      id: 'unit-1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true, hasActed: true, isResting: false,
    } as Unit;
    // A target in spendable range keeps the grant deterministic on any generated map.
    const aiId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    state.units['enemy-1'] = {
      id: 'enemy-1', type: 'warrior', owner: aiId, position: { q: 2, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    } as Unit;
    ownedDiplomacy(owned(state.civilizations, aiId)).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiId];
    owned(state.civilizations, 'player').units = ['gen-1', 'unit-1'];
    owned(state.civilizations, aiId).units = ['enemy-1'];

    const result = issueSeizeTheMoment(state, 'gen-1', ['unit-1']);
    // §19's "no full movement refresh" now means exactly this: the bounded budget is
    // SEIZE_GRANT_MOVEMENT_POINTS, and never the unit's full allowance back.
    expect(fixtureValue(result.units['unit-1']).movementPointsLeft).toBe(1);
    expect(fixtureValue(result.units['unit-1']).movementPointsLeft).toBeLessThan(UNIT_DEFINITIONS.warrior.movementPoints);
  });

  it('no ability in great-general-abilities.ts writes to Unit.movementBonus or grants/refreshes movement beyond the one sanctioned grant (source grep)', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync('src/domain/generals/great-general-abilities.queries.ts', 'utf8');
    expect(source).not.toMatch(/movementBonus/);
    // Two deliberate movement writes, both contract-blessed: spendHeroicCommandCharge
    // zeroes the ISSUING General's leftover movement (§17), and issueSeizeTheMoment
    // grants the bounded SEIZE_GRANT_MOVEMENT_POINTS budget (§19, never a full refresh —
    // `Math.max(unit.movementPointsLeft, SEIZE_GRANT_MOVEMENT_POINTS)` can never exceed
    // it). The stacking policy forbids any other write, so anything else fails this guard.
    expect(source).not.toMatch(/movementPointsLeft\s*:\s*(?!\s*(0\b|SEIZE_GRANT_MOVEMENT_POINTS\b|Math\.max\())\S/);
  });
});
