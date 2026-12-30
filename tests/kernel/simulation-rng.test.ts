import { fc } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  CURRENT_RNG_STATE_VERSION,
  createInitialSimulationRngState,
  createSimulationRng,
  createStableIdentityRng,
  drawFromSimulationRngState,
  drawResumableRngStream,
  initializeResumableRngStream,
  isValidSimulationRngState,
  type SimulationDomainKey,
} from '@/kernel/simulation-rng';
import {
  createRng,
  lehmerRng,
  seededLcg,
  stepLehmerRng,
  stepMulberry32,
  stepSeededLcg,
} from '@/kernel/deterministic-rng';
import { rolling31Signed } from '@/kernel/deterministic-hash';
import { decodeSaveEnvelopeText, encodeSaveEnvelopeText } from '@/engine/persistence/save-envelope';
import { buildBattleForecastView } from '@/application/view-models/battle-forecast-projection';
import { previewUnitCityBombardment } from '@/domain/combat/city-bombardment.commands';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';

function draw(rng: () => number, n: number): number[] {
  return Array.from({ length: n }, () => rng());
}

describe('#1021 — createSimulationRng', () => {
  it('separates domains and ordinals without advancing another stream (#1986)', () => {
    fc.assert(fc.property(fc.nat(10000), fc.nat(10000), fc.nat(10000), (game, turn, ordinal) => {
      const state = { gameId: 'game-' + game, turn };
      const key = { domain: 'battle', actorId: 'a', ordinal };
      const rng = createSimulationRng(state, key);
      const other = draw(createSimulationRng(state, { ...key, domain: 'battle-b' }), 3);
      const sequence = draw(rng, 3);
      expect(sequence).toEqual(draw(createSimulationRng(state, key), 3));
      expect(sequence).not.toEqual(other);
      expect(sequence).not.toEqual(draw(createSimulationRng(state, { ...key, ordinal: ordinal + 1 }), 3));
    }), { seed: 1986, examples: [[0, 0, 0]] });
  });

  it('keeps field boundaries even when a domain or actor contains the delimiter', () => {
    const state = { gameId: 'g', turn: 1 };
    fc.assert(fc.property(fc.nat(1000), suffix => {
      const a = { domain: 'battle:unit', actorId: String(suffix) };
      const b = { domain: 'battle', actorId: 'unit:' + suffix };
      for (const make of [createSimulationRng, createStableIdentityRng]) {
        expect(draw(make(state, a), 3)).not.toEqual(draw(make(state, b), 3));
      }
    }), { seed: 1986, examples: [[0]] });
  });

  it('returns a deterministic stream: repeated calls advance, not repeat', () => {
    const state = { gameId: 'game-1', turn: 5 };
    const rng = createSimulationRng(state, { domain: 'test-domain', actorId: 'unit-1' });
    const first = rng();
    const second = rng();
    expect(first).not.toBe(second);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(1);
  });

  it('same state + same domain key => the same sequence', () => {
    const state = { gameId: 'game-1', turn: 5 };
    const key: SimulationDomainKey = { domain: 'crisis-spawn', eventId: 'crisis-3', targetId: 'city-9' };
    const seqA = draw(createSimulationRng(state, key), 5);
    const seqB = draw(createSimulationRng(state, key), 5);
    expect(seqA).toEqual(seqB);
  });

  it('different gameId => a divergent sequence for an otherwise identical key', () => {
    const key: SimulationDomainKey = { domain: 'village-visit', actorId: 'unit-1', targetId: 'village-0' };
    const seqA = draw(createSimulationRng({ gameId: 'game-1', turn: 5 }, key), 5);
    const seqB = draw(createSimulationRng({ gameId: 'game-2', turn: 5 }, key), 5);
    expect(seqA).not.toEqual(seqB);
  });

  it('different domain => an independently-derived stream for the same actor/turn', () => {
    const state = { gameId: 'game-1', turn: 5 };
    const seqA = draw(createSimulationRng(state, { domain: 'crisis-spawn', actorId: 'civ-1' }), 5);
    const seqB = draw(createSimulationRng(state, { domain: 'threat-pressure-spawn', actorId: 'civ-1' }), 5);
    expect(seqA).not.toEqual(seqB);
  });

  it('different full actor ids => independently-derived streams (the tribal-village/#983 regression shape)', () => {
    const state = { gameId: 'game-1', turn: 5 };
    // Every normal unit id in this codebase starts with 'u' -- charCodeAt(0)
    // truncation collapsed exactly this pair onto the same seed (#983).
    const seqA = draw(createSimulationRng(state, { domain: 'village-visit', actorId: 'unit-1', targetId: 'village-0' }), 5);
    const seqB = draw(createSimulationRng(state, { domain: 'village-visit', actorId: 'unit-42', targetId: 'village-0' }), 5);
    expect(seqA).not.toEqual(seqB);
  });

  it('different target ids => independently-derived streams for the same actor', () => {
    const state = { gameId: 'game-1', turn: 5 };
    const seqA = draw(createSimulationRng(state, { domain: 'village-visit', actorId: 'unit-1', targetId: 'village-0' }), 5);
    const seqB = draw(createSimulationRng(state, { domain: 'village-visit', actorId: 'unit-1', targetId: 'village-9' }), 5);
    expect(seqA).not.toEqual(seqB);
  });

  it('an ordinal differentiates otherwise-identical repeated draws in one turn', () => {
    const state = { gameId: 'game-1', turn: 5 };
    const first = draw(createSimulationRng(state, { domain: 'crisis-effect', eventId: 'crisis-1', ordinal: 0 }), 3);
    const second = draw(createSimulationRng(state, { domain: 'crisis-effect', eventId: 'crisis-1', ordinal: 1 }), 3);
    expect(first).not.toEqual(second);
  });

  it('drawing from another domain does not perturb this domain\'s stream (domain-stream stability)', () => {
    const state = { gameId: 'game-1', turn: 5 };
    const key: SimulationDomainKey = { domain: 'religion-founding', actorId: 'civ-1' };

    const untouched = draw(createSimulationRng(state, key), 3);

    // Constructing and fully draining an unrelated domain's stream first must
    // not change what this domain's own factory call produces -- each call
    // to createSimulationRng is an independent stream, not a shared cursor.
    const other = createSimulationRng(state, { domain: 'threat-pressure-response', actorId: 'civ-1' });
    for (let i = 0; i < 50; i++) other();
    const afterInterference = draw(createSimulationRng(state, key), 3);

    expect(afterInterference).toEqual(untouched);
  });

  it('always includes gameId even when the caller forgets a fallback', () => {
    // A caller with no explicit gameId (a legacy/incomplete state) must still
    // get *a* deterministic value -- the factory owns the fallback, not the caller.
    const rng = createSimulationRng({ gameId: undefined, turn: 1 }, { domain: 'x', actorId: 'y' });
    expect(typeof rng()).toBe('number');
  });

  it('type level: a bare number cannot be passed as the domain key', () => {
    const state = { gameId: 'game-1', turn: 1 };
    // @ts-expect-error a bare integer seed is exactly the ambiguity this API removes
    createSimulationRng(state, 42);
  });

  it('type level: a domain with no identity field at all is rejected', () => {
    const state = { gameId: 'game-1', turn: 1 };
    // @ts-expect-error `{ domain }` alone is the "seed = f(turn) alone" shape that caused #983
    createSimulationRng(state, { domain: 'no-identity' });
  });

  it('type level: a key missing `domain` entirely is rejected', () => {
    const state = { gameId: 'game-1', turn: 1 };
    // @ts-expect-error every domain key must name its subsystem
    createSimulationRng(state, { actorId: 'unit-1' });
  });

  it('an ordinal alone satisfies the at-least-one-identity requirement', () => {
    const state = { gameId: 'game-1', turn: 1 };
    const rng = createSimulationRng(state, { domain: 'x', ordinal: 0 });
    expect(typeof rng()).toBe('number');
  });
});

describe('#1021 — real GameState integration', () => {
  it('createNewGame states with different seeds diverge for a realistic domain key', () => {
    const a = createNewGame(undefined, 'rng-seed-a', 'small');
    const b = createNewGame(undefined, 'rng-seed-b', 'small');
    expect(a.gameId).not.toBe(b.gameId);

    const key: SimulationDomainKey = { domain: 'village-visit', actorId: 'unit-1', targetId: 'village-0' };
    const seqA = draw(createSimulationRng(a, key), 5);
    const seqB = draw(createSimulationRng(b, key), 5);
    expect(seqA).not.toEqual(seqB);
  });

  it('two createNewGame calls with the identical explicit seed reproduce the same stream', () => {
    const a = createNewGame(undefined, 'rng-seed-same', 'small');
    const b = createNewGame(undefined, 'rng-seed-same', 'small');
    expect(a.gameId).toBe(b.gameId);

    const key: SimulationDomainKey = { domain: 'crisis-spawn', eventId: 'crisis-1', targetId: 'city-1' };
    expect(draw(createSimulationRng(a, key), 5)).toEqual(draw(createSimulationRng(b, key), 5));
  });

  it('does not read or mutate any field of state beyond gameId/turn', () => {
    const state = createNewGame(undefined, 'rng-purity-check', 'small');
    const before = JSON.stringify(state);
    createSimulationRng(state, { domain: 'x', actorId: 'y' })();
    expect(JSON.stringify(state)).toBe(before);
  });
});

describe('#1089 — createStableIdentityRng', () => {
  it('is turn-independent: identical gameId/key produces the identical stream across different turn values', () => {
    const key: SimulationDomainKey = { domain: 'barbarian-archetype', actorId: 'camp-1' };
    const early = draw(createStableIdentityRng({ gameId: 'game-1' }, key), 5);
    const late = draw(createStableIdentityRng({ gameId: 'game-1' }, key), 5);
    expect(early).toEqual(late);
    // The type signature itself proves turn-independence (Pick<GameState, 'gameId'> only,
    // no 'turn'), but assert it behaviorally too: passing a state-shaped object with an
    // extra 'turn' field the function never reads still produces the identical stream.
    const withTurn5 = draw(createStableIdentityRng({ gameId: 'game-1', turn: 5 } as never, key), 5);
    const withTurn500 = draw(createStableIdentityRng({ gameId: 'game-1', turn: 500 } as never, key), 5);
    expect(withTurn5).toEqual(withTurn500);
  });

  it('differs from createSimulationRng for the identical gameId/key/domain', () => {
    const key: SimulationDomainKey = { domain: 'barbarian-archetype', actorId: 'camp-1' };
    const stable = draw(createStableIdentityRng({ gameId: 'game-1' }, key), 5);
    const perTurn = draw(createSimulationRng({ gameId: 'game-1', turn: 0 }, key), 5);
    expect(stable).not.toEqual(perTurn);
  });

  it('two different camp ids diverge', () => {
    const a = draw(createStableIdentityRng({ gameId: 'game-1' }, { domain: 'barbarian-archetype', actorId: 'camp-1' }), 3);
    const b = draw(createStableIdentityRng({ gameId: 'game-1' }, { domain: 'barbarian-archetype', actorId: 'camp-2' }), 3);
    expect(a).not.toEqual(b);
  });

  it('two different campaigns (gameId) diverge for the identical key', () => {
    const key: SimulationDomainKey = { domain: 'barbarian-archetype', actorId: 'camp-1' };
    const a = draw(createStableIdentityRng({ gameId: 'game-1' }, key), 3);
    const b = draw(createStableIdentityRng({ gameId: 'game-2' }, key), 3);
    expect(a).not.toEqual(b);
  });
});

describe('#2456 (M1.2) — versioned SimulationRngState and exact checkpoint continuation', () => {
  it('step helpers reproduce seededLcg, lehmerRng, and mulberry32 bit-for-bit over 1,000 draws', () => {
    const lcgSeed = rolling31Signed('lcg-parity-check');
    const lcgFn = seededLcg(lcgSeed);
    let lcgState = lcgSeed | 0;
    for (let i = 0; i < 1000; i += 1) {
      const step = stepSeededLcg(lcgState);
      lcgState = step.nextState;
      expect(step.value).toBe(lcgFn());
    }

    const lehmerSeed = 1234567;
    const lehmerFn = lehmerRng(lehmerSeed);
    let lehmerState = lehmerSeed;
    for (let i = 0; i < 1000; i += 1) {
      const step = stepLehmerRng(lehmerState);
      lehmerState = step.nextState;
      expect(step.value).toBe(lehmerFn());
    }

    const mulSeed = 'mulberry-parity-check';
    const mulFn = createRng(mulSeed);
    let mulState = rolling31Signed(mulSeed);
    for (let i = 0; i < 1000; i += 1) {
      const step = stepMulberry32(mulState);
      mulState = step.nextState;
      expect(step.value).toBe(mulFn());
    }
  });

  it('resumes exact next draws across multiple mid-turn save/load cycles and turn advances without reseeding from turn', () => {
    const base = createNewGame(undefined, 'rng-continuation-seed', 'small');
    const key: SimulationDomainKey = { domain: 'campaign-stream', actorId: 'player', ordinal: 0 };

    // Continuous reference sequence (all three algorithms).
    for (const algorithm of ['seeded-lcg', 'lehmer-minstd', 'mulberry32'] as const) {
      let continuousState: GameState = base;
      const continuousDraws: number[] = [];
      for (let i = 0; i < 8; i += 1) {
        const res = drawFromSimulationRngState(continuousState, key, { algorithm });
        continuousDraws.push(res.value);
        continuousState = { ...continuousState, rngState: res.rngState };
      }

      // Interleaved mid-turn save/load reloads, hover/forecast previews, and a turn advance.
      let checkpointState: GameState = base;
      const resumedDraws: number[] = [];
      for (let i = 0; i < 8; i += 1) {
        // Unrelated stateless draws and hover/combat forecasts between draws must never perturb rngState.
        createSimulationRng(checkpointState, { domain: 'hover-noise', actorId: 'unit-1', ordinal: i })();
        const playerUnit = Object.values(checkpointState.units).find(u => u.owner === 'player');
        const enemyUnit = Object.values(checkpointState.units).find(u => u.owner !== 'player');
        if (playerUnit && enemyUnit) {
          buildBattleForecastView({
            state: checkpointState,
            viewerId: 'player',
            attacker: playerUnit,
            defender: enemyUnit,
            ownerName: 'Rival',
          });
        }
        const city = Object.values(checkpointState.cities)[0];
        if (playerUnit && city) {
          previewUnitCityBombardment(checkpointState, playerUnit, city);
        }

        const res = drawFromSimulationRngState(checkpointState, key, { algorithm });
        resumedDraws.push(res.value);
        checkpointState = { ...checkpointState, rngState: res.rngState };

        if (i === 1 || i === 4) {
          const encoded = encodeSaveEnvelopeText(checkpointState);
          const decoded = decodeSaveEnvelopeText(encoded);
          expect(decoded.ok).toBe(true);
          if (decoded.ok) {
            // Even if turn later changes, the persisted resumable stream must NOT reseed from turn.
            checkpointState = { ...decoded.payload, turn: decoded.payload.turn + (i === 4 ? 1 : 0) };
          }
        }
      }

      expect(resumedDraws).toEqual(continuousDraws);
      const stream = Object.values(checkpointState.rngState!.streams)[0]!;
      expect(stream.algorithm).toBe(algorithm);
      expect(stream.lifetime).toBe('resumable-checkpoint');
      expect(stream.drawCount).toBe(8);
    }
  });

  it('validates SimulationRngState structure and rejects corrupted cursors', () => {
    const initial = createInitialSimulationRngState();
    expect(initial.version).toBe(CURRENT_RNG_STATE_VERSION);
    expect(initial.defaultStreamLifetime).toBe('stateless-between-actions');
    expect(isValidSimulationRngState(initial)).toBe(true);

    const { streamId, stream } = initializeResumableRngStream(
      { gameId: 'g1', turn: 1 },
      { domain: 'combat', actorId: 'unit-1', targetId: 'unit-2' },
      { algorithm: 'lehmer-minstd' },
    );
    const advanced = drawResumableRngStream(stream).next;
    expect(isValidSimulationRngState({ ...initial, streams: { [streamId]: advanced } })).toBe(true);

    expect(isValidSimulationRngState({ ...initial, version: 99 })).toBe(false);
    expect(isValidSimulationRngState({ ...initial, defaultStreamLifetime: 'global' })).toBe(false);
    expect(isValidSimulationRngState({ ...initial, streams: { bad: { ...advanced, drawCount: -1 } } })).toBe(false);
    expect(isValidSimulationRngState({ ...initial, streams: { bad: { ...advanced, internalState: 0 } } })).toBe(false);
    expect(isValidSimulationRngState({ ...initial, streams: { bad: { ...advanced, algorithm: 'math-random' } } })).toBe(false);
  });
});
