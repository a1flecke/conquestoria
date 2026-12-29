import type { EnqueueDenialReason, QueueCommandDenialReason } from './production-queue.queries';

export const ENQUEUE_DENIAL_MESSAGES: Record<EnqueueDenialReason, string> = {
  'city-not-found': 'That city is no longer available.',
  'legendary-wonder': 'Legendary wonders are started from the wonders panel.',
  'unknown-item': 'That cannot be built.',
  'duplicate': 'That is already in the queue.',
  'not-available': 'That cannot be built here right now.',
  'queue-full': 'Queue limit reached.',
};

export const QUEUE_COMMAND_DENIAL_MESSAGES: Record<QueueCommandDenialReason, string> = {
  'city-not-found': 'That city is no longer available.',
  'invalid-index': 'That queue item is no longer there.',
  'stale-revision': 'The build queue changed. Try again.',
};
