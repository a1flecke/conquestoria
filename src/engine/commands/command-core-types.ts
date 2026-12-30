import type { PendingEvent } from '@/kernel/event-bus';

/**
 * Shared leaf command types imported by `types.ts` and domain-specific command type modules
 * without introducing circular imports.
 */
export type DomainEvent = PendingEvent;

export type CommandActor =
  | Readonly<{ kind: 'human'; civId: string }>
  | Readonly<{ kind: 'ai'; civId: string }>
  | Readonly<{ kind: 'automation'; civId: string }>
  | Readonly<{ kind: 'world' }>;

export interface CommandRevision {
  readonly turn: number;
  readonly commandSequence: number;
}

export function cloneActor(actor: CommandActor): CommandActor {
  return actor.kind === 'world'
    ? { kind: 'world' }
    : { kind: actor.kind, civId: actor.civId };
}

export function cloneRevision(revision: CommandRevision): CommandRevision {
  return {
    turn: revision.turn,
    commandSequence: revision.commandSequence,
  };
}
