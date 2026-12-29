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

/**
 * #2299: what each objective may aim at. This is the one statement of a legal `(objective, target.kind)` pair:
 * `AIObjectiveTarget`, candidates and plans are derived from it, and a loaded save is checked against
 * `AI_OBJECTIVE_TARGET_KINDS` (`ai-objective-target.queries.ts`), which must list exactly these pairs to compile.
 */
export interface AIObjectiveTargetKinds {
  /** A city's defence plan; a camp's or city-state's stand against a unit, or the area it holds when nothing is near. */
  readonly defend: 'city' | 'unit' | 'region';
  /** The region is the refuge a withdrawing force walks to. */
  readonly recover: 'city' | 'region';
  /** The region is a settlement site, or the rally point a force gathers at. */
  readonly expand: 'region';
  readonly 'secure-resource': 'resource';
  readonly raid: 'city' | 'unit' | 'resource';
  readonly blockade: 'city' | 'unit';
  readonly repel: 'unit' | 'camp';
  readonly capture: 'city';
  readonly 'support-ally': 'city' | 'unit';
}

export type AITargetOfKind<K extends AITarget['kind']> = Extract<AITarget, { readonly kind: K }>;

/** An objective and a target it may aim at. The union distributes, so each member pairs one objective with its own targets. */
export type AIObjectiveTarget<O extends AIStrategicObjective = AIStrategicObjective> = {
  readonly [Objective in O]: {
    readonly objective: Objective;
    readonly target: AITargetOfKind<AIObjectiveTargetKinds[Objective]>;
  };
}[O];

/** Everything about a plan but what it is for. */
export interface AIStrategicPlanDetails {
  readonly id: string;
  readonly actorId: string;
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

/**
 * A plan of any computer-controlled actor, discriminated by `objective` (#2299). The JSON shape is the one saves have
 * always held; only the pairs of objective and target that make no sense no longer compile.
 */
export type AIStrategicPlan<O extends AIStrategicObjective = AIStrategicObjective> =
  AIStrategicPlanDetails & AIObjectiveTarget<O>;

export interface MajorCivPlanPortfolio {
  readonly primaryPlan: AIStrategicPlan | null;
  readonly secondaryPlans?: readonly AIStrategicPlan[];
  readonly defensePlansByCityId: Readonly<Record<string, AIStrategicPlan<'defend'>>>;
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

/**
 * A standing need for units, worked out afresh from the world every round, that no plan asked for. Each is registered
 * once with its cap and the units that meet it (`STANDING_DEMANDS`) and once with the board that proves its order
 * stops (`ORDER_BOARDS`, tests/helpers), so an id added here alone does not compile (#2299).
 */
export type StandingDemandId =
  | 'objective-readiness'
  | 'home-guard'
  | 'concurrent-expansion'
  | 'crisis-response-readiness'
  | 'worker-infrastructure'
  | 'trade-procurement'
  | 'espionage-procurement'
  | 'naval-reconnaissance'
  | 'land-reconnaissance'
  | 'naval-crisis-readiness'
  | 'observed-armor'
  | 'remembered-armor'
  | 'observed-air'
  | 'remembered-air'
  | 'air-cover'
  | 'observed-fleet';

/** Who asked for a unit. */
export type DemandSource =
  | { readonly kind: 'plan'; readonly planId: string }
  | { readonly kind: 'standing'; readonly id: StandingDemandId }
  | { readonly kind: 'defense-overflow'; readonly cityId: string }
  | { readonly kind: 'domination-threat'; readonly contenderId: string };

/**
 * What one source of a merged demand still lacks, and why: `role` is a slot nobody fills, `cargo-capacity` is an army
 * that has no room aboard. A source whose part is met stays listed with `missing: 0`.
 */
export interface DemandShortfall {
  readonly source: DemandSource;
  readonly cause: 'role' | 'cargo-capacity';
  readonly missing: number;
}
