import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { owned } from '../helpers/owned-state';
import { afterAll, describe, expect, it } from 'vitest';
import type { GameState, UnitType } from '@/core/types';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-schema-version';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { firstSimulationDivergence } from '../helpers/deterministic-state';
import { assertMissionAircraftBased, assertPlainSaveData, clearPlayOnVictory, isWriteToFrozenState, withLivingHotSeat, withLivingObserverSeat } from './ai-playability-fixture';
import {
  CAMPAIGN_WINDOW_FORMAT_VERSION,
  CAMPAIGN_WINDOW_HARNESS_VERSION,
  CampaignWindowReplayError,
  captureCampaignWindowPack,
  computeCampaignWindowFingerprint,
  digestRoundEvents,
  digestRoundTraces,
  digestSimulationState,
  loadCampaignWindowPack,
  readCurrentSourceRevision,
  replayCampaignWindow,
  replayCampaignWindowPack,
  resolveCampaignWindowPackDir,
  type CampaignWindowPackManifest,
  type CampaignWindowSpec,
} from './campaign-window-replay';
import type { LongHorizonScenario } from './long-horizon/campaign-report';

/**
 * #1934: the campaign fixture checks each round's input with one walk instead of three whole-state `JSON.stringify`
 * calls. The walk must still reject anything a save cannot hold, and a frozen input must turn every kind of write
 * into an error the fixture reports as "input mutated".
 */

function asState(value: unknown): GameState {
  return value as GameState;
}

function thrown(write: () => void): unknown {
  try {
    write();
  } catch (error) {
    return error;
  }
  throw new Error('the write did not throw');
}

describe('campaign fixture state checks (#1934)', () => {
  it('accepts plain save data, shared subtrees included', () => {
    const shared = { hp: 10 };
    expect(() => assertPlainSaveData(asState({ a: shared, b: [shared, 'x', true, null, undefined] }), 's', false))
      .not.toThrow();
  });

  it.each([
    ['a non-finite number', { a: { b: Number.NaN } }, 'non-finite number at state.a.b'],
    ['an infinity in an array', { a: [1, Infinity] }, 'non-finite number at state.a.1'],
    ['a Map', { a: new Map([['k', 1]]) }, 'state.a is not a plain object or array'],
    ['a Date', { a: new Date(0) }, 'state.a is not a plain object or array'],
    ['a function', { a: () => 1 }, 'function at state.a is not save data'],
    ['a bigint', { a: 1n }, 'bigint at state.a is not save data'],
  ])('rejects %s', (_name, value, message) => {
    expect(() => assertPlainSaveData(asState(value), 's', false)).toThrow(`s: ${message}`);
  });

  it('rejects a cycle', () => {
    const value: Record<string, unknown> = { a: {} };
    (value.a as Record<string, unknown>).back = value;
    expect(() => assertPlainSaveData(asState(value), 's', false)).toThrow('s: cycle at state.a.back');
  });

  it('freezes every object, so each kind of write to the input throws and is classified as one', () => {
    const state = asState({ units: { u1: { hp: 10, path: [1, 2] } }, list: [3, 1, 2] });
    assertPlainSaveData(state, 's', true);
    const raw = state as unknown as { units: Record<string, { hp: number; path: number[] }>; list: number[] };
    const writes = [
      () => { raw.units.u1!.hp = 9; },
      () => { raw.units.u2 = { hp: 1, path: [] }; },
      () => { delete raw.units.u1; },
      () => { raw.units.u1!.path.push(3); },
      () => { raw.list.sort(); },
      () => { Object.defineProperty(raw.units, 'u1', { value: 1 }); },
    ];
    for (const write of writes) expect(isWriteToFrozenState(thrown(write))).toBe(true);
    expect(raw.units.u1).toEqual({ hp: 10, path: [1, 2] });
  });

  it('does not freeze when asked only to check', () => {
    const state = asState({ a: { b: 1 } });
    assertPlainSaveData(state, 's', false);
    expect(Object.isFrozen((state as unknown as { a: object }).a)).toBe(false);
  });

  it('does not classify an ordinary failure as a write to the input', () => {
    expect(isWriteToFrozenState(new TypeError('Cannot read properties of undefined'))).toBe(false);
    expect(isWriteToFrozenState(new Error('Cannot assign to read only property'))).toBe(false);
  });
});

describe('the observer seat of an all-AI campaign (#1934)', () => {
  function seats(civs: Record<string, { isHuman: boolean; isEliminated?: boolean }>, currentPlayer: string): GameState {
    return asState({ currentPlayer, civilizations: Object.fromEntries(Object.entries(civs).map(([id, civ]) => [id, { id, ...civ }])) });
  }

  it('moves the chair off a conquered civ to the first living one', () => {
    const state = seats({ player: { isHuman: false, isEliminated: true }, 'ai-2': { isHuman: false }, 'ai-1': { isHuman: false } }, 'player');
    expect(withLivingObserverSeat(state).currentPlayer).toBe('ai-1');
  });

  it('leaves a living chair alone', () => {
    const state = seats({ player: { isHuman: false }, 'ai-1': { isHuman: false, isEliminated: true } }, 'player');
    expect(withLivingObserverSeat(state)).toBe(state);
  });

  it('leaves a game with a human seat alone, so the real elimination rules stay under test', () => {
    const state = seats({ player: { isHuman: true, isEliminated: true }, 'ai-1': { isHuman: false } }, 'player');
    expect(withLivingObserverSeat(state)).toBe(state);
  });
});

describe('a fallen hot-seat chair (#1934)', () => {
  // Two human seats and an AI; the AIs now conquer a human seat, which the real turn flow skips
  // (resolveHotSeatPostSimulation). Liveness reads cities, so a living seat owns one.
  function hotSeat(eliminated: string[], currentPlayer: string): GameState {
    const ids = ['player-1', 'player-2', 'ai-1'];
    return asState({
      turn: 90,
      currentPlayer,
      gameOver: false,
      winner: null,
      hotSeat: { playerCount: 2, players: ids.map(slotId => ({ slotId, isHuman: slotId.startsWith('player'), name: slotId, civType: 'egypt' })) },
      civilizations: Object.fromEntries(ids.map(id => [id, { id, isHuman: id.startsWith('player'), isEliminated: eliminated.includes(id) }])),
      cities: Object.fromEntries(ids.filter(id => !eliminated.includes(id)).map(id => ['c-' + id, { id: 'c-' + id, owner: id }])),
      units: {},
    });
  }

  it('hands the turn to the next living human seat', () => {
    expect(withLivingHotSeat(hotSeat(['player-1'], 'player-1')).currentPlayer).toBe('player-2');
  });

  it('ends the game when no human seat is left', () => {
    const result = withLivingHotSeat(hotSeat(['player-1', 'player-2'], 'player-1'));
    expect(result).toMatchObject({ gameOver: true, winner: null, gameOverReason: 'all-humans-eliminated' });
  });

  it('leaves a living chair alone', () => {
    const state = hotSeat(['player-2'], 'player-1');
    expect(withLivingHotSeat(state)).toBe(state);
  });

  it('leaves a solo game alone, so solo defeat stays with the world turn', () => {
    const state = asState({ currentPlayer: 'player', civilizations: { player: { id: 'player', isHuman: true, isEliminated: true } } });
    expect(withLivingHotSeat(state)).toBe(state);
  });
});

describe('playing on after a victory (#1934)', () => {
  function ended(fields: Record<string, unknown>): GameState {
    return asState({ turn: 120, currentPlayer: 'player', ...fields });
  }

  it('clears a Legacy win that leaves rivals standing and reports it', () => {
    const result = clearPlayOnVictory(
      ended({ gameOver: true, winner: 'ai-2', winners: ['ai-2', 'ai-3'], gameOverReason: 'cultural' }), 116);
    expect(result.victory).toEqual({ round: 116, winner: 'ai-2', gameOverReason: 'cultural' });
    expect(result.state).toEqual({ turn: 120, currentPlayer: 'player', gameOver: false, winner: null });
  });

  it('keeps domination and solo defeat final, so they still end the campaign', () => {
    for (const gameOverReason of ['domination', 'all-humans-eliminated']) {
      const state = ended({ gameOver: true, winner: 'ai-1', gameOverReason });
      expect(clearPlayOnVictory(state, 50)).toEqual({ state, victory: null });
    }
  });

  it('leaves a game in progress alone', () => {
    const state = ended({ gameOver: false, winner: null });
    expect(clearPlayOnVictory(state, 10)).toEqual({ state, victory: null });
  });
});

// #1934: a fighter with no base can neither strike nor rebase, so the late-era fixture's loose fighters sat out every
// war while idle-unit exploration walked them to the map's edge. The game bases every aircraft it makes.
describe('aircraft in a simulated campaign (#1934)', () => {
  function withAircraft(type: UnitType, airBase?: GameState['units'][string]['airBase']): GameState {
    const state = createNewGame(undefined, 'fixture-air-check', 'small');
    const anchor = Object.values(state.units).find(unit => unit.owner === state.currentPlayer)!;
    const aircraft = { ...createUnit(type, anchor.owner, anchor.position, state.idCounters), id: 'loose-air', airBase };
    state.units[aircraft.id] = aircraft;
    owned(state.civilizations, anchor.owner).units.push(aircraft.id);
    return state;
  }

  it('rejects a mission aircraft with no base', () => {
    expect(() => assertMissionAircraftBased(withAircraft('wwii_fighter'), 'seed-x'))
      .toThrow(/seed-x: aircraft loose-air \(wwii_fighter\) has no air base/);
  });

  it('accepts a based mission aircraft and a fresh game', () => {
    expect(() => assertMissionAircraftBased(createNewGame(undefined, 'fixture-air-fresh', 'small'), 'seed-y')).not.toThrow();
    expect(() => assertMissionAircraftBased(withAircraft('wwii_fighter', { kind: 'city', cityId: 'city-1' }), 'seed-z')).not.toThrow();
  });
});

describe('campaign window replay harness (#2445)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'conquestoria-window-replay-'));
  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const fastScenario: LongHorizonScenario = {
    seed: 'window-replay-fast',
    challenge: 'standard',
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    turns: 12,
    personalities: ['aggressive', 'diplomatic'],
    lateEra: false,
    stopOnGameOver: true,
    aiPlaysHumanSeats: true,
  };
  const fastWindows: readonly CampaignWindowSpec[] = [
    { id: 'early', afterRound: 2, rounds: 2 },
    { id: 'late', afterRound: 6, rounds: 2 },
  ];

  const sourceRevision = readCurrentSourceRevision();
  const fingerprint = computeCampaignWindowFingerprint();
  const basePackDir = resolveCampaignWindowPackDir(fastScenario.seed, join(tempRoot, 'base'));
  let captured: ReturnType<typeof captureCampaignWindowPack> | undefined;

  function ensureCaptured() {
    captured ??= captureCampaignWindowPack({
      scenario: fastScenario,
      windows: fastWindows,
      packDir: basePackDir,
      sourceRevision,
      fingerprint,
      collectRoundDetails: true,
    });
    return captured;
  }

  function clonePackTo(label: string): string {
    const src = ensureCaptured().packDir;
    const manifestRaw = readFileSync(join(src, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as CampaignWindowPackManifest;
    // Copy manifest and window payloads into an isolated directory for corruption/invalidation mutation tests.
    const targetDir = mkdtempSync(join(tempRoot, `${label}-`));
    writeFileSync(join(targetDir, 'manifest.json'), manifestRaw);
    for (const win of manifest.windows) {
      writeFileSync(join(targetDir, win.payloadFile), readFileSync(join(src, win.payloadFile)));
    }
    return targetDir;
  }

  function expectErrorCode(fn: () => unknown, code: CampaignWindowReplayError['code']): void {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(CampaignWindowReplayError);
      expect((error as CampaignWindowReplayError).code).toBe(code);
      return;
    }
    throw new Error(`expected CampaignWindowReplayError(${code}), but call succeeded`);
  }

  it('matches uninterrupted state, AI traces and ordered events at every replayed round and marks partial evidence', () => {
    const cap = ensureCaptured();
    expect(cap.manifest.formatVersion).toBe(CAMPAIGN_WINDOW_FORMAT_VERSION);
    expect(cap.manifest.harnessVersion).toBe(CAMPAIGN_WINDOW_HARNESS_VERSION);
    expect(cap.manifest.saveSchemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
    expect(cap.manifest.sourceRevision).toBe(sourceRevision);
    expect(cap.manifest.fingerprint).toBe(fingerprint);
    expect(cap.manifest.generation.roundsSimulated).toBe(8);
    expect(cap.generationMs).toBeGreaterThan(0);

    const replay = replayCampaignWindowPack({
      scenario: fastScenario,
      windows: fastWindows,
      packDir: cap.packDir,
      mode: 'reproduce-baseline',
      expectedSourceRevision: sourceRevision,
      expectedFingerprint: fingerprint,
      collectRoundDetails: true,
    });

    expect(replay.cacheHit).toBe(true);
    expect(replay.generationMs).toBe(0);
    expect(replay.manifestGenerationCost.totalMs).toBe(cap.manifest.generation.totalMs);
    expect(replay.evidence.partialEvidence).toBe(true);
    expect(replay.evidence.satisfiesFullCampaignGate).toBe(false);
    expect(replay.evidence.interveningRoundsVerified).toBe(false);
    expect(replay.windows.map(w => w.windowId)).toEqual(['early', 'late']);

    for (const win of replay.windows) {
      expect(win.parity.matched).toBe(true);
      expect(win.parity.mismatches).toEqual([]);
      expect(win.evidence.partialEvidence).toBe(true);
      expect(win.evidence.satisfiesFullCampaignGate).toBe(false);
      expect(win.timings.phases.worldgenMs).toBe(0);
      expect(win.timings.phases.snapshotRestoreMs).toBe(win.restoreMs);

      for (const detail of win.roundDetails ?? []) {
        const uninterrupted = cap.roundDetailsByRound?.get(detail.round);
        expect(uninterrupted, `missing uninterrupted reference for round ${detail.round}`).toBeDefined();
        expect(firstSimulationDivergence(detail.state, uninterrupted!.state)).toBeNull();
        expect(digestSimulationState(detail.state)).toBe(digestSimulationState(uninterrupted!.state));
        expect(digestRoundTraces(detail.traces)).toBe(digestRoundTraces(uninterrupted!.traces));
        expect(detail.traces).toEqual(uninterrupted!.traces);
        expect(digestRoundEvents(detail.events)).toBe(digestRoundEvents(uninterrupted!.events));
        expect(detail.events).toEqual(uninterrupted!.events);
      }
    }
  }, 60_000);

  it('is repeatable and produces identical results when windows run independently or in reversed order', () => {
    const cap = ensureCaptured();
    const first = replayCampaignWindowPack({
      scenario: fastScenario,
      packDir: cap.packDir,
      mode: 'reproduce-baseline',
      expectedSourceRevision: sourceRevision,
      expectedFingerprint: fingerprint,
    });
    const second = replayCampaignWindowPack({
      scenario: fastScenario,
      packDir: cap.packDir,
      mode: 'reproduce-baseline',
      expectedSourceRevision: sourceRevision,
      expectedFingerprint: fingerprint,
    });
    const reversed = replayCampaignWindowPack({
      scenario: fastScenario,
      packDir: cap.packDir,
      windowIds: ['late', 'early'],
      mode: 'reproduce-baseline',
      expectedSourceRevision: sourceRevision,
      expectedFingerprint: fingerprint,
    });
    const lateOnly = replayCampaignWindowPack({
      scenario: fastScenario,
      packDir: cap.packDir,
      windowIds: ['late'],
      mode: 'reproduce-baseline',
      expectedSourceRevision: sourceRevision,
      expectedFingerprint: fingerprint,
    });

    expect(second.windows.map(w => w.rounds)).toEqual(first.windows.map(w => w.rounds));
    expect(reversed.windows.map(w => w.windowId)).toEqual(['late', 'early']);
    expect(reversed.windows[0]!.rounds).toEqual(first.windows[1]!.rounds);
    expect(reversed.windows[1]!.rounds).toEqual(first.windows[0]!.rounds);
    expect(lateOnly.windows).toHaveLength(1);
    expect(lateOnly.windows[0]!.rounds).toEqual(first.windows[1]!.rounds);

    // Replaying the same LoadedCampaignWindow directly twice must not mutate its input state.
    const loaded = loadCampaignWindowPack(cap.packDir, {
      mode: 'reproduce-baseline',
      expectedScenario: fastScenario,
      windowIds: ['early'],
      expectedSourceRevision: sourceRevision,
      expectedFingerprint: fingerprint,
    });
    const beforeStateDigest = digestSimulationState(loaded.windows[0]!.state);
    const runA = replayCampaignWindow(loaded.windows[0]!, {
      scenario: fastScenario,
      mode: 'reproduce-baseline',
      staleBaseline: false,
      warnings: [],
    });
    const runB = replayCampaignWindow(loaded.windows[0]!, {
      scenario: fastScenario,
      mode: 'reproduce-baseline',
      staleBaseline: false,
      warnings: [],
    });
    expect(digestSimulationState(loaded.windows[0]!.state)).toBe(beforeStateDigest);
    expect(runB.rounds).toEqual(runA.rounds);
  }, 60_000);

  it('detects a known AI regression via trace/state/event mismatch', () => {
    const cap = ensureCaptured();
    // Perturb AI planning to drop primary plans — simulates an AI regression while staying invariant-legal.
    const regressedOptions = {
      prepare: (state: GameState, civId: string) => {
        const prepared = prepareMajorCivStrategicPlan(state, civId);
        return {
          ...prepared,
          portfolio: { ...prepared.portfolio, primaryPlan: null },
          traces: [
            ...prepared.traces,
            {
              actorId: civId,
              turn: state.turn,
              decision: 'objective' as const,
              selectedId: null,
              candidates: [],
              why: null,
            },
          ],
        };
      },
    };

    expectErrorCode(
      () => replayCampaignWindowPack({
        scenario: fastScenario,
        packDir: cap.packDir,
        windowIds: ['early'],
        mode: 'reproduce-baseline',
        expectedSourceRevision: sourceRevision,
        expectedFingerprint: fingerprint,
        majorRoundOptions: regressedOptions,
      }),
      'PARITY_MISMATCH',
    );

    const compared = replayCampaignWindowPack({
      scenario: fastScenario,
      packDir: cap.packDir,
      windowIds: ['early'],
      mode: 'compare-changed-code',
      expectedSourceRevision: 'different-revision',
      expectedFingerprint: 'different-fingerprint',
      majorRoundOptions: regressedOptions,
    });
    expect(compared.windows[0]!.parity.matched).toBe(false);
    expect(compared.windows[0]!.parity.mismatches.some(m => m.field === 'tracesDigest')).toBe(true);
    expect(compared.evidence.staleBaseline).toBe(true);
    expect(compared.evidence.warnings.length).toBeGreaterThan(0);
  }, 60_000);

  it('rejects missing, corrupt, checksum-mismatched, incompatible, and stale inputs appropriately', () => {
    const cap = ensureCaptured();

    // Missing pack fails explicitly unless generateIfMissing is set.
    expectErrorCode(
      () => replayCampaignWindowPack({
        scenario: fastScenario,
        packDir: join(tempRoot, 'does-not-exist'),
        mode: 'reproduce-baseline',
      }),
      'MISSING_PACK',
    );

    // Corrupt manifest JSON.
    const corruptManifestDir = clonePackTo('corrupt-manifest');
    writeFileSync(join(corruptManifestDir, 'manifest.json'), '{not-valid-json');
    expectErrorCode(() => loadCampaignWindowPack(corruptManifestDir), 'CORRUPT_MANIFEST');

    // Payload byte flip fails checksum check.
    const badChecksumDir = clonePackTo('bad-checksum');
    const firstPayload = cap.manifest.windows[0]!.payloadFile;
    const raw = Buffer.from(readFileSync(join(badChecksumDir, firstPayload)));
    raw[0] = raw[0]! ^ 0xff;
    writeFileSync(join(badChecksumDir, firstPayload), raw);
    expectErrorCode(
      () => loadCampaignWindowPack(badChecksumDir, {
        expectedSourceRevision: sourceRevision,
        expectedFingerprint: fingerprint,
      }),
      'CHECKSUM_MISMATCH',
    );

    // Invalid v8 payload even if manifest checksum was forged.
    const forgedCorruptDir = clonePackTo('corrupt-payload');
    const badBytes = serialize({ formatVersion: 999, windowId: 'wrong', afterRound: -1 });
    writeFileSync(join(forgedCorruptDir, firstPayload), badBytes);
    const forgedManifest = JSON.parse(readFileSync(join(forgedCorruptDir, 'manifest.json'), 'utf8')) as CampaignWindowPackManifest;
    const patchedWindows = forgedManifest.windows.map((win, idx) => (idx === 0
      ? { ...win, payloadSha256: createHash('sha256').update(badBytes).digest('hex'), payloadBytes: badBytes.byteLength }
      : win));
    writeFileSync(join(forgedCorruptDir, 'manifest.json'), JSON.stringify({ ...forgedManifest, windows: patchedWindows }));
    expectErrorCode(
      () => loadCampaignWindowPack(forgedCorruptDir, {
        expectedSourceRevision: sourceRevision,
        expectedFingerprint: fingerprint,
      }),
      'CORRUPT_PAYLOAD',
    );

    // Incompatible schema, harness, v8, scenario, and missing window are rejected in BOTH modes.
    for (const mode of ['reproduce-baseline', 'compare-changed-code'] as const) {
      expectErrorCode(
        () => loadCampaignWindowPack(cap.packDir, {
          mode,
          expectedSaveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION + 1,
          expectedSourceRevision: sourceRevision,
          expectedFingerprint: fingerprint,
        }),
        'INCOMPATIBLE_SCHEMA',
      );
      expectErrorCode(
        () => loadCampaignWindowPack(cap.packDir, {
          mode,
          expectedHarnessVersion: CAMPAIGN_WINDOW_HARNESS_VERSION + 1,
          expectedSourceRevision: sourceRevision,
          expectedFingerprint: fingerprint,
        }),
        'INCOMPATIBLE_HARNESS',
      );
      expectErrorCode(
        () => loadCampaignWindowPack(cap.packDir, {
          mode,
          expectedV8Version: '0.0.0-mismatch',
          expectedSourceRevision: sourceRevision,
          expectedFingerprint: fingerprint,
        }),
        'INCOMPATIBLE_V8',
      );
      expectErrorCode(
        () => loadCampaignWindowPack(cap.packDir, {
          mode,
          expectedScenario: { ...fastScenario, challenge: 'veteran' },
          expectedSourceRevision: sourceRevision,
          expectedFingerprint: fingerprint,
        }),
        'SCENARIO_MISMATCH',
      );
      expectErrorCode(
        () => loadCampaignWindowPack(cap.packDir, {
          mode,
          windowIds: ['nonexistent'],
          expectedSourceRevision: sourceRevision,
          expectedFingerprint: fingerprint,
        }),
        'MISSING_WINDOW',
      );
    }

    // Stale fingerprint or source revision fails in reproduce-baseline, but is allowed with warning in compare-changed-code.
    expectErrorCode(
      () => loadCampaignWindowPack(cap.packDir, {
        mode: 'reproduce-baseline',
        expectedSourceRevision: sourceRevision,
        expectedFingerprint: 'stale-fingerprint',
      }),
      'STALE_FINGERPRINT',
    );
    expectErrorCode(
      () => loadCampaignWindowPack(cap.packDir, {
        mode: 'reproduce-baseline',
        expectedSourceRevision: 'stale-revision',
        expectedFingerprint: fingerprint,
      }),
      'STALE_REVISION',
    );

    const compareLoaded = loadCampaignWindowPack(cap.packDir, {
      mode: 'compare-changed-code',
      expectedSourceRevision: 'new-revision',
      expectedFingerprint: 'new-fingerprint',
    });
    expect(compareLoaded.staleBaseline).toBe(true);
    expect(compareLoaded.warnings[0]).toMatch(/fresh full campaign/i);
  });
});

