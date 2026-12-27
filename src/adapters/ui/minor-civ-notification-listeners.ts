import type { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { getMinorCivNotification } from '@/adapters/ui/minor-civ-notifications';
import type { MinorCivNotificationEvent } from '@/adapters/ui/minor-civ-notifications';
import type { NotificationSink } from '@/application/notification-routes/notification-sink';

interface MinorCivNotificationListenerOptions {
  appendToCivLog: NotificationSink;
}

/**
 * Minor-civ events carry no `GameState` (#1934): a listener reads the state the session holds when the event is
 * delivered. A completed round's events are delivered after the round's state is adopted, so that is the state the
 * player is about to see. Delivery (`appendToCivLog`, the #551 contract) logs, toasts and queues the hot-seat handoff
 * entry; a listener never queues one itself.
 */
export function registerMinorCivNotificationListeners(
  bus: EventBus,
  getState: () => GameState,
  options: MinorCivNotificationListenerOptions,
): void {
  const { appendToCivLog } = options;
  const notify = (state: GameState, civId: string, event: MinorCivNotificationEvent): void => {
    const notification = getMinorCivNotification(state, civId, event);
    if (notification) appendToCivLog(civId, notification.message, notification.type);
  };
  const notifyEveryCiv = (event: MinorCivNotificationEvent): void => {
    const state = getState();
    for (const civId of Object.keys(state.civilizations)) notify(state, civId, event);
  };

  bus.on('minor-civ:quest-issued', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-issued' }));
  bus.on('minor-civ:quest-completed', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-completed' }));
  bus.on('minor-civ:quest-progressed', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-progressed' }));
  bus.on('minor-civ:quest-retargeted', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-retargeted' }));
  bus.on('minor-civ:quest-chain-pending', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-chain-pending' }));
  bus.on('minor-civ:quest-cancelled', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-cancelled' }));
  bus.on('minor-civ:quest-expired', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:quest-expired' }));
  bus.on('minor-civ:allied', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:allied' }));
  bus.on('minor-civ:alliance-broken', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:alliance-broken' }));
  bus.on('minor-civ:relationship-threshold', data => notify(getState(), data.majorCivId, { ...data, type: 'minor-civ:relationship-threshold' }));
  bus.on('minor-civ:guerrilla', data => notify(getState(), data.targetCivId, { ...data, type: 'minor-civ:guerrilla' }));
  bus.on('minor-civ:evolved', data => notifyEveryCiv({ type: 'minor-civ:evolved', minorCivId: data.minorCivId }));
  bus.on('minor-civ:destroyed', data => notifyEveryCiv({ type: 'minor-civ:destroyed', minorCivId: data.minorCivId }));
  bus.on('minor-civ:production-completed', data => notifyEveryCiv({ ...data, type: 'minor-civ:production-completed' }));
}
