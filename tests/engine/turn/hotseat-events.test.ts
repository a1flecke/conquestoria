import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import {
  withCollectedEvent,
  withCollectedCouncilInterrupt,
  getEventsForPlayer,
  clearEventsForPlayer,
  generateSummary,
  projectVisibleEventsSinceLastTurn,
  acknowledgeTurnHandoffSummary,
} from '@/engine/turn/hotseat-events';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { serializeSaveFile, parseSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { createEmptyOpponentAIState } from '@/domain/civs/empty-opponent-ai-state.catalog';
import type { GameEvent } from '@/core/types';
import { ownedOpponentAI } from '../../helpers/owned-state';

describe('hotseat-events', () => {
  it('withCollectedEvent queues an event for a player without writing the input (#1996)', () => {
    const pending: Record<string, GameEvent[]> = Object.freeze({
      'player-1': Object.freeze([{ type: 'test', message: 'old', turn: 4 }]) as GameEvent[],
    });
    const next = withCollectedEvent(pending, 'player-1', { type: 'city:grew', message: 'City grew', turn: 5 });
    expect(next['player-1']).toHaveLength(2);
    expect(pending['player-1']).toHaveLength(1);
  });

  it('getEventsForPlayer returns empty array when no events', () => {
    expect(getEventsForPlayer({}, 'player-1')).toEqual([]);
  });

  it('clearEventsForPlayer removes events for that player only', () => {
    const pending: Record<string, GameEvent[]> = {
      'player-1': [{ type: 'test', message: 'hi', turn: 1 }],
      'player-2': [{ type: 'test', message: 'yo', turn: 1 }],
    };
    const next = clearEventsForPlayer(pending, 'player-1');
    expect(next['player-1']).toHaveLength(0);
    expect(next['player-2']).toEqual(pending['player-2']);
    expect(pending['player-1']).toHaveLength(1);
  });

  it('generateSummary produces summary from game state', () => {
    const state = createNewGame(undefined, 'summary-test');
    const summary = generateSummary(state, 'player');
    expect(summary.turn).toBe(1);
    expect(summary.era).toBe(1);
    expect(typeof summary.gold).toBe('number');
    expect(typeof summary.cities).toBe('number');
    expect(typeof summary.units).toBe('number');
  });

  it('collects council interrupts for the intended viewer only', () => {
    const pending = withCollectedCouncilInterrupt({}, 'player-2', {
      civId: 'player-2',
      advisor: 'treasurer',
      summary: 'We are running low on food.',
      sourceCardId: 'food-warning',
    }, 6);

    expect(pending['player-2']).toEqual([
      { type: 'council:interrupt', message: 'We are running low on food.', turn: 6 },
    ]);
    expect(pending['player-1']).toBeUndefined();
  });

  it('collects council callbacks for the intended viewer only', () => {
    const pending = withCollectedEvent({}, 'player-2', {
      type: 'council:interrupt',
      message: 'The scholar remembers the archive plan.',
      turn: 9,
    });

    expect(getEventsForPlayer(pending, 'player-2')).toContainEqual({
      type: 'council:interrupt',
      message: 'The scholar remembers the archive plan.',
      turn: 9,
    });
    expect(getEventsForPlayer(pending, 'player-1')).toEqual([]);
  });

  it('acknowledges multiple warning rows with one post-handoff cue and does not replay after reload', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    }, 'handoff-ack');
    state.opponentAI = createEmptyOpponentAIState();
    ownedOpponentAI(state).pressureByCiv['player-2'] = {
      activeIndependentThreatIds: [],
      recoveryUntilTurn: 0,
      lastResolvedThreatTurn: null,
      lastWarningTurnByKey: {},
      lastStrategicAudioTurn: null,
    };
    state.pendingEvents = {
      'player-2': [
        { type: 'ai:strategic-warning', message: 'Warning one', turn: state.turn },
        { type: 'ai:strategic-warning', message: 'Warning two', turn: state.turn },
      ],
    };
    const summary = generateSummary(state, 'player-2');

    const first = acknowledgeTurnHandoffSummary(state, 'player-2', summary);
    const reloadedSummary = generateSummary(first.state, 'player-2');
    const replay = acknowledgeTurnHandoffSummary(first.state, 'player-2', {
      ...summary,
      events: summary.events,
    });

    expect(first.playStrategicWarningAudio).toBe(true);
    expect(first.state.pendingEvents?.['player-2']).toEqual([]);
    expect(fixtureValue(first.state.opponentAI!.pressureByCiv['player-2']).lastStrategicAudioTurn)
      .toBe(summary.turn);
    expect(reloadedSummary.events).toEqual([]);
    expect(replay.playStrategicWarningAudio).toBe(false);
  });

  it('derives visibleEventsSinceLastTurn with viewer authorization, rejects legacy-untrusted events, uses own era, and survives reload (#2470)', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    }, 'm33-visible-since-last-turn');
    // Global state.era is ahead of player-1's own tech era
    state.era = 4;
    state.pendingEvents = {
      'player-1': [
        { type: 'combat:resolved', message: 'Observed skirmish', turn: 2, visibleToViewerIds: ['player-1'], trust: 'observed' },
        { type: 'combat:resolved', message: 'Hidden battle in fog', turn: 2, visibleToViewerIds: ['player-2'], trust: 'observed' },
        { type: 'legacy:redacted', message: 'Untrusted legacy secret', turn: 1, trust: 'legacy-untrusted' },
      ],
      'player-2': [
        { type: 'combat:resolved', message: 'Bob observed skirmish', turn: 2, visibleToViewerIds: ['player-2'], trust: 'observed' },
      ],
    };

    const p1Summary = generateSummary(state, 'player-1');
    expect(p1Summary.era).toBe(1);
    expect(p1Summary.visibleEventsSinceLastTurn).toHaveLength(1);
    expect(p1Summary.visibleEventsSinceLastTurn[0]!.message).toBe('Observed skirmish');
    expect(p1Summary.events).toEqual(p1Summary.visibleEventsSinceLastTurn);

    // Observer / unknown / eliminated viewers get empty visibleEventsSinceLastTurn
    expect(projectVisibleEventsSinceLastTurn(state, 'observer')).toEqual([]);
    const eliminated = {
      ...state,
      civilizations: {
        ...state.civilizations,
        'player-1': { ...state.civilizations['player-1']!, isEliminated: true },
      },
    };
    expect(projectVisibleEventsSinceLastTurn(eliminated, 'player-1')).toEqual([]);

    // Save/reload persistence preserves event-time authorization and continues rejecting untrusted legacy history
    const serialized = serializeSaveFile(state);
    const parsed = parseSaveFile(serialized);
    expect(parsed.status).toBe('success');
    if (parsed.status !== 'success') return;
    const reloaded = normalizeLoadedState(parsed.state);
    const p1Reloaded = generateSummary(reloaded, 'player-1');
    expect(p1Reloaded.visibleEventsSinceLastTurn.map(e => e.message)).toEqual(['Observed skirmish']);
    expect(generateSummary(reloaded, 'player-2').visibleEventsSinceLastTurn.map(e => e.message)).toEqual(['Bob observed skirmish']);
  });
});
