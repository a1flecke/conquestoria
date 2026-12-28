import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameEvents, GameState } from '@/core/types';
import { createSpyFromUnit, embedSpy } from '@/systems/espionage-system';
import { runCounterIntelSweep, SWEEP_DENIAL_MESSAGES } from '@/systems/espionage-turn';
import { getRelationship } from '@/domain/civs/diplomacy.queries';

// A sweep detected enemy spies and nothing happened to them: the detected ids reached only a toast, the
// infiltrator kept working, and its owner was never told. A detected spy is now expelled the way a spy
// caught failing a mission is: sent home on cooldown, with both civilizations' relations worse for it.
function sweepFixture(seed: string, sweeperExperience = 100): { state: GameState; cityId: string } {
  const state = createNewGame(undefined, seed, 'small');
  const cityId = 'city-swept';
  let ownerEsp = { ...fixtureValue(state.espionage!.player), maxSpies: 1 };
  ({ state: ownerEsp } = createSpyFromUnit(ownerEsp, 'spy-own', 'player', 'spy_scout', 'seed'));
  ownerEsp = { ...ownerEsp, spies: { 'spy-own': { ...fixtureValue(ownerEsp.spies['spy-own']), experience: sweeperExperience } } };
  ownerEsp = embedSpy(ownerEsp, 'spy-own', cityId, { q: 0, r: 0 });
  let enemyEsp = { ...fixtureValue(state.espionage!['ai-1']), maxSpies: 1 };
  ({ state: enemyEsp } = createSpyFromUnit(enemyEsp, 'spy-enemy', 'ai-1', 'spy_scout', 'seed2'));
  enemyEsp = {
    ...enemyEsp,
    spies: {
      'spy-enemy': {
        ...fixtureValue(fixtureValue(enemyEsp.spies)['spy-enemy']), status: 'stationed', currentMission: null, infiltrationCityId: cityId,
        targetCivId: 'player', targetCityId: cityId, position: { q: 0, r: 0 },
      },
    },
  };
  return { state: { ...state, espionage: { ...state.espionage, player: ownerEsp, 'ai-1': enemyEsp } }, cityId };
}

/** First turn whose sweep detects the infiltrator: detection is a 70% draw at experience 100, seeded by spy and turn. */
function detectingFixture(): { state: GameState; cityId: string } {
  for (let turn = 1; turn <= 30; turn++) {
    const fixture = sweepFixture('sweep-expel');
    fixture.state = { ...fixture.state, turn };
    const result = runCounterIntelSweep(fixture.state, 'player', 'spy-own');
    if (result.ok && result.expelledSpyIds.length > 0) return fixture;
  }
  throw new Error('no seed detected the infiltrator');
}

describe('runCounterIntelSweep', () => {
  it('expels a detected infiltrator: home on cooldown, out of the city', () => {
    const { state } = detectingFixture();

    const result = runCounterIntelSweep(state, 'player', 'spy-own');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.expelledSpyIds).toEqual(['spy-enemy']);
    expect(fixtureValue(result.state.espionage!['ai-1']).spies['spy-enemy']).toMatchObject({
      status: 'cooldown', cooldownTurns: 5, infiltrationCityId: null, targetCivId: null, targetCityId: null,
    });
    expect(fixtureValue(fixtureValue(result.state.espionage!.player).spies['spy-own']).lastSweepTurn).toBe(state.turn);
  });

  it('worsens relations both ways, like an expulsion after a failed mission', () => {
    const { state } = detectingFixture();
    const result = runCounterIntelSweep(state, 'player', 'spy-own');
    if (!result.ok) throw new Error('sweep refused');

    expect(getRelationship(fixtureValue(result.state.civilizations.player).diplomacy, 'ai-1'))
      .toBeLessThan(getRelationship(fixtureValue(state.civilizations.player).diplomacy, 'ai-1'));
    expect(getRelationship(fixtureValue(result.state.civilizations['ai-1']).diplomacy, 'player'))
      .toBeLessThan(getRelationship(fixtureValue(state.civilizations['ai-1']).diplomacy, 'player'));
  });

  it('tells the expelled spy\'s owner', () => {
    const { state } = detectingFixture();
    const bus = new EventBus();
    const seen: GameEvents['espionage:spy-expelled'][] = [];
    bus.on('espionage:spy-expelled', event => seen.push(event));

    runCounterIntelSweep(state, 'player', 'spy-own', bus);

    expect(seen).toEqual([expect.objectContaining({ civId: 'ai-1', spyId: 'spy-enemy', fromCivId: 'player', cooldownTurns: 5 })]);
  });

  it('leaves the input state untouched', () => {
    const { state } = detectingFixture();
    const before = structuredClone(state);
    runCounterIntelSweep(state, 'player', 'spy-own');
    expect(state).toEqual(before);
  });

  it('refuses a second sweep in the same turn, with copy', () => {
    const { state } = sweepFixture('sweep-twice');
    const first = runCounterIntelSweep(state, 'player', 'spy-own');
    if (!first.ok) throw new Error('first sweep refused');

    const second = runCounterIntelSweep(first.state, 'player', 'spy-own');

    expect(second).toEqual({ ok: false, reason: 'already-swept' });
    expect(SWEEP_DENIAL_MESSAGES['already-swept']).toMatch(/\S/);
  });

  it('refuses a spy that is not embedded at home', () => {
    const { state } = sweepFixture('sweep-not-embedded');
    expect(runCounterIntelSweep(state, 'player', 'no-such-spy')).toEqual({ ok: false, reason: 'no-spy' });
    expect(runCounterIntelSweep(state, 'ai-1', 'spy-enemy')).toEqual({ ok: false, reason: 'not-embedded' });
  });

  it('sanitizes non-finite spy experience in sweeps and non-finite cooldown/mission/xp fields in processSpyTurn', async () => {
    const { attemptSweep } = await import('@/systems/espionage-counterintel');
    const { processSpyTurn } = await import('@/systems/espionage-turn');
    const { state } = sweepFixture('sweep-nan-exp', Number.NaN);
    const ownerEsp = fixtureValue(state.espionage!.player);
    let detected = false;
    for (let i = 0; i < 30 && !detected; i++) {
      const sweepRes = attemptSweep(ownerEsp, 'spy-own', `nan-exp-seed-${i}`, state);
      if (sweepRes.detectedSpyIds.includes('spy-enemy')) detected = true;
    }
    expect(detected).toBe(true);

    const sweeper = fixtureValue(ownerEsp.spies['spy-own']);
    const cooldownEsp = {
      ...ownerEsp,
      spies: {
        'spy-own': {
          ...sweeper,
          status: 'cooldown' as const,
          currentMission: null,
          cooldownTurns: Number.NaN,
          experience: Number.NaN,
        },
      },
    };
    const afterCooldown = processSpyTurn(cooldownEsp, 'cooldown-seed', Number.NaN);
    expect(afterCooldown.state.spies['spy-own']?.status).toBe('idle');
    expect(afterCooldown.state.spies['spy-own']?.cooldownTurns).toBe(0);

    const missionEsp = {
      ...ownerEsp,
      spies: {
        'spy-own': {
          ...sweeper,
          status: 'on_mission' as const,
          experience: Number.NaN,
          currentMission: {
            type: 'gather_intel' as const,
            targetCivId: 'ai-1',
            targetCityId: 'city-swept',
            turnsRemaining: Number.NaN,
            turnsTotal: 3,
          },
        },
      },
    };
    const afterMission = processSpyTurn(missionEsp, 'mission-seed', Number.NaN);
    expect(afterMission.events.length).toBeGreaterThan(0);
    expect(Number.isFinite(afterMission.state.spies['spy-own']?.experience)).toBe(true);
  });

  it('sanitizes non-finite civ gold during bribe_official gold transfer', async () => {
    const { processEspionageTurn } = await import('@/systems/espionage-turn');
    const { EventBus } = await import('@/kernel/event-bus');
    const { state } = sweepFixture('bribe-nan-gold');
    const playerEsp = fixtureValue(state.espionage!.player);
    const spy = fixtureValue(playerEsp.spies['spy-own']);
    const targetCityId = Object.keys(state.cities).find(id => state.cities[id]?.owner === 'ai-1') ?? 'city-swept';
    const nextState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...fixtureValue(state.civilizations.player), gold: Number.NaN },
        'ai-1': { ...fixtureValue(state.civilizations['ai-1']), gold: Number.NaN },
      },
      espionage: {
        ...state.espionage,
        player: {
          ...playerEsp,
          spies: {
            'spy-own': {
              ...spy,
              status: 'on_mission' as const,
              experience: 100,
              targetCivId: 'ai-1',
              targetCityId,
              currentMission: {
                type: 'bribe_official' as const,
                targetCivId: 'ai-1',
                targetCityId,
                turnsRemaining: 1,
                turnsTotal: 3,
              },
            },
          },
        },
      },
    };
    const processed = processEspionageTurn(nextState, new EventBus());
    expect(processed.civilizations.player?.id).toBe('player');
    expect(processed.civilizations['ai-1']?.id).toBe('ai-1');

    const withNanThreat: GameState = {
      ...nextState,
      espionage: {
        ...nextState.espionage,
        player: {
          ...playerEsp,
          detectedThreats: {
            'threat-nan': {
              cityId: targetCityId,
              foreignCivId: 'ai-1',
              detectedTurn: 1,
              expiresOnTurn: Number.NaN,
            },
          },
        },
      },
    };
    const afterPrune = processEspionageTurn(withNanThreat, new EventBus());
    expect(afterPrune.espionage?.player?.detectedThreats ?? {}).toEqual({});
  });
});
