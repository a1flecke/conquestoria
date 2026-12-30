import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { VillageOutcomeType } from '@/core/types/world';
import type { PendingEvent } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import type { MovementRejection, WonderDiscoveryResult } from '@/systems/unit-movement-system';
import type { TransportFailureReason } from '@/systems/transport-system';
import type { PirateMovementFact, PirateMutationResult } from '@/systems/pirate-behavior';

/**
 * #2460 (M2.1) + #2461 (M2.2): serializable command/event/result contract shared by both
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
  readonly abandonWorkerTask?: boolean;
}

export interface EmbarkUnitCommand {
  readonly type: 'unit:embark';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly transportId: string;
}

export interface DisembarkUnitCommand {
  readonly type: 'unit:disembark';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly transportId: string;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
}

export interface BeastMoveCommand {
  readonly type: 'unit:beast-move';
  readonly actor: Readonly<{ kind: 'world' }>;
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly movementCost: number;
  readonly stoppedByZoneOfControl: boolean;
}

export interface PirateArmadaRelocateCommand {
  readonly type: 'unit:pirate-armada-relocate';
  readonly actor: Readonly<{ kind: 'world' }>;
  readonly expectedRevision: CommandRevision;
  readonly factionId: string;
}

export type GameCommand =
  | MoveUnitCommand
  | EmbarkUnitCommand
  | DisembarkUnitCommand
  | BeastMoveCommand
  | PirateArmadaRelocateCommand;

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

export interface EmbarkUnitOutcome {
  readonly kind: 'unit:embark';
  readonly unitId: string;
  readonly transportId: string;
  readonly position: Readonly<HexCoord>;
  readonly message: string;
}

export interface DisembarkUnitOutcome {
  readonly kind: 'unit:disembark';
  readonly transportId: string;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly revealedTiles: readonly Readonly<HexCoord>[];
  readonly discoveredWonders: readonly WonderDiscoveryResult[];
  readonly message: string;
}

export interface BeastMoveOutcome {
  readonly kind: 'unit:beast-move';
  readonly unitId: string;
  readonly from: Readonly<HexCoord>;
  readonly to: Readonly<HexCoord>;
  readonly movementPointsLeft: number;
  readonly stoppedByZoneOfControl: boolean;
}

export interface PirateArmadaRelocateOutcome {
  readonly kind: 'unit:pirate-armada-relocate';
  readonly factionId: string;
  readonly relocation: PirateMutationResult['facts']['relocation'];
  readonly movements: readonly PirateMovementFact[];
}

export type CommandOutcome =
  | MoveUnitOutcome
  | EmbarkUnitOutcome
  | DisembarkUnitOutcome
  | BeastMoveOutcome
  | PirateArmadaRelocateOutcome;

export type CommandRejectionReason =
  | 'malformed-command'
  | 'game-over'
  | 'stale-revision'
  | 'wrong-seat'
  | 'unauthorized-actor'
  | 'unknown-unit'
  | 'not-unit-owner'
  | 'illegal-move'
  | 'illegal-embark'
  | 'illegal-disembark'
  | 'illegal-beast-move'
  | 'illegal-armada-relocation';

export interface TransportCommandRejection {
  readonly reason: TransportFailureReason;
  readonly message: string;
}

export interface CommandAccepted<TOutcome = CommandOutcome> {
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
  readonly transportRejection?: TransportCommandRejection;
}

export type CommandResult<TOutcome = CommandOutcome> = Result<
  CommandAccepted<TOutcome>,
  CommandRejectionReason,
  CommandRejectedPayload
>;

export interface AcceptedCommandRecord {
  readonly command: GameCommand;
  readonly resultingSequence: number;
  readonly turn: number;
}

function cloneActor(actor: CommandActor): CommandActor {
  return actor.kind === 'world'
    ? { kind: 'world' }
    : { kind: actor.kind, civId: actor.civId };
}

function cloneRevision(revision: CommandRevision): CommandRevision {
  return {
    turn: revision.turn,
    commandSequence: revision.commandSequence,
  };
}

export function createMoveUnitCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly foreignCityEntryId?: string;
  readonly abandonWorkerTask?: boolean;
}): MoveUnitCommand {
  return {
    type: 'unit:move',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    unitId: params.unitId,
    to: { q: params.to.q, r: params.to.r },
    ...(params.foreignCityEntryId !== undefined ? { foreignCityEntryId: params.foreignCityEntryId } : {}),
    ...(params.abandonWorkerTask === true ? { abandonWorkerTask: true } : {}),
  };
}

export function createEmbarkUnitCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly transportId: string;
}): EmbarkUnitCommand {
  return {
    type: 'unit:embark',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    unitId: params.unitId,
    transportId: params.transportId,
  };
}

export function createDisembarkUnitCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly transportId: string;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
}): DisembarkUnitCommand {
  return {
    type: 'unit:disembark',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    transportId: params.transportId,
    unitId: params.unitId,
    to: { q: params.to.q, r: params.to.r },
  };
}

export function createBeastMoveCommand(params: {
  readonly expectedRevision: CommandRevision;
  readonly unitId: string;
  readonly to: Readonly<HexCoord>;
  readonly movementCost: number;
  readonly stoppedByZoneOfControl: boolean;
}): BeastMoveCommand {
  return {
    type: 'unit:beast-move',
    actor: { kind: 'world' },
    expectedRevision: cloneRevision(params.expectedRevision),
    unitId: params.unitId,
    to: { q: params.to.q, r: params.to.r },
    movementCost: params.movementCost,
    stoppedByZoneOfControl: params.stoppedByZoneOfControl,
  };
}

export function createPirateArmadaRelocateCommand(params: {
  readonly expectedRevision: CommandRevision;
  readonly factionId: string;
}): PirateArmadaRelocateCommand {
  return {
    type: 'unit:pirate-armada-relocate',
    actor: { kind: 'world' },
    expectedRevision: cloneRevision(params.expectedRevision),
    factionId: params.factionId,
  };
}
