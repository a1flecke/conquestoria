// AI planning and national-intent contracts (#1361). Persisted via OpponentAIState; shapes are save-stable.
// Contract/data types only: no behavior lives here.
import type { AutonomyCivState } from '../autonomy-state';
import type { HexCoord } from '@/kernel/hex';
import type { ResourceType } from './resources';

export type OpponentChallenge = 'explorer' | 'standard' | 'veteran';

export type AIStrategicRole =
  | 'capture'
  | 'frontline'
  | 'anti-armor'
  | 'ranged'
  | 'siege'
  | 'mobile'
  | 'air-combat'
  | 'air-defense'
  | 'naval-combat'
  | 'transport'
  | 'escort'
  | 'recon'
  | 'detection'
  | 'settlement'
  | 'worker'
  | 'resource-expedition'
  | 'trade'
  | 'espionage'
  | 'missionary';

export type AIStrategicObjective =
  | 'defend'
  | 'recover'
  | 'expand'
  | 'secure-resource'
  | 'raid'
  | 'blockade'
  | 'repel'
  | 'capture'
  | 'support-ally';

export type AIPlanReason =
  | 'urgent-defense'
  | 'nearby-opportunity'
  | 'retaliate-recent-attack'
  | 'continue-active-war'
  | 'personality-war'
  | 'refused-tribute'
  | 'overmatched-rival'
  | 'alliance-obligation'
  | 'critical-resource'
  | 'no-local-alternative'
  | 'homeland-secure'
  | 'recover-damaged-force'
  | 'modernization-gap'
  | 'camp-defense'
  | 'visible-stampede'
  | 'opportunistic-raid'
  | 'domination-pursuit'
  // #1089: barbarian archetype-specific target selection (predator/warlord); see
  // src/systems/barbarian-archetype.ts.
  | 'predator-hunt'
  | 'warlord-mobilizing';

export type AIPlanPhase =
  | 'scouting'
  | 'mobilizing'
  | 'advancing'
  | 'attacking'
  | 'consolidating'
  | 'withdrawing'
  | 'complete'
  | 'abandoned';

export type AITarget =
  | { readonly kind: 'city'; readonly id: string; readonly lastKnownPosition: HexCoord }
  | { readonly kind: 'unit'; readonly id: string; readonly lastKnownPosition: HexCoord }
  | { readonly kind: 'resource'; readonly resource: ResourceType; readonly position: HexCoord }
  | { readonly kind: 'camp'; readonly id: string; readonly lastKnownPosition: HexCoord }
  | { readonly kind: 'region'; readonly id: string; readonly anchor: HexCoord };

export interface AIStrategicPlan {
  readonly id: string;
  readonly actorId: string;
  readonly objective: AIStrategicObjective;
  readonly target: AITarget;
  readonly theaterId: string;
  readonly phase: AIPlanPhase;
  readonly reasonCodes: readonly AIPlanReason[];
  readonly commitment: number;
  readonly createdTurn: number;
  readonly reconsiderAfterTurn: number;
  readonly expiresAfterTurn: number;
  readonly lastProgressTurn: number;
  readonly rallyPoint?: HexCoord;
  readonly requiredRoles: Readonly<Partial<Record<AIStrategicRole, number>>>;
  readonly supportRoles?: Readonly<Partial<Record<AIStrategicRole, number>>>;
  readonly assignedUnitIds: readonly string[];
}

export interface MajorCivPlanPortfolio {
  readonly primaryPlan: AIStrategicPlan | null;
  readonly secondaryPlans?: readonly AIStrategicPlan[];
  readonly defensePlansByCityId: Readonly<Record<string, AIStrategicPlan>>;
  readonly upgradeRoutesByUnitId: Readonly<Record<string, {
    readonly cityId: string;
    readonly createdTurn: number;
  }>>;
  readonly modernizationDemand: number;
  readonly researchTargetTechId: string | null;
  readonly lastPlannedTurn: number;
  readonly lastExecutedTurn: number;
}

export interface CivPressureLedger {
  readonly activeIndependentThreatIds: readonly string[];
  readonly recoveryUntilTurn: number;
  readonly lastResolvedThreatTurn: number | null;
  readonly lastWarningTurnByKey: Readonly<Record<string, number>>;
  readonly lastStrategicAudioTurn: number | null;
}

// #1086: a persistent, long-horizon (dozens of turns) strategic ambition layer above
// MajorCivPlanPortfolio. `recover` is reachable only via a shock override (never chosen
// by ordinary ambition scoring) -- see ai-national-intent.ts.
export type NationalIntent = 'expand' | 'develop' | 'dominate' | 'deter' | 'recover';

export type NationalIntentReason =
  | 'intent-initial-selection'
  | 'intent-shock-recover'
  | 'intent-shock-resolved'
  | 'intent-sustained-evidence'
  | 'intent-hysteresis-retained'
  | 'intent-personality-bias'
  | 'intent-domination-pursuit';

export interface NationalIntentState {
  readonly current: NationalIntent;
  readonly previous: NationalIntent | null;
  readonly selectedTurn: number;
  readonly reconsiderAfterTurn: number;
  readonly shockActive: boolean;
  /** consecutive not-shocked rounds while `current === 'recover'`; 0 otherwise. */
  readonly shockFreeStreak: number;
  readonly reasonCodes: readonly NationalIntentReason[];
}

export interface OpponentAIState {
  readonly version: 1;
  readonly migrationGraceRoundsRemaining: number;
  readonly majorCivs: Readonly<Record<string, MajorCivPlanPortfolio>>;
  readonly barbarianCamps: Readonly<Record<string, AIStrategicPlan>>;
  readonly barbarianHomeCampByUnitId: Readonly<Record<string, string>>;
  readonly minorCivs: Readonly<Record<string, AIStrategicPlan>>;
  readonly pressureByCiv: Readonly<Record<string, CivPressureLedger>>;
  readonly nationalIntentByCiv: Readonly<Record<string, NationalIntentState>>;
  readonly lastPlannedRound: number | null;
  readonly lastProcessedRound: number | null;
  readonly lastFinalizedRound: number | null;
}

/**
 * The AI-owned slice of `GameState` (#1361). `GameState` extends this interface, so every field keeps its name,
 * optionality and persisted representation; consumers that only read AI/opponent state can take this slice (or a
 * `Pick` of it) instead of the whole `GameState`.
 */
export interface AiGameState {
  readonly opponentChallenge?: OpponentChallenge;
  readonly pendingOpponentChallenge?: OpponentChallenge;
  readonly opponentAI?: OpponentAIState;
  readonly autonomyByCiv?: Readonly<Record<string, AutonomyCivState>>;
  readonly networkCivicPressureByCity?: Readonly<Record<string, number>>;
}
