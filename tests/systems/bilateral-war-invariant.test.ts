import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/core/game-state';
import { EventBus } from '@/core/event-bus';
import type { GameState } from '@/core/types';
import { isAtWar } from '@/systems/diplomacy-queries';
import { declareMajorWar, makeMajorPeace } from '@/systems/diplomacy-system';
import { acceptVassalage } from '@/systems/diplomacy-vassal-rules';
import { applyDiplomacyStep } from '@/testing/scenario-steps/diplomacy-step';
import { normalizeBilateralWar } from '@/storage/migrations/steps/bilateral-war';
import { normalizeLoadedState } from '@/storage/save-manager';
import { assertBilateralWar } from '../helpers/save-state-invariants';
import { ownedDiplomacy } from '../helpers/owned-state';

// #995 — for every pair of MAJOR civs A and B: A.atWarWith ∋ B ⟺ B.atWarWith ∋ A;
// no duplicates; peace clears both; save normalisation cannot yield a one-sided war.
// The invariant is owned here; `assertBilateralWar` (tests/helpers/save-state-invariants.ts)
// is the shared validator, also run by the save-compat matrix and the AI-playability fixture.

function newGame(seed: string, opponents = 3): GameState {
  return createNewGame({
    civType: 'generic', seed, mapSize: 'large', opponentCount: opponents, gameTitle: 'bilateral-war',
  });
}

function majorIds(state: GameState, n: number): string[] {
  const ids = Object.keys(state.civilizations);
  if (ids.length < n) throw new Error(`need >=${n} major civs, got ${ids.length}`);
  return ids.slice(0, n);
}

describe('#995 assertBilateralWar validator', () => {
  function twoCivStateAtWar(): GameState {
    const state = newGame('995-validator');
    const [a, b] = majorIds(state, 2);
    return declareMajorWar(state, fixtureValue(a), fixtureValue(b), new EventBus());
  }

  it('passes on a well-formed bilateral war', () => {
    expect(() => assertBilateralWar(twoCivStateAtWar())).not.toThrow();
  });

  it('catches a one-sided war', () => {
    const state = twoCivStateAtWar();
    const [, b] = majorIds(state, 2);
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(b)])).atWarWith = []; // drop the reciprocal side
    expect(() => assertBilateralWar(state)).toThrow(/one-sided war: .*\b/);
  });

  it('catches a duplicate entry', () => {
    const state = twoCivStateAtWar();
    const [a, b] = majorIds(state, 2);
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(a)])).atWarWith = [fixtureValue(b), fixtureValue(b)];
    expect(() => assertBilateralWar(state)).toThrow(/duplicate entry/);
  });

  it('catches a self-directed war', () => {
    const state = newGame('995-self');
    const [a] = majorIds(state, 1);
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(a)])).atWarWith = [fixtureValue(a)];
    expect(() => assertBilateralWar(state)).toThrow(/at war with itself/);
  });

  it('catches a war with an unknown major civ id', () => {
    const state = newGame('995-unknown');
    const [a] = majorIds(state, 1);
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(a)])).atWarWith = ['ai-ghost'];
    expect(() => assertBilateralWar(state)).toThrow(/unknown major civ/);
  });
});

describe('#995 every war-state mutation path stays bilateral', () => {
  it('declareMajorWar writes both sides and dedupes a repeat declaration', () => {
    const state = newGame('995-declare');
    const [a, b] = majorIds(state, 2);
    let next = declareMajorWar(state, fixtureValue(a), fixtureValue(b), new EventBus());
    expect(isAtWar(fixtureValue(next.civilizations[fixtureValue(a)]).diplomacy, fixtureValue(b))).toBe(true);
    expect(isAtWar(fixtureValue(next.civilizations[fixtureValue(b)]).diplomacy, fixtureValue(a))).toBe(true);
    next = declareMajorWar(next, fixtureValue(a), fixtureValue(b), new EventBus()); // repeat
    expect(fixtureValue(next.civilizations[fixtureValue(a)]).diplomacy.atWarWith.filter(id => id === b)).toHaveLength(1);
    expect(() => assertBilateralWar(next)).not.toThrow();
  });

  it('makeMajorPeace clears both sides; repeated peace is a safe no-op', () => {
    const state = newGame('995-peace');
    const [a, b] = majorIds(state, 2);
    let next = declareMajorWar(state, fixtureValue(a), fixtureValue(b), new EventBus());
    next = makeMajorPeace(next, fixtureValue(a), fixtureValue(b));
    expect(isAtWar(fixtureValue(next.civilizations[fixtureValue(a)]).diplomacy, fixtureValue(b))).toBe(false);
    expect(isAtWar(fixtureValue(next.civilizations[fixtureValue(b)]).diplomacy, fixtureValue(a))).toBe(false);
    expect(makeMajorPeace(next, fixtureValue(a), fixtureValue(b))).toBe(next); // idempotent
    expect(() => assertBilateralWar(next)).not.toThrow();
  });

  it('a scenario diplomacy step (war then peace) is bilateral', () => {
    const state = newGame('995-scenario');
    const [a, b] = majorIds(state, 2);
    let next = applyDiplomacyStep(state, { kind: 'diplomacy', civA: fixtureValue(a), civB: fixtureValue(b), status: 'war' });
    expect(isAtWar(fixtureValue(next.civilizations[fixtureValue(a)]).diplomacy, fixtureValue(b))).toBe(true);
    expect(isAtWar(fixtureValue(next.civilizations[fixtureValue(b)]).diplomacy, fixtureValue(a))).toBe(true);
    next = applyDiplomacyStep(next, { kind: 'diplomacy', civA: fixtureValue(a), civB: fixtureValue(b), status: 'peace' });
    expect(() => assertBilateralWar(next)).not.toThrow();
    expect(fixtureValue(next.civilizations[fixtureValue(a)]).diplomacy.atWarWith).not.toContain(b);
  });

  it('vassal auto-war onto an overlord\'s enemy stays bilateral on every pair', () => {
    const state = newGame('995-vassal');
    const [overlordId, vassalId, enemyId] = majorIds(state, 3);
    // overlord already at war with enemy
    let next = declareMajorWar(state, fixtureValue(overlordId), fixtureValue(enemyId), new EventBus());
    // form vassalage overlord<-vassal, then propagate consequences
    const { vassalState, overlordState } = acceptVassalage(
      fixtureValue(next.civilizations[fixtureValue(vassalId)]).diplomacy,
      fixtureValue(next.civilizations[fixtureValue(overlordId)]).diplomacy,
      fixtureValue(vassalId), fixtureValue(overlordId), next.turn,
    );
    next = {
      ...next,
      civilizations: {
        ...next.civilizations,
        [fixtureValue(vassalId)]: { ...fixtureValue(next.civilizations[fixtureValue(vassalId)]), diplomacy: vassalState },
        [fixtureValue(overlordId)]: { ...fixtureValue(next.civilizations[fixtureValue(overlordId)]), diplomacy: overlordState },
      },
    };
    // declareMajorWar runs applyVassalageWarConsequences; re-declare a no-op war to trigger it,
    // or call the exported consequence path via another declare on the overlord.
    next = declareMajorWar(next, fixtureValue(overlordId), fixtureValue(enemyId), new EventBus());
    expect(() => assertBilateralWar(next)).not.toThrow();
  });

  it('a deterministic multi-civ action sequence keeps the invariant after every step', () => {
    let state = newGame('995-sequence');
    const [a, b, c] = majorIds(state, 3);
    const bus = new EventBus();
    const steps: Array<(s: GameState) => GameState> = [
      s => declareMajorWar(s, fixtureValue(a), fixtureValue(b), bus),
      s => declareMajorWar(s, fixtureValue(a), fixtureValue(c), bus),
      s => declareMajorWar(s, fixtureValue(b), fixtureValue(c), bus),
      s => makeMajorPeace(s, fixtureValue(a), fixtureValue(b)),
      s => declareMajorWar(s, fixtureValue(a), fixtureValue(b), bus),
      s => makeMajorPeace(s, fixtureValue(b), fixtureValue(c)),
      s => makeMajorPeace(s, fixtureValue(a), fixtureValue(c)),
      s => makeMajorPeace(s, fixtureValue(a), fixtureValue(b)),
    ];
    for (const [i, step] of steps.entries()) {
      state = step(state);
      expect(() => assertBilateralWar(state), `after step ${i}`).not.toThrow();
    }
    // fully at peace again
    for (const id of [a, b, c]) {
      expect(fixtureValue(state.civilizations[fixtureValue(id)]).diplomacy.atWarWith).toEqual([]);
    }
  });
});

describe('#995 save normalisation cannot yield a one-sided major war', () => {
  it('normalizeBilateralWar drops orphan / dupe / self entries and passes the validator', () => {
    const state = newGame('995-repair');
    const [a, b, c] = majorIds(state, 3);
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(a)])).atWarWith = [fixtureValue(b), fixtureValue(b), fixtureValue(a), 'ai-ghost']; // dupe + self + dangling
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(b)])).atWarWith = [];                    // orphaned a→b
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(c)])).atWarWith = [fixtureValue(a)];                   // orphaned c→a

    const repaired = normalizeBilateralWar(state);

    expect(fixtureValue(repaired.civilizations[fixtureValue(a)]).diplomacy.atWarWith).toEqual([]);
    expect(fixtureValue(repaired.civilizations[fixtureValue(c)]).diplomacy.atWarWith).toEqual([]);
    expect(() => assertBilateralWar(repaired)).not.toThrow();
  });

  it('a legitimate mc- (city-state) war id survives the repair', () => {
    const state = newGame('995-repair-mc');
    const [a] = majorIds(state, 1);
    const mcId = Object.keys(state.minorCivs)[0];
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(a)])).atWarWith = [fixtureValue(mcId), fixtureValue(mcId)]; // dupe of a legit minor-civ war
    const repaired = normalizeBilateralWar(state);
    expect(fixtureValue(repaired.civilizations[fixtureValue(a)]).diplomacy.atWarWith).toEqual([mcId]);
  });

  it('a one-sided war in a persisted save is gone after normalizeLoadedState', () => {
    const state = newGame('995-save-load');
    const [a, b] = majorIds(state, 2);
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(a)])).atWarWith = [fixtureValue(b)];
    ownedDiplomacy(fixtureValue(state.civilizations[fixtureValue(b)])).atWarWith = []; // one-sided on disk
    const loaded = normalizeLoadedState(JSON.parse(JSON.stringify(state)) as GameState);
    expect(() => assertBilateralWar(loaded)).not.toThrow();
    expect(fixtureValue(loaded.civilizations[fixtureValue(a)]).diplomacy.atWarWith).toEqual([]);
  });
});
