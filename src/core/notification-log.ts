import type { CombatModifierFact } from './types/combat';
import type { HexCoord } from '@/kernel/hex';
import type { IdCounters } from '@/kernel/ids';

export interface NotificationMapTarget {
  readonly kind: 'map';
  readonly coord: HexCoord;
  readonly label: string;
}

export interface NotificationCityAction {
  readonly cityId: string;
  readonly wonderId: string;
  readonly label: string;
}

export type PirateNotificationReview =
  | { readonly kind: 'pirate-faction'; readonly factionId: string }
  | { readonly kind: 'pirate-history'; readonly historyId: string };

export interface CombatNotificationFact {
  readonly label: string;
  readonly operation: CombatModifierFact['operation'];
  readonly value: number;
  readonly outcome: CombatModifierFact['outcome'];
  readonly redacted: boolean;
}

export interface CombatNotificationDetails {
  readonly facts: readonly CombatNotificationFact[];
}

export interface NotificationEntry {
  readonly id: string;
  readonly message: string;
  readonly type: 'info' | 'success' | 'warning';
  readonly turn: number;
  readonly read: boolean;
  readonly target?: NotificationMapTarget;
  readonly linkedCityId?: string;
  readonly cityActions?: readonly NotificationCityAction[];
  readonly review?: PirateNotificationReview;
  readonly combatDetails?: CombatNotificationDetails;
}

export type NotificationDraft = Omit<NotificationEntry, 'id' | 'read'> & Partial<Pick<NotificationEntry, 'read'>>;
export type NotificationLog = Readonly<Record<string, readonly NotificationEntry[]>>;

/** The notification-owned slice of `GameState` (#1361); `GameState` extends it unchanged. */
export interface NotificationLogState {
  readonly notificationLog?: NotificationLog; // normalized on load; absent on legacy saves
  readonly idCounters: IdCounters;
}

const MAX_PER_PLAYER = 50;

export function createNotificationLog(): NotificationLog {
  return {};
}

/**
 * The state with `draft` appended to `civId`'s log, plus the new entry. Pure: `state`, its log and
 * its id counters are never written (#1996), so it is safe on a published (frozen) `GameState`.
 */
export function withNotification<S extends NotificationLogState>(
  state: S,
  civId: string,
  draft: NotificationDraft,
): { state: S; entry: NotificationEntry } {
  const nextId = state.idCounters.nextNotificationId ?? 1;
  const entry: NotificationEntry = {
    ...draft,
    id: `notification-${nextId}`,
    read: draft.read ?? false,
  };
  const log = state.notificationLog ?? createNotificationLog();
  const list = [...(log[civId] ?? []), entry];
  if (list.length > MAX_PER_PLAYER) list.shift();
  return {
    state: {
      ...state,
      idCounters: { ...state.idCounters, nextNotificationId: nextId + 1 },
      notificationLog: { ...log, [civId]: list },
    },
    entry,
  };
}

export function getNotificationsForPlayer(log: NotificationLog, civId: string): readonly NotificationEntry[] {
  return log[civId] ?? [];
}
