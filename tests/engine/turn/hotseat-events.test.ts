import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import {
  withCollectedEvent,
  withCollectedCouncilInterrupt,
  getEventsForPlayer,
  clearEventsForPlayer,
  generateSummary,
  acknowledgeTurnHandoffSummary,
} from '@/engine/turn/hotseat-events';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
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
});
