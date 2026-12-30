import type { HexCoord } from '@/kernel/hex';
import type { Draft } from '@/kernel/immutability';

export const PIRATE_STATE_VERSION = 1;

export type PirateFactionId = `pirate-${number}`;
export type PirateBehavior = 'patrolling' | 'raiding' | 'blockading' | 'besieging';
export const PIRATE_MARITIME_STAGES = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export type PirateMaritimeStage = (typeof PIRATE_MARITIME_STAGES)[number];
export function isPirateMaritimeStage(value: unknown): value is PirateMaritimeStage {
  return typeof value === 'number' && (PIRATE_MARITIME_STAGES as readonly number[]).includes(value);
}
export type PirateIntelLevel = 'rumor' | 'sighted' | 'tracked';
export const PIRATE_RELOCATION_DIRECTIONS = [
  'north', 'north-east', 'south-east', 'south', 'south-west', 'north-west',
] as const;
export type PirateRelocationDirection = (typeof PIRATE_RELOCATION_DIRECTIONS)[number];

export interface PirateSuppressionRecord {
  readonly regionKey: string;
  readonly amount: number;
  readonly expiresAfterRound: number;
}

export interface PiratePressureState {
  readonly value: number;
  readonly suppression: readonly PirateSuppressionRecord[];
}

export interface PirateRelocationPlan {
  readonly plannedRound: number;
  readonly resolvesOnRound: number;
  readonly direction: PirateRelocationDirection;
  readonly path: readonly HexCoord[];
}

export interface PirateRelocationState {
  readonly planned: PirateRelocationPlan | null;
  readonly lastRelocatedRound: number | null;
}

export type PirateHeadquarters =
  | {
      readonly kind: 'coastal-enclave';
      readonly position: HexCoord;
      readonly integrity: number;
      readonly maxIntegrity: number;
    }
  | {
      readonly kind: 'deep-sea-flotilla';
      readonly flagshipUnitId: string;
      readonly relocation: PirateRelocationState;
    };

export interface PirateTributeRecord {
  readonly paidRound: number;
  readonly protectedUntilRound: number;
}

export function isPirateTributeInForce(record: Pick<PirateTributeRecord, 'protectedUntilRound'>, turn: number): boolean {
  return Number.isFinite(record.protectedUntilRound) && Number.isFinite(turn) && record.protectedUntilRound > turn;
}

export interface PirateDemandRecord {
  readonly demandedRound: number;
  readonly lastReminderRound: number | null;
  readonly quotedCost: number;
}

export interface PirateContractState {
  readonly employerId: string;
  readonly targetId: string;
  readonly startedRound: number;
  readonly expiresAfterRound: number;
  readonly successfulRaidCount: number;
  readonly exposed: boolean;
  readonly exposureResolvedRaidKeys: readonly string[];
}

export interface PirateIntentState {
  readonly kind: 'patrol' | 'raid' | 'blockade';
  readonly targetCivId?: string;
  readonly targetCityId?: string;
  readonly targetUnitId?: string;
  readonly plannedRound: number;
  readonly lastProgressRound?: number;
  readonly lastTargetDistance?: number;
  readonly mode?: 'engage' | 'withdraw';
  readonly leaderUnitId?: string;
}

export interface PirateTransitionGuards {
  readonly emittedEventKeys: readonly string[];
  readonly lastDemandReminderRoundByCiv?: Readonly<Record<string, number>>;
  readonly lastBehaviorTransitionRound?: number;
  readonly lastStageReinforcementRound?: number;
  readonly lastFlagshipAttackedRound?: number;
  readonly rebuildProgress?: number;
  readonly rebuildPausedUntilRound?: number;
}

export interface PirateFactionState {
  readonly id: PirateFactionId;
  readonly name: string;
  readonly spawnedRound: number;
  readonly behavior: PirateBehavior;
  readonly maritimeStage: PirateMaritimeStage;
  readonly notoriety: number;
  readonly shipIds: readonly string[];
  readonly headquarters: PirateHeadquarters;
  readonly tributeByCiv: Readonly<Record<string, PirateTributeRecord>>;
  readonly demandByCiv: Readonly<Record<string, PirateDemandRecord>>;
  readonly contract: PirateContractState | null;
  readonly intent: PirateIntentState | null;
  readonly transitionGuards: PirateTransitionGuards;
  // Per-city consecutive-blockade round counter; drives the siege on-ramp (#522).
  // Rebuilt each round from the active blockade set — a city that drops out resets to 0.
  // Optional (not required) so old saves and the many pre-#522 test fixtures that
  // construct a PirateFactionState literal without this field keep compiling/loading;
  // every read site treats a missing map as {} (see applyBlockadeStreaks, derivePirateSieges).
  readonly blockadeStreakByCity?: Readonly<Record<string, number>>;
}

export type PirateActionEvent =
  | { type: 'tribute-paid'; factionId: string; civId: string; cost: number }
  | { type: 'contract-accepted'; factionId: string; employerId: string; targetId: string; cost: number }
  | { type: 'contract-exposed'; factionId: string; employerId: string; targetId: string }
  | { type: 'enclave-assaulted'; factionId: string; unitId: string; damage: number; counterfireDamage: number }
  | { type: 'faction-destroyed'; factionId: string; destroyedByOwnerId: string | null; bountyAwarded: number };

export interface PirateIntelRegion {
  readonly center: HexCoord;
  readonly radius: number;
}

export interface PirateHeadquartersIntel {
  readonly kind: PirateHeadquarters['kind'];
  readonly position: HexCoord;
  readonly observedRound: number;
  readonly integrityBand?: 'healthy' | 'worn' | 'damaged' | 'critical';
}

export interface PirateFactionIntel {
  readonly factionId: PirateFactionId;
  readonly level: PirateIntelLevel;
  readonly discoveredRound: number;
  readonly lastUpdatedRound: number;
  readonly approximateRegion?: PirateIntelRegion;
  readonly lastKnownHeadquarters?: PirateHeadquartersIntel;
  readonly knownBehavior?: PirateBehavior;
  readonly knownMaritimeStage?: PirateMaritimeStage;
  readonly observedUnitIds?: readonly string[];
  readonly plannedRelocationDirection?: PirateRelocationPlan['direction'];
}

export type PirateHistoryEntry =
  | {
      readonly id: string;
      readonly kind: 'destroyed';
      readonly factionId: PirateFactionId;
      readonly factionName: string;
      readonly round: number;
      readonly headquartersKind: PirateHeadquarters['kind'];
      readonly lastKnownPosition?: HexCoord;
      readonly destroyedByOwnerId: string | null;
      readonly bountyAwarded: number;
      readonly reason: 'combat' | 'enclave-assault' | 'missing-flagship' | 'migration-repair';
    }
  | {
      readonly id: string;
      readonly kind: 'contract-resolved';
      readonly factionId: PirateFactionId;
      readonly factionName: string;
      readonly round: number;
      readonly employerId: string;
      readonly targetId: string;
      readonly exposed: boolean;
      readonly successfulRaidCount: number;
      readonly outcome: 'expired' | 'faction-destroyed' | 'employer-eliminated' | 'target-eliminated';
    };

export interface PirateState {
  readonly version: number;
  readonly factions: Readonly<Record<string, PirateFactionState>>;
  readonly history: readonly PirateHistoryEntry[];
  readonly pressure: PiratePressureState;
  readonly intelByCiv: Readonly<Record<string, Readonly<Record<string, PirateFactionIntel>>>>;
  readonly nextSpawnCheckTurn: number;
  readonly activatedTurn: number | null;
  readonly activationWarningDeliveredByCiv: Readonly<Record<string, boolean>>;
}

export function createEmptyPirateState(): Draft<PirateState> {
  return {
    version: PIRATE_STATE_VERSION,
    factions: {},
    history: [],
    pressure: { value: 0, suppression: [] },
    intelByCiv: {},
    nextSpawnCheckTurn: 0,
    activatedTurn: null,
    activationWarningDeliveredByCiv: {},
  };
}
