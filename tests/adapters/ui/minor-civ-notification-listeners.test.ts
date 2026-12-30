import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus, publish } from '@/kernel/event-bus';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import type { GameState, Quest } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { minorCivQuestTransitionEvents } from '@/domain/minor-civs/quest-chain.queries';
import { registerMinorCivNotificationListeners } from '@/adapters/ui/minor-civ-notification-listeners';
import { createNotificationDelivery } from '@/application/notification-delivery';

function getFirstMinorCivId(state: GameState): string {
  return Object.keys(state.minorCivs)[0]!;
}

function discoverMinorCiv(state: GameState, viewerCivId: string, minorCivId: string): void {
  const city = state.cities[fixtureValue(state.minorCivs[minorCivId]).cityId];
  owned(owned(state.civilizations, viewerCivId), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'fog';
}

function hotSeatState(seed: string): WorkingState {
  const state = createHotSeatGame({
    playerCount: 2,
    mapSize: 'small',
    players: [
      { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
      { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
    ],
  }, seed);
  state.currentPlayer = 'player-1';
  state.pendingEvents = {};
  return state;
}

/** The listeners wired to the real delivery contract (#551), as `main.ts` wires them. */
function wire(getState: () => GameState) {
  const bus = new EventBus();
  const toast = vi.fn();
  const delivery = createNotificationDelivery({ getState, recordBookkeeping: next => Object.assign(getState(), next), toast, isSuppressed: () => false });
  const delivered: Array<[string, string]> = [];
  registerMinorCivNotificationListeners(bus, getState, {
    appendToCivLog: (civId, message, ...rest) => {
      delivered.push([civId, message]);
      delivery.deliver(civId, message, ...rest);
    },
  });
  return { bus, toast, delivered };
}

const giftQuest = (turn: number): Quest => ({
  id: 'quest-gold', type: 'gift_gold', description: 'Gift 25 gold',
  target: { type: 'gift_gold', amount: 25 }, reward: { relationshipBonus: 20 },
  progress: 0, status: 'active', turnIssued: turn, expiresOnTurn: turn + 20,
});

describe('minor-civ notification listeners', () => {
  it('routes destroyed notifications to every civ with viewer-specific redaction', () => {
    const state = hotSeatState('mc-destroyed-listener');
    const minorCivId = getFirstMinorCivId(state);
    discoverMinorCiv(state, 'player-1', minorCivId);
    const { bus, toast, delivered } = wire(() => state);

    bus.emit('minor-civ:destroyed', { minorCivId, conquerorId: 'player-1' });

    const byCiv = Object.fromEntries(delivered);
    expect(byCiv['player-1']).toBeDefined();
    expect(byCiv['player-1']).not.toBe('A city-state has fallen!');
    expect(byCiv['player-2']).toBe('A city-state has fallen!');
    // The active viewer is told now; the other seat finds it in its handoff summary.
    expect(toast).toHaveBeenCalledWith(byCiv['player-1'], expect.anything(), undefined, undefined);
    expect(state.pendingEvents?.['player-1']).toBeUndefined();
    expect(state.pendingEvents?.['player-2']?.map(event => event.message)).toEqual(['A city-state has fallen!']);
  });

  it('routes quest-completed notifications to the affected major civ only, even when that civ is not current player', () => {
    const state = createNewGame(undefined, 'mc-quest-complete-listener', 'small');
    state.pendingEvents = {};
    const minorCivId = getFirstMinorCivId(state);
    const otherMajorId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    discoverMinorCiv(state, otherMajorId, minorCivId);
    const { bus, delivered } = wire(() => state);

    bus.emit('minor-civ:quest-completed', {
      majorCivId: otherMajorId,
      minorCivId,
      quest: { ...giftQuest(1), progress: 25, status: 'completed' },
      reward: { relationshipBonus: 20, gold: 50, science: 10 },
    });

    expect(delivered.map(([civId]) => civId)).toEqual([otherMajorId]);
  });

  it('queues a relationship-threshold notice only for its affected non-current hot-seat civ', () => {
    const state = hotSeatState('mc-threshold-listener-hot-seat');
    const minorCivId = getFirstMinorCivId(state);
    discoverMinorCiv(state, 'player-2', minorCivId);
    const { bus } = wire(() => state);

    bus.emit('minor-civ:relationship-threshold', { majorCivId: 'player-2', minorCivId, newStatus: 'friendly' });

    expect(state.pendingEvents?.['player-2']).toEqual([expect.objectContaining({ turn: state.turn })]);
    expect(state.pendingEvents?.['player-1']).toBeUndefined();
  });

  it('reads the state the session holds when the event is delivered (#1934)', () => {
    // A completed round's events are delivered after its state is adopted: what the viewer knows then decides.
    const emitted = hotSeatState('mc-delivery-time-state');
    const adopted = structuredClone(emitted);
    const minorCivId = getFirstMinorCivId(adopted);
    discoverMinorCiv(adopted, 'player-2', minorCivId);
    let current = emitted;
    const { bus, delivered } = wire(() => current);
    current = adopted;

    bus.emit('minor-civ:quest-issued', { majorCivId: 'player-2', minorCivId, quest: giftQuest(adopted.turn) });

    expect(delivered.map(([civId]) => civId)).toEqual(['player-2']);
    expect(adopted.pendingEvents?.['player-2']).toHaveLength(1);
    expect(emitted.pendingEvents?.['player-2']).toBeUndefined();
  });

  it('queues each notice once, and only for a human seat that is not viewing (#1934)', () => {
    // Before #1934 the listener queued its own handoff entry besides the delivery's, so the waiting seat saw
    // evolved/destroyed notices twice, the viewing seat found its own notices again at its next handoff, and AI civs
    // collected entries no seat ever drains.
    const state = hotSeatState('mc-queue-once');
    const minorCivId = getFirstMinorCivId(state);
    for (const civId of Object.keys(state.civilizations)) discoverMinorCiv(state, civId, minorCivId);
    const { bus } = wire(() => state);

    bus.emit('minor-civ:evolved', { campId: 'camp-1', minorCivId, position: { q: 0, r: 0 } });
    bus.emit('minor-civ:destroyed', { minorCivId, conquerorId: 'player-1' });
    bus.emit('minor-civ:quest-issued', { majorCivId: 'player-1', minorCivId, quest: giftQuest(state.turn) });
    bus.emit('minor-civ:quest-issued', { majorCivId: 'player-2', minorCivId, quest: giftQuest(state.turn) });

    expect(Object.keys(state.pendingEvents ?? {})).toEqual(['player-2']);
    expect(state.pendingEvents!['player-2']).toHaveLength(3);
  });

  it('reports each quest transition as itself, not as an expiry (#1934)', () => {
    // The transition kind used to ride in the payload and replace the event type, so the notice builder fell through
    // to its last case: every progressed, retargeted, pending, cancelled and alliance-broken notice read "has expired".
    const state = createNewGame(undefined, 'mc-quest-transition-kinds', 'small');
    const minorCivId = getFirstMinorCivId(state);
    discoverMinorCiv(state, 'player', minorCivId);
    const { bus, delivered } = wire(() => state);
    const quest = giftQuest(state.turn);
    const at = { majorCivId: 'player', minorCivId };
    const chain = { ...at, chainId: 'chain-1', stepIndex: 0 as const };

    publish(bus, minorCivQuestTransitionEvents([
      { type: 'issued', ...at, quest },
      { type: 'progressed', ...at, quest },
      { type: 'retargeted', ...at, quest },
      { type: 'pending', ...chain },
      { type: 'cancelled', ...chain },
      { type: 'completed', ...at, quest, reward: { relationshipBonus: 20 } },
      { type: 'allied', ...at, chainId: 'chain-1' },
      { type: 'alliance-broken', ...at, chainId: 'chain-1' },
      { type: 'expired', ...at, quest },
    ]));

    const messages = delivered.map(([, message]) => message);
    expect(messages).toHaveLength(9);
    expect(messages.filter(message => message.includes('has expired'))).toEqual([messages[8]]);
    expect(messages[1]).toMatch(/^Progress for /);
    expect(messages[2]).toMatch(/updated your objective/);
    expect(messages[3]).toMatch(/preparing your next alliance objective/);
    expect(messages[4]).toMatch(/could not offer a feasible alliance objective/);
    expect(messages[7]).toMatch(/durable alliance .* has been broken/);
  });

  it('routes city-state economy production to eligible hot-seat viewers only', () => {
    const state = hotSeatState('minor-economy-hotseat-notify');
    state.currentPlayer = 'player-2';
    const minorCivId = getFirstMinorCivId(state);
    const minorCiv = state.minorCivs[minorCivId];
    const city = state.cities[fixtureValue(minorCiv).cityId];
    discoverMinorCiv(state, 'player-1', minorCivId);
    const { bus, delivered } = wire(() => state);

    bus.emit('minor-civ:production-completed', { minorCivId: fixtureValue(minorCiv).id, cityId: fixtureValue(city).id, itemId: 'warrior', itemClass: 'unit' });

    expect(delivered.map(([civId]) => civId)).toEqual(['player-1']);
    expect(state.pendingEvents?.['player-1']).toHaveLength(1);
    expect(state.pendingEvents?.['player-2']).toBeUndefined();
  });
});
