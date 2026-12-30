import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { VillageOutcomeType } from '@/core/types/world';
import type { Result } from '@/kernel/result';
import type { CaptureKind } from '@/core/types/combat';
import type { EnqueueDenialReason, QueueCommandDenialReason } from '@/domain/cities';
import type { CityBombardmentEvent, CityBombardmentFailure } from '@/systems/city-bombardment-system';
import type { CoastalBatteryCounterfireEvent } from '@/systems/coastal-defense-system';
import type { CombatOutcomeApplication } from '@/systems/combat-reward-system';
import type { WorldCombatRule } from '@/systems/combat-command-port';
import type { EconomyProjection, RushBuyDisabledReason } from '@/systems/economy-system';
import type {
  UnitAttackCombatPresentation,
  UnitAttackCombatResult,
  UnitAttackExecutionFailure,
  UnitAttackSpyIdentifications,
} from '@/systems/unit-attack-execution';
import type { MovementRejection, TransportFailureReason, WonderDiscoveryResult } from '@/domain/units';
import type { PirateMovementFact, PirateMutationResult } from '@/systems/pirate-behavior';
import {
  cloneActor,
  cloneRevision,
  type CommandActor,
  type CommandRevision,
  type DomainEvent,
} from './command-core-types';
import type {
  CrisisChoiceCommandRejection,
  DiplomacyActionCommand,
  DiplomacyActionOutcome,
  DiplomacyCommandRejection,
  ResolveCrisisChoiceCommand,
  ResolveCrisisChoiceOutcome,
} from './diplomacy-crisis-types';
import type {
  UnitActionCommand,
  UnitActionCommandRejection,
  UnitActionOutcome,
} from './unit-action-types';
import type {
  EmpireActionCommand,
  EmpireActionCommandRejection,
  EmpireActionOutcome,
  EspionageActionCommand,
  EspionageActionCommandRejection,
  EspionageActionOutcome,
  RoundAdvanceCommand,
  RoundAdvanceOutcome,
} from './empire-action-types';

export type { CommandActor, CommandRevision, DomainEvent } from './command-core-types';
export {
  createDiplomacyActionCommand,
  createResolveCrisisChoiceCommand,
  type CrisisChoiceAction,
  type CrisisChoiceCommandRejection,
  type DiplomacyActionCommand,
  type DiplomacyActionOutcome,
  type DiplomacyCommandAction,
  type DiplomacyCommandRejection,
  type ResolveCrisisChoiceCommand,
  type ResolveCrisisChoiceOutcome,
} from './diplomacy-crisis-types';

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

export type AttackTargetMode = 'melee' | 'ranged';

export type AttackTargetRef =
  | Readonly<{ kind: 'unit'; unitId: string }>
  | Readonly<{ kind: 'city'; cityId: string }>;

export interface AttackTargetCommand {
  readonly type: 'unit:attack-target';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly attackerId: string;
  readonly mode: AttackTargetMode;
  readonly target: AttackTargetRef;
  /** Explicit war authorization (human confirmation only); neutral targets are otherwise rejected. */
  readonly authorizeWarDeclaration?: boolean;
  /** Direct coastal assault by embarked cargo; validates & detaches cargo atomically inside reducer. */
  readonly embarkedAssault?: boolean;
  /** Explicit world-actor combat rule (`beast`, `stampede-trample`, `minor-civ-scuffle`). */
  readonly worldRule?: WorldCombatRule;
  /** Required when `worldRule === 'stampede-trample'` so era resolution stays exact. */
  readonly stampedeTargetCivId?: string;
}

export interface FoundCityCommand {
  readonly type: 'city:found';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly settlerId: string;
}

export type CityProductionEdit =
  | Readonly<{ kind: 'enqueue'; itemId: string }>
  | Readonly<{ kind: 'reorder'; fromIndex: number; toIndex: number; expectedQueueRevision: number }>
  | Readonly<{ kind: 'remove'; index: number; expectedQueueRevision: number }>
  | Readonly<{ kind: 'invalidate'; index: number; expectedQueueRevision: number }>
  | Readonly<{ kind: 'set-idle'; mode: 'gold' | 'science' | null }>
  | Readonly<{ kind: 'rush-buy'; expectedOccurrence?: number }>;

export interface SetCityProductionCommand {
  readonly type: 'city:set-production';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly cityId: string;
  readonly edit: CityProductionEdit;
}

export type TechQueueEdit =
  | Readonly<{ kind: 'enqueue'; techId: string }>
  | Readonly<{ kind: 'move'; fromIndex: number; toIndex: number }>
  | Readonly<{ kind: 'remove'; index: number }>
  | Readonly<{ kind: 'activate-next' }>;

export interface SelectTechCommand {
  readonly type: 'tech:select';
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly edit: TechQueueEdit;
}

export {
  createUnitActionCommand,
  type UnitActionCommand,
  type UnitActionCommandRejection,
  type UnitActionOutcome,
  type UnitCommandAction,
} from './unit-action-types';
export {
  createEmpireActionCommand,
  createEspionageActionCommand,
  createRoundAdvanceCommand,
  type EmpireActionCommand,
  type EmpireActionCommandRejection,
  type EmpireActionOutcome,
  type EmpireCommandAction,
  type EspionageActionCommand,
  type EspionageActionCommandRejection,
  type EspionageActionOutcome,
  type EspionageCommandAction,
  type RoundAdvanceCommand,
  type RoundAdvanceOutcome,
} from './empire-action-types';

export type GameCommand =
  | MoveUnitCommand
  | EmbarkUnitCommand
  | DisembarkUnitCommand
  | BeastMoveCommand
  | PirateArmadaRelocateCommand
  | AttackTargetCommand
  | FoundCityCommand
  | SetCityProductionCommand
  | SelectTechCommand
  | ResolveCrisisChoiceCommand
  | DiplomacyActionCommand
  | UnitActionCommand
  | EmpireActionCommand
  | EspionageActionCommand
  | RoundAdvanceCommand;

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

export interface UnitAttackTargetOutcome {
  readonly kind: 'unit:attack-target';
  readonly targetKind: 'unit';
  readonly mode: AttackTargetMode;
  readonly attackerId: string;
  readonly targetUnitId: string;
  readonly combatResult: UnitAttackCombatResult;
  readonly presentation: UnitAttackCombatPresentation;
  readonly attackerDefeated: boolean;
  readonly defenderDefeated: boolean;
  readonly attackerCaptured: boolean;
  readonly defenderCaptured: boolean;
  readonly attackerCaptureKind?: CaptureKind;
  readonly defenderCaptureKind?: CaptureKind;
  readonly rewards: CombatOutcomeApplication['rewards'];
  readonly pirateEvents: CombatOutcomeApplication['pirateEvents'];
  readonly beastsSlain: CombatOutcomeApplication['beastsSlain'];
  readonly campDestroyed?: CombatOutcomeApplication['campDestroyed'];
  readonly spyIdentifications?: UnitAttackSpyIdentifications;
  readonly declaredWarOnCivId?: string;
}

export interface CityBombardTargetOutcome {
  readonly kind: 'unit:attack-target';
  readonly targetKind: 'city';
  readonly mode: 'ranged';
  readonly attackerId: string;
  readonly cityId: string;
  readonly hpLost: number;
  readonly counterFireDamage: number;
  readonly attackerDied: boolean;
  readonly cityEvent?: CityBombardmentEvent;
  readonly batteryEvent?: CoastalBatteryCounterfireEvent;
  readonly declaredWarOnCivId?: string;
}

export type AttackTargetOutcome = UnitAttackTargetOutcome | CityBombardTargetOutcome;

export interface FoundCityOutcome {
  readonly kind: 'city:found';
  readonly settlerId: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly position: Readonly<HexCoord>;
  readonly contactsDiscovered: number;
}

export type SetCityProductionOutcome =
  | Readonly<{
      kind: 'city:set-production';
      editKind: 'enqueue' | 'reorder' | 'remove' | 'invalidate' | 'set-idle';
      cityId: string;
      queue: readonly string[];
      queueRevision: number;
      idleProduction: 'gold' | 'science' | null;
    }>
  | Readonly<{
      kind: 'city:set-production';
      editKind: 'rush-buy';
      cityId: string;
      itemId: string;
      label: string;
      cost: number;
      status: EconomyProjection;
      queue: readonly string[];
      queueRevision: number;
    }>;

export interface SelectTechOutcome {
  readonly kind: 'tech:select';
  readonly editKind: TechQueueEdit['kind'];
  readonly civId: string;
  readonly currentResearch: string | null;
  readonly researchQueue: readonly string[];
}

export type CommandOutcome =
  | MoveUnitOutcome
  | EmbarkUnitOutcome
  | DisembarkUnitOutcome
  | BeastMoveOutcome
  | PirateArmadaRelocateOutcome
  | AttackTargetOutcome
  | FoundCityOutcome
  | SetCityProductionOutcome
  | SelectTechOutcome
  | ResolveCrisisChoiceOutcome
  | DiplomacyActionOutcome
  | UnitActionOutcome
  | EmpireActionOutcome
  | EspionageActionOutcome
  | RoundAdvanceOutcome;

export type CommandRejectionReason =
  | 'malformed-command'
  | 'game-over'
  | 'stale-revision'
  | 'wrong-seat'
  | 'unauthorized-actor'
  | 'unknown-unit'
  | 'unknown-city'
  | 'not-unit-owner'
  | 'not-city-owner'
  | 'illegal-move'
  | 'illegal-embark'
  | 'illegal-disembark'
  | 'illegal-beast-move'
  | 'illegal-armada-relocation'
  | 'illegal-attack'
  | 'illegal-found-city'
  | 'illegal-production'
  | 'illegal-tech-selection'
  | 'illegal-crisis-choice'
  | 'illegal-diplomacy-action'
  | 'illegal-unit-action'
  | 'illegal-empire-action'
  | 'illegal-espionage-action'
  | 'round-failed';

export interface TransportCommandRejection {
  readonly reason: TransportFailureReason;
  readonly message: string;
}

export interface AttackCommandRejection {
  readonly reason: UnitAttackExecutionFailure | CityBombardmentFailure;
  readonly message: string;
}

export type FoundCityFailureReason =
  | 'not-settler'
  | 'not-living'
  | 'no-action-points'
  | 'embarked'
  | 'air-based'
  | 'blocked-site';

export interface FoundCityCommandRejection {
  readonly reason: FoundCityFailureReason;
  readonly message: string;
}

export type ProductionCommandFailureReason =
  | EnqueueDenialReason
  | QueueCommandDenialReason
  | RushBuyDisabledReason
  | 'not-invalid';

export type ProductionCommandRejection =
  | Readonly<{
      kind: 'queue';
      reason: EnqueueDenialReason | QueueCommandDenialReason | 'not-invalid';
      message: string;
    }>
  | Readonly<{
      kind: 'rush-buy';
      reason: RushBuyDisabledReason;
      message: string;
    }>;

export type TechCommandFailureReason =
  | 'unknown-tech'
  | 'already-completed'
  | 'already-queued'
  | 'prerequisite-not-met'
  | 'queue-full'
  | 'invalid-index'
  | 'cannot-move'
  | 'no-queued-tech';

export interface TechCommandRejection {
  readonly reason: TechCommandFailureReason;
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
  readonly attackRejection?: AttackCommandRejection;
  readonly foundCityRejection?: FoundCityCommandRejection;
  readonly productionRejection?: ProductionCommandRejection;
  readonly techRejection?: TechCommandRejection;
  readonly crisisChoiceRejection?: CrisisChoiceCommandRejection;
  readonly diplomacyRejection?: DiplomacyCommandRejection;
  readonly unitActionRejection?: UnitActionCommandRejection;
  readonly empireActionRejection?: EmpireActionCommandRejection;
  readonly espionageActionRejection?: EspionageActionCommandRejection;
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

export type CreateAttackTargetCommandParams =
  | {
      readonly actor: CommandActor;
      readonly expectedRevision: CommandRevision;
      readonly attackerId: string;
      readonly mode: 'ranged';
      readonly target: Readonly<{ kind: 'city'; cityId: string }>;
      readonly authorizeWarDeclaration?: boolean;
    }
  | {
      readonly actor: CommandActor;
      readonly expectedRevision: CommandRevision;
      readonly attackerId: string;
      readonly mode?: AttackTargetMode;
      readonly target: Readonly<{ kind: 'unit'; unitId: string }>;
      readonly authorizeWarDeclaration?: boolean;
      readonly embarkedAssault?: boolean;
      readonly worldRule?: WorldCombatRule;
      readonly stampedeTargetCivId?: string;
    }
  | {
      readonly actor: CommandActor;
      readonly expectedRevision: CommandRevision;
      readonly attackerId: string;
      readonly targetUnitId: string;
      readonly mode?: AttackTargetMode;
      readonly authorizeWarDeclaration?: boolean;
      readonly embarkedAssault?: boolean;
      readonly worldRule?: WorldCombatRule;
      readonly stampedeTargetCivId?: string;
    };

export function createAttackTargetCommand(params: CreateAttackTargetCommandParams): AttackTargetCommand {
  if ('target' in params) {
    if (params.target.kind === 'city') {
      return {
        type: 'unit:attack-target',
        actor: cloneActor(params.actor),
        expectedRevision: cloneRevision(params.expectedRevision),
        attackerId: params.attackerId,
        mode: 'ranged',
        target: { kind: 'city', cityId: params.target.cityId },
        ...(params.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
      };
    }
    const unitParams = params as Extract<CreateAttackTargetCommandParams, { readonly target: Readonly<{ kind: 'unit'; unitId: string }> }>;
    return {
      type: 'unit:attack-target',
      actor: cloneActor(unitParams.actor),
      expectedRevision: cloneRevision(unitParams.expectedRevision),
      attackerId: unitParams.attackerId,
      mode: unitParams.mode ?? 'melee',
      target: { kind: 'unit', unitId: params.target.unitId },
      ...(unitParams.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
      ...(unitParams.embarkedAssault === true ? { embarkedAssault: true } : {}),
      ...(unitParams.worldRule !== undefined ? { worldRule: unitParams.worldRule } : {}),
      ...(unitParams.stampedeTargetCivId !== undefined ? { stampedeTargetCivId: unitParams.stampedeTargetCivId } : {}),
    };
  }
  return {
    type: 'unit:attack-target',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    attackerId: params.attackerId,
    mode: params.mode ?? 'melee',
    target: { kind: 'unit', unitId: params.targetUnitId },
    ...(params.authorizeWarDeclaration === true ? { authorizeWarDeclaration: true } : {}),
    ...(params.embarkedAssault === true ? { embarkedAssault: true } : {}),
    ...(params.worldRule !== undefined ? { worldRule: params.worldRule } : {}),
    ...(params.stampedeTargetCivId !== undefined ? { stampedeTargetCivId: params.stampedeTargetCivId } : {}),
  };
}

export function createFoundCityCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly settlerId: string;
}): FoundCityCommand {
  return {
    type: 'city:found',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    settlerId: params.settlerId,
  };
}

function cloneProductionEdit(edit: CityProductionEdit): CityProductionEdit {
  switch (edit.kind) {
    case 'enqueue':
      return { kind: 'enqueue', itemId: edit.itemId };
    case 'reorder':
      return {
        kind: 'reorder',
        fromIndex: edit.fromIndex,
        toIndex: edit.toIndex,
        expectedQueueRevision: edit.expectedQueueRevision,
      };
    case 'remove':
      return { kind: 'remove', index: edit.index, expectedQueueRevision: edit.expectedQueueRevision };
    case 'invalidate':
      return { kind: 'invalidate', index: edit.index, expectedQueueRevision: edit.expectedQueueRevision };
    case 'set-idle':
      return { kind: 'set-idle', mode: edit.mode };
    case 'rush-buy':
      return edit.expectedOccurrence !== undefined
        ? { kind: 'rush-buy', expectedOccurrence: edit.expectedOccurrence }
        : { kind: 'rush-buy' };
  }
}

export function createSetCityProductionCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly cityId: string;
  readonly edit: CityProductionEdit;
}): SetCityProductionCommand {
  return {
    type: 'city:set-production',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    cityId: params.cityId,
    edit: cloneProductionEdit(params.edit),
  };
}

function cloneTechEdit(edit: TechQueueEdit): TechQueueEdit {
  switch (edit.kind) {
    case 'enqueue':
      return { kind: 'enqueue', techId: edit.techId };
    case 'move':
      return { kind: 'move', fromIndex: edit.fromIndex, toIndex: edit.toIndex };
    case 'remove':
      return { kind: 'remove', index: edit.index };
    case 'activate-next':
      return { kind: 'activate-next' };
  }
}

export function createSelectTechCommand(params: {
  readonly actor: CommandActor;
  readonly expectedRevision: CommandRevision;
  readonly edit: TechQueueEdit;
}): SelectTechCommand {
  return {
    type: 'tech:select',
    actor: cloneActor(params.actor),
    expectedRevision: cloneRevision(params.expectedRevision),
    edit: cloneTechEdit(params.edit),
  };
}
