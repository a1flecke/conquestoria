import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { VillageOutcomeType } from '@/core/types/world';
import type { PendingEvent } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import type { MovementRejection, WonderDiscoveryResult } from '@/systems/unit-movement-system';

/**
 * #2460 (M2.1): serializable command/event/result contract shared by both
 * `src/application/**` and `src/engine/**`.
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

export interface MoveUnitCommand {
  readonly type: 'unit:move';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly foreignCityEntryId?: string;
}

export type GameCommand = MoveUnitCommand;

export interface MoveUnitOutcome {
  readonly kind: 'unit:move';
  readonly unitId: string;
  readonly from: Readonly<HexCoord>;
  readonly to: Readonly<HexCoord>;
  readonly path: readonly Readonly<HexCoord>[];
  readonly revealedTiles: readonly Readonly<HexCoord>[];
  readonly discoveredWonders: readonly WonderDiscoveryResult[];
  readonly villageOutcome?: Readonly<{
    outcome: VillageOutcomeType;
    message: string;
    position: Readonly<HexCoord>;
  }>;
  readonly stopReason?: 'zone-of-control';
}

export type CommandRejectionReason =
  | 'malformed-command'
  | 'game-over'
  | 'stale-revision'
  | 'wrong-seat'
  | 'unauthorized-actor'
  | 'unknown-unit'
  | 'not-unit-owner'
  | 'illegal-move';

export interface CommandAccepted<TOutcome = MoveUnitOutcome> {
  readonly state: GameState;
  readonly commandSequence: number;
  readonly events: readonly DomainEvent[];
  readonly outcome: TOutcome;
}

export interface CommandRejectedPayload {
  readonly state: GameState;
  readonly commandSequence: number;
  readonly events: readonly [];
  readonly detail?: string;
  readonly movementRejection?: MovementRejection;
}

export type CommandResult<TOutcome = MoveUnitOutcome> = Result<
  CommandAccepted<TOutcome>,
  CommandRejectionReason,
  CommandRejectedPayload
>;

export interface AcceptedCommandRecord {
  readonly command: GameCommand;
  readonly resultingSequence: number;
  readonly turn: number;
}

export function createMoveUnitCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly foreignCityEntryId?: string;
}): MoveUnitCommand {
  return {
    type: 'unit:move',
    actor: params.actor.kind === 'world'
      ? { kind: 'world' }
      : { kind: params.actor.kind, civId: params.actor.civId },
    expectedRevision: {
      turn: params.expectedRevision.turn,
      commandSequence: params.expectedRevision.commandSequence,
    },
    unitId: params.unitId,
    to: { q: params.to.q, r: params.to.r },
    ...(params.foreignCityEntryId !== undefined ? { foreignCityEntryId: params.foreignCityEntryId } : {}),
  };
}
