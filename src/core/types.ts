import type { NotificationCityAction, NotificationLogState } from './notification-log';
import type { CommerceMarketState, CommercePermissionsState, CityProductionMaterials, FreightPassage, FreightProject, FreightVoyageReceipt, FuelDemand, LuxuryServiceState, MaterialCostRow, ReserveLedger, ResourceManifest, ResourceProcurementTerms, TradeRouteInterruptionReason, TradeRouteModeId } from './types/commerce';
import type { PirateState } from './pirate-state';
import type { DominationIntelState } from '@/systems/domination-types';
import type { GovernancePolicyId } from '@/systems/governance-types';

// Compatibility re-exports: the definitions live in bounded-context leaves (#1361). New production code imports
// these from the leaf; docs/core-types-barrel-ratchet.json keeps the barrel shrink-only.
import type { HexCoord } from './types/hex';
import type { HomelandChoice } from './types/homeland';
export type { HomelandChoice, HomelandOption } from './types/homeland';
import type { StartPreference, StartStyle } from './types/start-style';
export type { StartPreference, StartStyle } from './types/start-style';
import type { ResourceType, ImprovementType, WorkerActionType } from './types/resources';
import type { AiGameState, AIStrategicRole, OpponentChallenge } from './types/ai';
import type {
  BorderConfrontation,
  DefensiveLeague,
  DiplomacyState,
  Embargo,
  PendingDiplomaticRequest,
  Treaty,
  WarRecord,
} from './types/diplomacy';
import type { AdvisorType, CouncilGameState, CouncilTalkLevel } from './types/council';
import type { CombatExchangeSummary, CombatModifierFact, CombatRewardNotification, CombatSpyIdentifications, CaptureKind } from './types/combat';
import type { OperationIncident } from './types/espionage-incident';
import type { FalseReportRef } from './types/espionage-double-agent';
export type { FalseReportKind, FalseReportRef } from './types/espionage-double-agent';
import type { CityBreachState } from './types/city-breach';
import type { DiplomacyEvents } from './types/events-diplomacy';
export type { DiplomacyEvents } from './types/events-diplomacy';
import type { CivilizationEvents } from './types/events-civilization';
export type { CivilizationEvents } from './types/events-civilization';
import type { WorldEvents } from './types/events-world';
export type { WorldEvents } from './types/events-world';
import type { SessionEvents } from './types/events-session';
export type { SessionEvents } from './types/events-session';
import type { BeastId, CrisisStage, RogueElephantHostOutcome, StampedeOutcome, WorldRaceKind } from './types/world';
import type { GrandContestState } from './types/grand-contests';
export type {
  ActiveGrandContest, GrandContestAward, GrandContestEffect, GrandContestEffectKind, GrandContestEntrant, GrandContestId,
  GrandContestMedal, GrandContestStanding, GrandContestState,
} from './types/grand-contests';
export type { BeastHoardChoice, BeastId, CrisisOutcome, CrisisStage, RogueElephantHostOutcome, StampedeOutcome, VillageOutcomeType, WorldRaceKind } from './types/world';
export type { HexCoord } from './types/hex';
export type { LuxuryResource, ResourceType, StrategicResource, ImprovementType, BuildableImprovementType, WorkerActionType } from './types/resources';
export type {
  AIPlanPhase, AIPlanReason, AIStrategicObjective, AIStrategicPlan, AIStrategicRole, AITarget,
  CivPressureLedger, MajorCivPlanPortfolio, NationalIntent, NationalIntentReason, NationalIntentState,
  OpponentAIState, OpponentChallenge,
} from './types/ai';
export type { AiGameState } from './types/ai';
export type { CouncilGameState } from './types/council';
export type { NotificationLogState } from './notification-log';
export type {
  DiplomaticAction, TreatyType, TributeTerms, TreatyDeclineReason, Treaty, DiplomaticEvent, VassalageState, DiplomacyState, WarGoalKind, WarGoal, WarGoalStatus, SettlementTermKind, SettlementTerm, WarParticipantSide, WarLeaveReason, WarOutcome, WarParticipant, WarHistoryEvent, WarRecord, Embargo, DefensiveLeague, PendingDiplomaticRequest, BorderConfrontation,
} from './types/diplomacy';
export { PENDING_DIPLOMATIC_REQUEST_TYPES } from './types/diplomacy';
export type {
  AdvisorType, CouncilTalkLevel, CouncilCardAction, CouncilCard, CouncilAgenda, CouncilInterrupt, CouncilState, CouncilMemoryOutcome, CouncilMemoryKind, CouncilCallbackTone, CouncilMemorySubjects, CouncilMemoryEntry, CouncilMemoryLedger, CouncilMemoryState, StrategicConstraintKind, VictoryStage, AssessmentSeverityBucket, AssessmentDigest,
} from './types/council';
export { STRATEGIC_CONSTRAINT_KINDS } from './types/council';
export type {
  CombatModifierFact, CombatExchangeKind, CombatExchangeSummary, CombatRewardNotification, CaptureKind,
} from './types/combat';
export type { IdCounters } from './types/ids';
/** #1503 MR06: the leaf-owned reason a trade route's service is interrupted. */
export type { TradeRouteInterruptionReason } from './types/commerce';
/** #1504 MR07: the leaf-owned identifier of what a trade route is for. */
export type { TradeRouteModeId } from './types/commerce';
import type { LegacyPathId, LegacyStage, LegacyVictoryState } from './types/legacy-victory';
export type { LegacyPathId, LegacyStage, LegacyMilestoneRecord, LegacyVictoryState } from './types/legacy-victory';
export { LEGACY_PATH_IDS } from './types/legacy-victory';

// --- Terrain ---

export type TerrainType =
  | 'grassland' | 'plains' | 'desert' | 'tundra' | 'snow'
  | 'forest' | 'hills' | 'mountain' | 'ocean' | 'coast'
  | 'jungle' | 'swamp' | 'volcanic';

export type Elevation = 'lowland' | 'highland' | 'mountain';

export interface TerrainInfo {
  type: TerrainType;
  elevation: Elevation;
  movementCost: number;
  defenseBonus: number;
  yields: ResourceYield;
  passable: boolean;
  visionBonus: number; // extra vision range from this tile
}

// --- Resources ---

export interface ResourceYield {
  food: number;
  production: number;
  gold: number;
  science: number;
}

// --- Natural Wonders ---

export type WonderEffectType = 'adjacent_yield_bonus' | 'healing' | 'eruption' | 'vision' | 'combat_bonus' | 'none';

export type WonderEffect =
  | { type: 'adjacent_yield_bonus'; yields: Partial<ResourceYield> }
  | { type: 'healing'; hpPerTurn: number }
  | { type: 'eruption'; chance: number }
  | { type: 'vision'; bonus: number }
  | { type: 'combat_bonus'; defenseBonus: number }
  | { type: 'none' };

export interface WonderDefinition {
  id: string;
  name: string;
  description: string;
  revealLine?: string;
  yields: ResourceYield;
  discoveryBonus: { type: 'gold' | 'science' | 'production'; amount: number };
  effect: WonderEffect;
  validTerrain: TerrainType[];
}

export interface LegendaryWonderStep {
  readonly id: string;
  readonly description: string;
  readonly completed: boolean;
}

export type LegendaryWonderResourceScope = 'empire' | 'host-city';

export interface LegendaryWonderResourceCountQuestStep {
  id: string;
  type: 'resource-count';
  resource: ResourceType;
  target: number;
  scope: LegendaryWonderResourceScope;
  description?: string;
}

interface LegendaryWonderQuestStepBase {
  id: string;
  description?: string;
}

export type LegendaryWonderStandardQuestStep =
  | (LegendaryWonderQuestStepBase & { type: 'required-techs'; techIds: readonly string[] })
  | (LegendaryWonderQuestStepBase & {
    type: 'specific-buildings'; buildingIds: string[]; cityScope: 'host-city' | 'distinct-cities'; targetCount?: number;
  })
  | (LegendaryWonderQuestStepBase & {
    type: 'network-plan-resolutions'; targetCount: number; definitionIds: string[]; stableOnly: boolean; hostCityOnly?: boolean;
  })
  | (LegendaryWonderQuestStepBase & { type: 'discover_wonder'; targetCount?: number })
  | (LegendaryWonderQuestStepBase & {
    type: 'trade_route' | 'trade-routes-established';
    targetCount?: number;
    routeRequirement?: 'any' | 'coastal' | 'overseas' | 'long-range';
    minimumRouteDistance?: number;
  })
  | (LegendaryWonderQuestStepBase & { type: 'research_count'; targetCount?: number; track?: TechTrack })
  | (LegendaryWonderQuestStepBase & { type: 'defeat_stronghold'; targetCount?: number; scope?: 'near-city' | 'any'; radius?: number })
  | (LegendaryWonderQuestStepBase & {
    type: 'buildings-in-multiple-cities'; targetCount?: number; cityScope?: 'host-city' | 'empire'; minimumBuildingsPerCity?: number;
  })
  | (LegendaryWonderQuestStepBase & { type: 'map-discoveries'; targetCount?: number; discoveryTypes?: Array<'natural-wonder' | 'tribal-village'> })
  | (LegendaryWonderQuestStepBase & { type: 'field-combat-roles'; targetUnitCount: number; targetRoleCount: number; allowedRoles?: CombatRole[] })
  | (LegendaryWonderQuestStepBase & { type: 'surviving-combat-wins'; targetCount: number; allowedRoles?: CombatRole[] })
  | (LegendaryWonderQuestStepBase & { type: 'fort-completions'; targetCount: number; distinctCityTerritories?: boolean })
  | (LegendaryWonderQuestStepBase & { type: 'fortification-repels'; targetCount: number; tiers?: Array<'fort' | 'citadel'> })
  | (LegendaryWonderQuestStepBase & { type: 'successful-interceptions'; targetCount: number });

export type LegendaryWonderQuestStepDefinition =
  | LegendaryWonderStandardQuestStep
  | LegendaryWonderResourceCountQuestStep;

export interface LegendaryWonderDefinition {
  id: string;
  name: string;
  era: number;
  productionCost: number;
  requiredTechs: string[];
  requiredResources: string[];
  cityRequirement: 'river' | 'coastal' | 'any';
  questSteps: LegendaryWonderQuestStepDefinition[];
  reward: LegendaryWonderReward;
}

export interface LegendaryWonderProject {
  readonly wonderId: string;
  readonly ownerId: string;
  readonly cityId: string;
  readonly phase: 'locked' | 'questing' | 'ready_to_build' | 'building' | 'completed' | 'lost_race';
  readonly investedProduction: number;
  readonly transferableProduction: number;
  readonly questSteps: readonly LegendaryWonderStep[];
  // research_count step baselines, snapshotted when the project enters 'questing'.
  // Keyed by quest-step id. Optional — legacy saves (pre-MR10) default to undefined,
  // which evaluateLegendaryWonderStep treats as baseline 0 (grandfathered: lifetime
  // counts still complete the step, matching pre-MR10 behavior for in-flight projects).
  readonly questBaselines?: Readonly<Record<string, number>>;
}

export type LegendaryWonderAvailabilityStatus =
  | 'questing' | 'blocked' | 'buildable' | 'building' | 'scrapped' | 'lost_race' | 'completed';

export interface LegendaryWonderAvailabilityRecord {
  readonly status: LegendaryWonderAvailabilityStatus;
}

export interface LegendaryWonderReward {
  summary: string;
  instantResearch?: number;
  civYieldBonus?: Partial<ResourceYield>;
  cityYieldBonus?: Partial<ResourceYield>;
  tacticalEffects?: LegendaryWonderTacticalEffect[];
}

export type LegendaryWonderTacticalEffect =
  | { kind: 'per-era-role-training-xp'; roles: CombatRole[]; experience: number; maxGrantsPerEra: number; aiValue: number }
  | { kind: 'fort-occupant-healing'; amount: number; aiValue: number }
  | { kind: 'adjacent-citadel-defense'; multiplier: number; stackingGroup: string; excludedRoles: CombatRole[]; aiValue: number }
  | { kind: 'aa-radius-extension'; providerKind: 'sam-site'; radius: number; aiValue: number }
  | { kind: 'first-owner-turn-interception-modifier'; multiplier: number; stackingGroup: string; aiValue: number };

export interface LegendaryWonderTacticalEffectState {
  readonly trainingGrantsByCiv: Readonly<Record<string, { readonly era: number; readonly grantedRoles: readonly CombatRole[] }>>;
  readonly interceptionClaimTurnByCiv: Readonly<Record<string, number>>;
}

export interface CompletedLegendaryWonder {
  readonly ownerId: string;
  readonly cityId: string;
  readonly turnCompleted: number;
}

export interface BuiltNationalProjectRecord {
  readonly civId: string;
  readonly cityId: string;
  readonly eraBuilt: number;
}

export interface DestroyedStrongholdRecord {
  readonly civId: string;
  readonly campId: string;
  readonly position: HexCoord;
  readonly turn: number;
}

export type LegendaryWonderDiscoverySiteType = 'natural-wonder' | 'tribal-village';

export interface LegendaryWonderDiscoveredSiteRecord {
  readonly civId: string;
  readonly siteId: string;
  readonly siteType: LegendaryWonderDiscoverySiteType;
  readonly position: HexCoord;
  readonly turn: number;
}

export interface LegendaryWonderNetworkPlanResolutionRecord {
  readonly civId: string;
  readonly planId: string;
  readonly definitionId: string;
  readonly cityId?: string;
  readonly stable: boolean;
  readonly turn: number;
}

export type LegendaryWonderMilitaryFact =
  | {
    readonly id: string;
    readonly kind: 'surviving-combat-win';
    readonly civId: string;
    readonly unitId: string;
    readonly role: CombatRole;
    readonly turn: number;
  }
  | {
    readonly id: string;
    readonly kind: 'fort-completed';
    readonly civId: string;
    readonly cityId: string;
    readonly position: HexCoord;
    readonly turn: number;
  }
  | {
    readonly id: string;
    readonly kind: 'fortification-repel';
    readonly civId: string;
    readonly unitId: string;
    readonly tier: 'fort' | 'citadel';
    readonly turn: number;
  }
  | {
    readonly id: string;
    readonly kind: 'successful-interception';
    readonly civId: string;
    readonly interceptorId: string;
    readonly turn: number;
  };

export interface LegendaryWonderHistory {
  readonly destroyedStrongholds: readonly DestroyedStrongholdRecord[];
  readonly discoveredSites: readonly LegendaryWonderDiscoveredSiteRecord[];
  readonly networkPlanResolutions?: readonly LegendaryWonderNetworkPlanResolutionRecord[];
  readonly militaryFacts?: readonly LegendaryWonderMilitaryFact[];
}

// --- Great Generals (#544 MR3, heroic commands #544 MR4) ---

export type HeroicAbilityId = 'rally' | 'seize_the_moment' | 'last_stand' | 'breach';

/** #544 MR4: Last Stand's shared formation state — one object drives both
 * the ongoing defense multiplier (read every combat while unexpired) and
 * the one-time "Hold!" survival save (consumed formation-wide on first
 * trigger, see consumeLastStandHoldFormationWide). */
export interface LastStandHoldState {
  readonly formationId: string;
  readonly defenseBonusMultiplier: number;
  readonly expiresTurn: number; // inclusive: still active while state.turn <= expiresTurn
  /** #887 MR1: the stable id of the General who issued this hold (gen_* or
   * generated:*), so a `unit-saved` / `battle-influenced` career event can be
   * attributed even after the General unit itself is gone. Absent on a
   * pre-#887 in-flight hold — that one hold then yields no attribution. */
  readonly generalDefinitionId?: string;
}

export interface GeneralProgressState {
  readonly points: number;
  readonly generalsEarned: number; // count of thresholds crossed so far, this game
}

/**
 * #544 MR3: a Great General identity — either an authored roster entry
 * (`src/systems/great-general-definitions.ts`) or a #888 fallback-generated
 * officer (`origin: 'generated'`, persisted in `GameState.generatedGenerals`).
 * Lives in core `types.ts` alongside `GeneralHistoryEntry` /
 * `PendingGeneralCandidateChoice` because `GameState` now references it;
 * `great-general-definitions.ts` re-exports it for existing importers.
 */
export interface GeneralDefinition {
  readonly id: string;
  readonly name: string;
  /** CivDefinition.id values this commander is thematically tied to. Empty
   * array = universal/fantasy fallback, drawable by any civ. */
  readonly civTypeEligibility: readonly string[];
  readonly era: number; // 1-12, matches this codebase's existing era numbering
  readonly descriptor: string; // one-line contextual text (contract §13 "Candidate presentation")
  readonly portraitIcon: string; // single emoji — non-bespoke-art icon convention
  readonly commandRange: number;
  readonly commandCapacity: number;
  readonly abilityIds: readonly HeroicAbilityId[];
  readonly maxCommandCharges: number;
  readonly cooldownTurns: number;
  /** #888: `'generated'` on a fallback officer; absent on authored entries. A
   * discriminator for #885/#886/#889 to opt generated identities in/out of
   * future per-identity content without another schema change. */
  readonly origin?: 'generated';
}

/** #888: a fallback-generated officer identity — structurally a
 * `GeneralDefinition` with `origin` pinned, so every consumer works unchanged
 * once it resolves through `resolveGeneralDefinition`. The persisted record in
 * `GameState.generatedGenerals` is authoritative; name pools are never
 * re-consulted to resolve one, so a pool edit cannot rename an existing officer. */
export interface GeneratedGeneralIdentity extends GeneralDefinition {
  readonly origin: 'generated';
}

export interface GeneralHistoryEntry {
  readonly unitId: string;
  readonly generalDefinitionId: string;
  readonly spawnedTurn: number;
  readonly diedTurn?: number;
  /** #544 MR4: set once the General's career ends by either path. Absent
   * means still active. */
  readonly outcome?: 'retired' | 'died';
  readonly retiredTurn?: number;
  /** #544 MR4 contract §23: "one concise end-of-career line." */
  readonly endOfCareerLine?: string;
  /** #544 MR4 contract §23: "heroic commands used/counts." Snapshotted from
   * the unit's own generalCommandChargesUsed at the moment its career ends,
   * since the live Unit record is gone after removal. */
  readonly heroicCommandsUsed?: number;
  /** #887 MR1: the campaign chronicle — meaningful career moments recorded at
   * canonical gameplay mutation sources (never reconstructed from later state).
   * Appended in mutation order; same-turn order = array order. Absent on a
   * pre-#887 entry (migration 24 backfills `[]` without fabricating history). */
  readonly careerEvents?: readonly GeneralCareerEvent[];
}

/** #887 MR1: why a General is credited with influencing a battle. */
export type GeneralCareerEventReason = 'last-stand' | 'seize';

/**
 * #887 MR1: one recorded moment in a Great General's career. Plain serializable
 * facts only — no display strings, no #886 profile prose, no #885 specialty
 * copy. Presentation resolves names/profile/specialty from the definition later.
 * Stored inside the owning `GeneralHistoryEntry.careerEvents`.
 */
export type GeneralCareerEvent =
  | { readonly type: 'spawned'; readonly turn: number }
  | { readonly type: 'rally-used'; readonly turn: number; readonly unitsAffected: number; readonly totalHpRestored: number }
  | { readonly type: 'seize-used'; readonly turn: number; readonly unitsRefreshed: number }
  | { readonly type: 'last-stand-issued'; readonly turn: number; readonly unitsProtected: number }
  | { readonly type: 'unit-saved'; readonly turn: number; readonly via: 'last-stand'; readonly unitId: string; readonly unitType: UnitType; readonly remainingHp: number; readonly location: HexCoord }
  | { readonly type: 'battle-influenced'; readonly turn: number; readonly combatId: string; readonly reasons: readonly GeneralCareerEventReason[]; readonly location: HexCoord }
  | { readonly type: 'city-defended'; readonly turn: number; readonly cityId: string; readonly cityName: string }
  | { readonly type: 'city-captured'; readonly turn: number; readonly cityId: string; readonly cityName: string }
  | { readonly type: 'final-command'; readonly turn: number }
  | { readonly type: 'retired'; readonly turn: number; readonly reason: 'charges-expended' }
  | { readonly type: 'killed'; readonly turn: number };

export interface PendingGeneralCandidateChoice {
  readonly civId: string;             // slayer civ; only this civ may resolve it
  readonly candidateDefinitionIds: readonly string[]; // 2-3 GENERAL_DEFINITIONS ids, already generated
  readonly triggerEventLabel: string; // e.g. "city:captured" -- context text for the panel
}

export type LegendaryWonderIntelKind = 'started' | 'completed' | 'host-location-known';

export interface LegacyLegendaryWonderStartedIntelEntry {
  readonly projectKey: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly revealedTurn: number;
  readonly intelLevel: 'started';
  readonly kind?: undefined;
  readonly eventId?: undefined;
}

export interface LegendaryWonderStartedIntelEntry {
  readonly kind: 'started';
  readonly eventId: string;
  readonly projectKey: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly revealedTurn: number;
  readonly intelLevel?: 'started';
}

export interface LegendaryWonderCompletedIntelEntry {
  readonly kind: 'completed';
  readonly eventId: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly completionTurn: number;
  readonly learnedTurn: number;
}

export interface LegendaryWonderHostLocationIntelEntry {
  readonly kind: 'host-location-known';
  readonly eventId: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly coord: HexCoord;
  readonly learnedTurn: number;
  readonly source: 'spy-location' | 'map-intel' | 'debug-grant';
}

export type LegendaryWonderIntelEntry =
  | LegacyLegendaryWonderStartedIntelEntry
  | LegendaryWonderStartedIntelEntry
  | LegendaryWonderCompletedIntelEntry
  | LegendaryWonderHostLocationIntelEntry;

export type NormalizedLegendaryWonderIntelEntry =
  | LegendaryWonderStartedIntelEntry
  | LegendaryWonderCompletedIntelEntry
  | LegendaryWonderHostLocationIntelEntry;

// --- Tribal Villages ---

export interface TribalVillage {
  readonly id: string;
  readonly position: HexCoord;
}

// --- Map ---

export type VisibilityState = 'unexplored' | 'fog' | 'visible';

export interface HexTile {
  readonly coord: HexCoord;
  readonly terrain: TerrainType;
  readonly elevation: Elevation;
  readonly resource: string | null;          // strategic/luxury resource on this tile
  readonly improvement: ImprovementType;
  readonly owner: string | null;             // civilization ID that owns this tile
  readonly improvementTurnsLeft: number;     // turns remaining to complete improvement
  readonly improvementOwner?: string;        // civ that started the in-progress improvement
  readonly hasRiver: boolean;
  readonly wonder: string | null;           // wonder definition ID
  readonly regionKey?: string;              // landmass ID for threat pressure (e.g. 'continent-0', 'island-2')
  readonly freightPassage?: FreightPassage; // overlays the land terrain on authored maps
  // Roads are an overlay, not a replacement improvement — a tile can have a farm AND a road.
  readonly hasRoad?: boolean;               // optional: legacy saves default falsy, no migration needed
  readonly roadTurnsLeft?: number;          // turns remaining to complete an in-progress road
  readonly roadOwner?: string;              // civ that started the in-progress road
  readonly devastatedUntilTurn?: number;    // catastrophe crisis: tile yields zero until this turn
  /**
   * Turn a completed Fort improvement most recently changed owner (#544).
   * `undefined` means "never captured" — always stabilized. Reset on every
   * ownership change (contract §7), mirroring `City.conquestTurn`'s
   * existing pattern for cities.
   */
  readonly fortStabilizationSinceTurn?: number;
}

export interface GameMap {
  readonly width: number;
  readonly height: number;
  readonly tiles: Readonly<Record<string, HexTile>>;   // key is "q,r"
  readonly wrapsHorizontally: boolean;
  readonly rivers: ReadonlyArray<{ readonly from: HexCoord; readonly to: HexCoord }>;
}

export interface TerritoryFrontierState {
  readonly coord: HexCoord;
  readonly holderCivId: string;
  readonly challengerCivId: string;
  readonly holderCityId: string;
  readonly challengerCityId: string;
  readonly progress: number;
  readonly trend: 'held' | 'contested' | 'likely-to-flip';
  readonly reason: string;
}

// --- Visibility (per player) ---

export interface VisibilityMap {
  readonly tiles: Readonly<Record<string, VisibilityState>>; // key is "q,r"
  readonly lastSeen?: Readonly<Record<string, LastSeenTilePresentation>>;
}

export interface LastSeenCityPresentation {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly population: number;
  readonly defense?: 'open' | 'fortified';
  readonly hpBand?: LastSeenHealthBand;
}

export type LastSeenHealthBand = 'healthy' | 'damaged' | 'critical';

export interface LastSeenUnitPresentation {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly healthBand: LastSeenHealthBand;
}

export interface LastSeenTilePresentation {
  readonly coord: HexCoord;
  readonly terrain: TerrainType;
  readonly elevation: Elevation;
  readonly resource: string | null;
  readonly improvement: ImprovementType;
  readonly improvementTurnsLeft: number;
  readonly owner: string | null;
  readonly hasRiver: boolean;
  readonly wonder: string | null;
  readonly hasRoad?: boolean;
  readonly hasRail?: boolean;
  readonly city?: LastSeenCityPresentation;
  readonly observedTurn?: number;
  readonly source?: 'observed' | 'legacy-reconstructed';
  readonly units?: readonly LastSeenUnitPresentation[];
}

// --- Units ---

export type UnitType =
  | 'settler' | 'worker' | 'scout' | 'warrior' | 'archer' | 'missionary'
  | 'swordsman' | 'pikeman' | 'musketeer' | 'galley' | 'trireme'
  | 'axeman' | 'spearman' | 'horseman' | 'chariot' | 'cavalry' | 'armored_car' | 'knight' | 'cuirassier'
  | 'crossbowman' | 'catapult' | 'trebuchet' | 'ballista' | 'cannon' | 'grenadier' | 'marine' | 'rifleman' | 'ironclad'
  | 'frigate' | 'destroyer' | 'artillery' | 'rocket_artillery' | 'infantry' | 'mechanized_infantry'
  | 'machine_gunner' | 'pre_dreadnought' | 'battleship' | 'missile_cruiser'
  | 'observation_balloon' | 'biplane' | 'wwii_fighter' | 'jet_fighter' | 'bomber' | 'recon_aircraft'
  | 'tank' | 'main_battle_tank' | 'anti_tank_gun' | 'mobile_aa' | 'submarine' | 'carrier'
  | 'naval_strike_aircraft' | 'maritime_patrol_aircraft' | 'supercarrier'
  | 'attack_helicopter' | 'missile_submarine'
  | 'spy_scout' | 'spy_informant' | 'spy_agent' | 'spy_operative' | 'spy_intelligence_officer' | 'spy_station_chief' | 'spy_hacker'
  | 'scout_hound' | 'shadow_warden' | 'war_hound' | 'beast_handler' | 'war_elephant'
  | 'caravan' | 'merchant_wagon' | 'freight_convoy'
  | 'naval_trader' | 'steamship_trader' | 'cargo_freighter' | 'container_ship'
  | 'air_freighter' | 'jet_freighter' | 'global_air_cargo'
  | 'expedition'
  | 'transport'
  | 'carrack' | 'galleon' | 'steamship' | 'troop_transport'
  | 'pirate_galley' | 'pirate_corsair' | 'pirate_frigate'
  | 'pirate_ironclad' | 'pirate_fast_attack_craft' | 'pirate_mothership'
  | 'beast_boar' | 'beast_wolf' | 'beast_basilisk' | 'beast_sea_serpent'
  | 'beast_wurm' | 'beast_roc' | 'beast_hydra' | 'beast_dragon' | 'beast_stampede_herd' | 'rogue_handler' | 'rogue_elephant'
  | 'cyber_unit' | 'stealth_bomber'
  | 'combat_drone' | 'autonomous_frigate' | 'exosuit_infantry' | 'propagandist' | 'drone_controller'
  | 'paratrooper'
  | 'great_general';

/** Declarative composition slot for ordinary barbarian camps. */
export type BarbarianRoleSlot = 'frontline' | 'ranged' | 'siege' | 'mobile' | 'specialist' | 'anti-air';
export type BarbarianRarity = 'common' | 'uncommon' | 'rare';
export type BarbarianObservationRequirement = 'armor' | 'air';
export type BarbarianExclusionReason =
  | 'civilian'
  | 'naval'
  | 'air'
  | 'unique'
  | 'crisis'
  | 'strategic-deterrence'
  | 'unsupported';

/**
 * Static composition metadata. The barbarian composer will consume this in a
 * later issue; keeping it data-only here preserves the existing live roster.
 */
export type BarbarianEligibility =
  | {
      status: 'eligible';
      eraWindow: { min: number; max?: number };
      roleSlot: BarbarianRoleSlot;
      weight: number;
      rarity: BarbarianRarity;
      /** Ceiling while a camp remains below the escalation threshold. */
      maxPerCampBeforeEscalation?: number;
      /** Absolute ceiling, regardless of camp escalation. */
      maxPerCamp?: number;
      requiresObservation?: BarbarianObservationRequirement;
      excludesUnits?: readonly UnitType[];
    }
  | { status: 'excluded'; reason: BarbarianExclusionReason };

export interface UnitAttackProfile {
  kind: 'melee' | 'ranged' | 'siege' | 'bombard';
  range: number;
  targets: Array<'unit' | 'city'>;
  /** Unit domains this profile can engage. Omitted profiles use canonical legacy defaults. */
  targetDomains?: Array<'land' | 'naval' | 'air'>;
}

export type AirInterceptionDefense =
  | { kind: 'turret-fire'; counterDamageMultiplier: number }
  | { kind: 'evasion'; incomingDamageMultiplier: number };

export type AirBaseKind = 'airfield' | 'helicopter_base' | 'stealth_airbase' | 'carrier';
export type AirMission = 'strike' | 'intercept' | 'rebase' | 'recon' | 'patrol';
export type AirBaseRef = { readonly kind: 'city'; readonly cityId: string } | { readonly kind: 'carrier'; readonly unitId: string };

export interface AirOperationDefinition {
  baseKinds: AirBaseKind[];
  operationalRange: number;
  ferryRange: number;
  missions: AirMission[];
  carrierEligible: boolean;
  interceptionStrengthMultiplier?: number;
}

export interface ParadropCapability {
  /** Hex distance from the launch city, wrap-aware. Not airOperation's operationalRange/ferryRange — a Paratrooper is a land unit, not an aircraft, and doesn't occupy an air-base roster slot. */
  range: number;
  /** Building kinds on a friendly city that make it a valid launch point. Reuses AirBaseKind (not narrowed) so a future launch point is a data change, not a type change; only 'airfield' is populated today. */
  baseKinds: AirBaseKind[];
}

export interface AirAssaultCapability {
  /** Building kinds this unit's air-base roster can launch an Air Assault from. Reuses AirBaseKind like ParadropCapability does, for the same reason — a future launch point is a data change, not a type change; only 'helicopter_base' is populated today. */
  baseKinds: AirBaseKind[];
}

export type AirDefenseProviderKind = 'building' | 'unit' | 'naval-unit';
export interface AirDefenseProviderDefinition { id: string; kind: AirDefenseProviderKind; radius: number; defenseModifier: number; stackingGroup: string; label: string; protectedDomains?: Array<'land' | 'naval' | 'air'>; }
export type AirDefenseProviderCapability = Omit<AirDefenseProviderDefinition, 'id' | 'kind' | 'label'> & {
  /** Completed city-building IDs required for this provider to operate. */
  requiresCompletedBuildingIds?: readonly string[];
};
export interface AirDefenseCoverageProvider { id: string; label: string; position: HexCoord; ownerId: string; radius: number; defenseModifier: number; stackingGroup: string; protectedDomains?: Array<'land' | 'naval' | 'air'>; }
export interface AirDefenseCoverageResult { flatDefenseModifier: number; facts: CombatModifierFact[]; providers: AirDefenseCoverageProvider[]; }

export interface StrategicLaunchCapability {
  /** Hex range from the platform's position, wrap-aware; 'unlimited' for a fixed
   * silo with no maximum reach (#545 spec §3/§4). Never a sentinel number. */
  range: number | 'unlimited';
}

export interface UnitDefinition {
  type: UnitType;
  name: string;
  movementPoints: number;
  visionRange: number;
  strength: number;          // 0 for non-combat units
  canFoundCity: boolean;
  canBuildImprovements: boolean;
  productionCost: number;
  /** Ordinary-camp composition metadata; static until the barbarian composer consumes it. */
  barbarianEligibility: BarbarianEligibility;
  domain?: 'land' | 'naval' | 'air';
  waterAccess?: 'coastal' | 'ocean'; // required whenever domain === 'naval' — see #751
  spyDetectionChance?: number; // 0–1, probability per adjacent spy unit per turn
  attackProfile?: UnitAttackProfile;
  splash?: UnitSplashCapability;
  airInterceptionDefense?: AirInterceptionDefense;
  airOperation?: AirOperationDefinition;
  paradrop?: ParadropCapability;
  /** Air-base-roster-driven troop insertion (see airborne-system.ts's executeAirAssault). Range is read from this same unit's airOperation.operationalRange, not stored here — the two must never drift apart by editing one and not the other (see the code comment at attack_helicopter's operationalRange definition). */
  airAssault?: AirAssaultCapability;
  /** True on units eligible to be carried by another unit's Air Assault action. Not derived from UnitClass — 'gunpowder' is too broad (also covers artillery/AA/anti-tank). */
  airAssaultPassengerEligible?: true;
  airDefenseProvider?: AirDefenseProviderCapability;
  /** #545: this unit is a strategic-launch platform once built (Missile Submarine). */
  strategicLaunchPlatform?: StrategicLaunchCapability;
  terrainCostOverrides?: Partial<Record<string, number>>;
  cargoCapacity?: number;
  /** Dedicated trade-cargo space; never the troop-transport `cargoCapacity`. */
  tradeCapacity?: number;
  cargoSize?: number;
  cityAssaultMultiplier?: number;
  combinedArms?: UnitCombinedArmsCapability;
  /** Portion of an improvement-derived Fort/Citadel multiplier that remains. */
  fortificationPenetration?: number;
  /** ASW specialist radius: detects concealed submarines within this range instead of
   * the ordinary adjacency-only rule. See src/systems/concealment.ts. */
  detection?: NavalDetectionCapability;
  /** Air-base roster slots this naval unit's own deck provides when hosting an AirBaseRef{kind:'carrier'}. Only meaningful on carrier-capable naval hulls. */
  carrierDeckCapacity?: number;
  /**
   * Whether this unit type is modeled by the land-supply system (#544).
   * Absent means "derive from domain + unit class" (see
   * `unitParticipatesInLandSupply` in supply-participation.ts) — explicit
   * `true`/`false` here always wins over that derivation, so a future
   * non-civ organized force (or the Great General unit, MR3) can opt in
   * without changing engine logic, and a land-military unit can opt out if
   * a future design needs an exception.
   */
  participatesInLandSupply?: boolean;
  /**
   * How many land-supply "slots" a participating land unit consumes from a
   * naval logistics source (#544 §10). Initialized to the same number as
   * `cargoSize` where applicable, but read independently — never derived
   * from `cargoSize` at runtime, so the two can diverge in a future balance
   * pass without a code change.
   */
  landSupplyCost?: number;
  /** Naval only: total land-supply slots this ship can project (#544 §10). */
  landSupplyCapacity?: number;
  /** Naval only: hex range within which it can shore-supply (#544 §10). */
  projectsLandSupplyRange?: number;
}

export type LandSupplyState = 'full' | 'stable-unsupported' | 'grace' | 'degraded' | 'severe';

/**
 * #883 naval operational endurance. Only the history that cannot be re-derived is stored: how many
 * rounds this ship has been operating away from a friendly port (weighted by high-intensity action).
 * The ready / extended / depleted status is derived from it (`naval-operations.ts`). Absent means
 * "fully ready", so old saves load with every navy at full readiness.
 */
export interface UnitNavalOperations {
  readonly awayTurns: number;
}

export interface UnitLandSupplyStatus {
  readonly state: LandSupplyState;
  /** Consecutive owner-turns ending in hostile territory with no covering source. Resets to 0 the instant either condition is false. */
  readonly hostileUnsupportedTurns: number;
  /** Consecutive owner-turns at Full Supply without attacking — drives field-recovery clearing. */
  readonly suppliedTurnsSinceRecovery: number;
}

export interface NavalDetectionCapability {
  concealedNavalRange: number;
}

export interface UnitCombinedArmsCapability {
  provides?: readonly string[];
  requiresAdjacent?: { providerTag: string; multiplier: number; label: string };
}

export interface UnitSplashCapability {
  damageFraction: number;
  maxTargets: number;
  label: string;
}

export interface WorkerTask {
  readonly action: WorkerActionType;
  readonly coord: HexCoord;
}

export interface Unit {
  readonly id: string;
  readonly type: UnitType;
  readonly owner: string;             // civilization ID
  readonly position: HexCoord;
  readonly movementPointsLeft: number;
  readonly movementBonus?: number;    // civ-specific persistent bonus applied on turn reset
  readonly health: number;            // 0-100
  readonly experience: number;
  /** Scenario-owned combat value; absent units use their catalog definition. */
  readonly combatStrengthOverride?: number;
  readonly hasMoved: boolean;
  readonly hasActed: boolean;         // used action this turn (build, found, etc.)
  readonly chargesRemaining?: number; // workers default to 2; omitted on legacy saves
  readonly missionaryCooldownUntilTurn?: number; // set after preach(); missionary can't preach again until state.turn >= this
  readonly workerTask?: WorkerTask;    // active multi-turn improvement the worker is assigned to
  readonly isResting: boolean;        // player explicitly chose to rest/heal this turn
  readonly skippedTurn?: boolean;     // player chose to hold this unit out of unit cycling this turn
  readonly isFortified?: boolean;    // unit is in defensive stance; excluded from unmoved-unit cycling, +25% defense
  readonly geneTherapyReady?: boolean;
  // undefined = tech never researched; true = charged and ready; false = cooldown (must rest in city to reset)
  /** #544 land-supply progression. Absent means "never resolved" — treated identically to Full Supply. */
  readonly landSupply?: UnitLandSupplyStatus;
  /** #883 naval endurance history. Absent = ready. Never read directly; use `naval-operations.ts`. */
  readonly navalOps?: UnitNavalOperations;
  /** #884 aircraft strain from flown missions. Absent = ready. Never read directly; use `air-readiness.ts`. */
  readonly airStrain?: number;
  readonly automation?:
    | { readonly mode: 'auto-explore'; readonly lastTargets: readonly string[]; readonly startedTurn: number }
    | { readonly mode: 'journey'; readonly destination: HexCoord }
    /**
     * #974 Hold Siege: keep bombarding one city each turn until something stops it. A siege
     * takes at least 5 turns by design (the per-turn damage cap), so without this the player
     * clicks the same button five times per unit -- a chore, not a decision.
     */
    | { readonly mode: 'hold-siege'; readonly cityId: string; readonly startedTurn: number };
  readonly committedToRouteId?: string;   // set on establish; blocks movement while set
  readonly routeDirection?: 'positioning' | 'outbound' | 'inbound';  // S6b uses; 'positioning' = travelling to the route origin (#1500)
  readonly cargoUnitIds?: readonly string[];      // unit ids loaded into this carrier
  readonly transportId?: string;         // set when this unit is loaded as cargo
  readonly airBase?: AirBaseRef;
  readonly airMission?: 'intercept';
  readonly interceptedTurn?: number;
  /** Set true when a concealed submarine fires; makes it visible/targetable to every
   * civ with fog visibility of its tile for the rest of this round. Cleared the same
   * way hasActed resets at the owning civ's next turn-start. See concealment.ts. */
  readonly revealedThisTurn?: boolean;
  /** #544 MR3: which GENERAL_DEFINITIONS entry this specific great_general
   * instance is. Absent for every other unit type. */
  readonly generalDefinitionId?: string;
  /** #544 MR3: true only on the turn a General spawns (contract §13: "no
   * heroic command on spawn turn, no passive stabilization on spawn turn,
   * operational next owner turn"). Cleared at the start of this unit's
   * owner's next turn. */
  readonly generalNoCommandThisTurn?: boolean;
  /** #544 MR4: charges spent out of GeneralDefinition.maxCommandCharges.
   * Absent = 0 used (full charges) — legacy-save-safe by construction, same
   * convention as chargesRemaining. */
  readonly generalCommandChargesUsed?: number;
  /** #544 MR4: unit can't issue another heroic command until
   * state.turn >= this. Absent = no active cooldown. Mirrors
   * missionaryCooldownUntilTurn exactly. */
  readonly generalCommandCooldownUntilTurn?: number;
  /** #544 MR4 contract §18: Rally "prevents worsening again until next
   * owner turn." Consumed by advanceOverextensionStage's stabilizedByGeneral
   * input for the remainder of this round, then cleared by resetUnitTurn at
   * this unit's owner's next turn. */
  readonly rallyProtectedThisRound?: boolean;
  /** #1807: the active Seize the Moment grant. Set by issueSeizeTheMoment on each
   * activated unit; the granted budget is SEIZE_GRANT_MOVEMENT_POINTS movement point(s)
   * gated by this marker while `turn === state.turn` and `spent` is unset.
   * `spent` is written once — by the movement executor, when the unit repositions —
   * and ends the grant's attack permission (every attack path already zeroes the
   * granted movement itself). The marker itself survives every spend (read by
   * combat/capture career attribution to credit that General with "battle influenced
   * (seize)", spent or not) and is cleared by resetUnitTurn alongside
   * rallyProtectedThisRound. `canSpendUnitAction` is the one gate that reads it. */
  readonly seizeGrantedBy?: { readonly generalDefinitionId: string; readonly turn: number; readonly spent?: boolean };
  /** #544 MR4 contract §20: Last Stand's defense bonus + one-time Hold save
   * for this unit's formation. Absent = not under Last Stand. */
  readonly lastStandHold?: LastStandHoldState;
  /** #544 MR4 contract §19: "a unit may not chain multiple captures in the
   * same turn." Set by beginMajorCityAssault on the capturing unit;
   * cleared by resetUnitTurn. */
  readonly hasCapturedCityThisTurn?: boolean;
  /** #544 contract §19 item 67: "no refresh of once-per-turn special
   * abilities." Seize grants its extra action by clearing `hasActed`, so any
   * ability whose once-per-turn gate is ONLY that bit would come back with it.
   * This marker is that gate's independent witness: the ability's executor sets
   * it (together with the action it spends) and refuses a repeat while
   * `.turn === state.turn`, so the ability's own once-per-turn limit survives
   * any refund of the generic action bit. Cleared by resetUnitTurn.
   * Currently written by usePropagandistAction (Rally/Undermine). */
  readonly specialActionUsedTurn?: number;
}

export interface CrisisForce {
  readonly id: string;
  readonly targetCivId: string;
  readonly unitIds: readonly string[];
  readonly createdTurn: number;
  readonly severity: OpponentChallenge;
  readonly herdRoutes?: Readonly<Record<string, HerdRoute>>;
}

export interface HerdRoute {
  readonly unitId: string;
  readonly committedTurn: number;
  readonly steps: readonly HexCoord[];
}

export type StampedePhase = 'warning' | 'active' | 'resolved';

/** Target-scoped, serializable lifecycle and recurrence facts for Beast Stampedes. */
export interface StampedeState {
  readonly targetCivId: string;
  readonly forceId?: string;
  readonly phase?: StampedePhase;
  readonly createdTurn?: number;
  readonly resolvedTurn?: number;
  readonly eligibleTurns: number;
  readonly activeTurns: number;
  readonly cityDamage: number;
  readonly civilianDeaths: number;
  readonly pillagedTileKeys: readonly string[];
  /** Reset at the start of each active pass; total history stays in pillagedTileKeys. */
  readonly pillagesThisTurn?: number;
  readonly outcome?: StampedeOutcome;
  readonly rewardGranted?: boolean;
  readonly herdingInsight?: { readonly expiresTurn: number; readonly consumed?: boolean };
  /** Persisted so an expired charge only converts when its unit never became trainable. */
  readonly herdingInsightEligibleUnitSeen?: boolean;
  readonly lastResolvedTurn?: number;
}

export type RogueElephantHostPhase = 'warning' | 'active' | 'dispersing' | 'resolved';
export type RogueHostTarget =
  | { readonly kind: 'valuable-improvement'; readonly tileKey: string }
  | { readonly kind: 'fort'; readonly tileKey: string }
  | { readonly kind: 'city-approach'; readonly cityId: string; readonly tileKey: string };

/** Target-scoped lifecycle facts for the coordinated Rogue Elephant Host. */
export interface RogueElephantHostState {
  readonly targetCivId: string;
  readonly forceId?: string;
  readonly phase?: RogueElephantHostPhase;
  readonly createdTurn?: number;
  /** Retained after #706 resolution so the Host can occur at most once per game. */
  readonly completed?: boolean;
  readonly target?: RogueHostTarget;
  /** A broken command keeps its own short lifecycle; it is not an ordinary Stampede. */
  readonly dispersalTurnsRemaining?: number;
  readonly outcome?: RogueElephantHostOutcome;
  readonly resolvedTurn?: number;
  readonly rewardGranted?: boolean;
  readonly recoveredHarnesses?: { readonly expiresTurn: number; readonly consumed?: boolean };
  /** Persisted so expiry converts only if War Elephant never became trainable. */
  readonly recoveredHarnessesEligibleUnitSeen?: boolean;
}

// --- Cities ---

export type BuildingCategory = 'production' | 'food' | 'science' | 'economy' | 'military' | 'culture' | 'espionage';
export type CityFocus = 'balanced' | 'food' | 'production' | 'gold' | 'science' | 'custom';
export type CityMaturity = 'outpost' | 'village' | 'town' | 'city' | 'metropolis';

export interface NationalProject {
  homeEra: number;
  // #591 MR4: one-time permanent-trigger project (e.g. Sacred Council). Buildable from
  // homeEra onward with NO upper build-window bound, and NEVER expires. See
  // .claude/rules/balance-wonders-and-projects.md "Milestone National Projects".
  milestone?: true;
}

export interface Building {
  id: string;
  name: string;
  category?: BuildingCategory;
  yields: ResourceYield;
  productionCost: number;
  description: string;
  techRequired?: string | null;
  /** #1512 MR15: optional industrial fuel demand and its graceful fallback output. */
  fuelDemand?: FuelDemand;
  /** Additional technologies required alongside the legacy single-tech gate. */
  requiredTechs?: string[];
  coastalRequired?: boolean;
  pacing?: PacingMetadata;
  /**
   * #1506 MR09: the item's explicit hard-material recipe — the editable authority. `resourceRequired`
   * is derived from it at catalog build time while the remaining legacy consumers migrate.
   */
  materialCosts?: MaterialCostRow[];
  resourceRequired?: ResourceType[];
  routeCapacity?: number;   // trade route slots added to the FROM city; 0 or absent = none
  requiresBuildings?: string[];   // chain of building IDs that must be built first
  /** This project may be placed only outside the civilization's true capital. */
  cannotBuildInCapital?: true;
  uniquePerEmpire?: true;         // only one instance per civ (used by national projects)
  nationalProject?: NationalProject;  // present when this building is a national project
  civYieldBonus?: Partial<ResourceYield>;  // empire-wide yield bonus while active
  obsoletedByTech?: string;  // once this tech completes, building is hidden from queue, silently dequeued, upkeep-free
  happiness?: number;  // per-city unrest-pressure reduction while built (#552); NOT for nationalProject buildings — those must be empire-wide, see balance-wonders-and-projects.md
  /** AI priority granted only when this city has a live detected hostile-spy threat. */
  defensiveEspionageAiValue?: number;
  airDefenseProvider?: AirDefenseProviderCapability;
  /** #545: this building is a strategic-launch platform once built (Missile Silo). */
  strategicLaunchPlatform?: StrategicLaunchCapability;
  /** #545: completing this item does not persist into city.buildings — it fires
   * completedBuilding for one turn (so turn-manager.ts's completion hook runs), then
   * is immediately re-buildable. Generic primitive for any future repeatable,
   * consumed-on-completion production item; only `warhead` uses it today. */
  consumedOnCompletion?: true;
  /** #545: getAvailableBuildings hides this item once the civ's strategicArsenal
   * is at or above getStrategicArsenalCapacity, or Manhattan Project is unbuilt.
   * Generic gate field; only `warhead` uses it today. */
  arsenalCapacityGated?: true;
}

export interface OccupiedCityState {
  readonly originalOwnerId: string;
  readonly turnsRemaining: number;
}

export interface City {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly position: HexCoord;
  readonly population: number;
  readonly food: number;              // accumulated food toward next population
  readonly foodNeeded: number;        // food required for next pop
  readonly buildings: readonly string[];       // building IDs
  readonly productionQueue: readonly string[]; // what's being built (building or unit ID)
  readonly productionProgress: number;
  /** One-time save-migration exemption for pre-resource-gate queued items. */
  readonly legacyResourceGrace?: readonly string[];
  /** One-time save-migration exemption for queued items retimed behind new technologies. */
  readonly legacyTechGrace?: readonly string[];
  /** #1506 MR09: occurrence identity and the active item's held material commitment. Absent = neutral. */
  readonly productionMaterials?: CityProductionMaterials;
  readonly ownedTiles: readonly HexCoord[];    // city territory/control, not active citizen assignment
  readonly workedTiles: readonly HexCoord[];
  readonly focus: CityFocus;
  readonly maturity: CityMaturity;
  readonly lastFocusReminderTurn?: number;
  readonly cyberMarketDisruption?: { readonly turnsRemaining: number };
  readonly unrestLevel: 0 | 1 | 2;     // 0=stable, 1=unrest, 2=revolt
  readonly unrestTurns: number;         // turns spent at current unrest level (>= 1 when unrestLevel > 0)
  readonly conquestTurn?: number;       // turn this city was captured; cleared after 15 turns
  /**
   * #1338: the light-only Imperial Levy a conqueror may place on a city held by
   * recent conquest. Absent means no levy. Cleared when the city stops satisfying
   * the recent-conquest state, and never inherited by a new captor.
   */
  readonly levy?: 'light';
  /** Turn this city's levy was last set or cleared; enforces the anti-thrash lock. */
  readonly levyChangedTurn?: number;
  readonly occupation?: OccupiedCityState;
  readonly spyUnrestBonus: number;      // bonus pressure injected by enemy espionage; decays 5/turn
  readonly productionDisabledTurns?: number; // late-game sabotage/cyber effect timer
  readonly appeasedOnTurn?: number;     // turn appeaseFaction last succeeded on this city; blocks a second appease the same turn
  readonly idleProduction?: 'gold' | 'science' | null; // conversion mode when queue is empty
  readonly hp?: number;               // city hit points for pirate siege (default 100)
  /**
   * #974: per-turn bombardment bookkeeping. Drives two things at once -- the per-city
   * per-turn damage cap (`hpLostThisTurn`, reset when `turn` is stale) and HP-regen
   * suppression (a city shelled within the last turn does not repair). Absent means
   * "never bombarded"; every reader treats it that way, so no save migration is required
   * for correctness -- one is added purely to keep the field explicit in older saves.
   */
  readonly bombardment?: { readonly turn: number; readonly hpLostThisTurn: number };
  /** #939: walls opened by a Siegemaster General's Breach. See `CityBreachState`. */
  readonly breach?: CityBreachState;
  readonly concessionImmunityUntilTurn?: number; // uprising concession: no new unrest until this turn
  readonly resilienceBonusUntilTurn?: number;    // catastrophe recovery: +1 food +1 production until this turn
  /** Global turn when this city's Coastal Battery last returned naval siege damage. */
  readonly coastalBatteryCounterfireTurn?: number;
  /** #1512 MR15: buildings that fell back this round because fuel was unavailable. */
  readonly fuelFallbackBuildingIds?: readonly string[];
}

// --- Economy ---

export type TreasuryStrainLevel = 'none' | 'low' | 'high' | 'critical';
export type EconomyStrainLevel = TreasuryStrainLevel;

export type ProductionDropReason =
  | 'obsoleted'                  // building or unit: obsoletedByTech / isBuildingObsolete fired
  | 'resource-lost'              // building or unit: required resource no longer available
  | 'no-longer-available'        // building or unit: neither obsoleted nor resource-lost explains it
                                  // (e.g. a save-compat queue item whose tech or local prerequisite is unmet)
  | 'build-window-expired'       // national-project building: outside homeEra/homeEra+1
  | 'already-built-elsewhere'    // uniquePerEmpire national-project building: this civ already
                                  // completed it in a different city (#1080 — e.g. a captured
                                  // city inherited a stale queue entry for it)
  | 'coastal-access-lost'        // building or unit: city lost coastal access
  | 'training-building-missing'  // unit: trainedFromBuilding no longer present
  | 'air-base-unavailable';      // unit: compatible base is missing or full

export interface DroppedProductionItem {
  itemId: string;                 // building id (key into BUILDINGS) or UnitType
  itemKind: 'building' | 'unit';
  reason: ProductionDropReason;
}

export interface EconomyMaintenanceBreakdown {
  buildingUpkeep: number;
  unitUpkeep: number;
  freeBuildings: number;
  freeUnits: number;
  paidBuildings: number;
  paidUnits: number;
}

export interface EconomyStatus {
  readonly turn: number;
  readonly grossGoldIncome: number;
  readonly buildingMaintenance: number;
  readonly unitMaintenance: number;
  readonly netGoldPerTurn: number;
  readonly unpaidMaintenance: number;
  readonly strainLevel: TreasuryStrainLevel;
}

// --- Tech ---

export type TechTrack =
  | 'military' | 'economy' | 'science' | 'civics' | 'exploration'
  | 'agriculture' | 'medicine' | 'philosophy' | 'arts' | 'maritime'
  | 'metallurgy' | 'construction' | 'communication' | 'espionage' | 'spirituality';

export type TechStatus = 'locked' | 'available' | 'researching' | 'completed';

export type PacingBand =
  | 'starter'
  | 'core'
  | 'specialist'
  | 'infrastructure'
  | 'power-spike'
  | 'marquee';

export type PacingContentType = 'building' | 'unit' | 'tech' | 'wonder';

export interface PacingMetadata {
  band: PacingBand;
  role: string;
  impact: number;
  scope: 'city' | 'military' | 'empire';
  snowball: number;
  urgency: number;
  situationality: number;
  unlockBreadth: number;
}

export interface Tech {
  id: string;
  name: string;
  track: TechTrack;
  cost: number;
  prerequisites: string[];   // tech IDs
  unlocks: string[];         // effect text only — no unit or building names
  unlocksUnits?: UnitType[];      // trainable unit types gated by this tech
  unlocksBuildings?: string[];    // building IDs (keys of BUILDINGS) gated by this tech
  era: number;               // 1-3 for milestone 1
  historicalStatus?: 'historical' | 'emerging' | 'speculative';
  countsForEraAdvancement?: boolean;
  countsForCityMaturity?: boolean;
  pacing?: PacingMetadata;
}

export interface TechState {
  readonly completed: readonly string[];       // tech IDs
  readonly currentResearch: string | null;
  readonly researchQueue: readonly string[];
  readonly researchProgress: number;
  readonly trackPriorities: Readonly<Record<TechTrack, 'high' | 'medium' | 'low' | 'ignore'>>;
}

// --- Civilization Definitions ---

export type PersonalityTrait = 'aggressive' | 'diplomatic' | 'expansionist' | 'trader';

export interface PersonalityTraits {
  traits: PersonalityTrait[];
  warLikelihood: number;      // 0-1, how likely to declare war
  diplomacyFocus: number;     // 0-1, how much to prioritize diplomacy
  expansionDrive: number;     // 0-1, how much to prioritize expansion
}

export type CivBonusEffect =
  | { type: 'faster_wonders'; speedMultiplier: number }
  | { type: 'auto_roads' }
  | { type: 'diplomacy_start_bonus'; bonus: number }
  | { type: 'mounted_movement'; bonus: number }
  | { type: 'free_tech_on_era' }
  | { type: 'faster_military'; speedMultiplier: number }
  | { type: 'extra_tech_speed'; speedMultiplier: number }
  | { type: 'trade_route_bonus'; bonusGold: number }
  | { type: 'naval_bonus'; visionBonus: number; navalCombatBonus: number }
  | { type: 'combat_production'; productionBonus: number }
  | { type: 'bushido' }
  | { type: 'faster_growth'; foodReduction: number }
  | { type: 'culture_pressure'; radiusBonus: number }
  | { type: 'industrial_efficiency'; productionBonus: number }
  | { type: 'fortified_defense'; defenseBonus: number }
  | { type: 'grassland_cavalry_heal'; healPerTurn: number }
  | { type: 'tundra_bonus'; foodBonus: number; productionBonus: number }
  | { type: 'siege_bonus'; damageMultiplier: number }
  | { type: 'peaceful_growth'; foodBonus: number; militaryPenalty: number }
  | { type: 'forest_industry'; productionBurst: number }
  | { type: 'wonder_rewards'; rewardMultiplier: number }
  | { type: 'naval_raiding'; movementBonus: number; coastalVisionBonus: number }
  | { type: 'homeland_defense'; defenseBonus: number }
  | { type: 'espionage_growth'; experienceBonus: number }
  | { type: 'forest_guardians'; defenseBonus: number; visionBonus: number; concealmentInForest: boolean; forestYieldBonus: number }
  | { type: 'allied_kingdoms'; treatyRelationshipBonus: number; allianceYieldBonus: number }
  | { type: 'coastal_science'; coastalScienceBonus: number; navalProductionBonus: number; navalCombatBonus: number };

export interface CivDefinition {
  id: string;
  name: string;
  color: string;
  leaderName?: string;
  cityNames?: string[];
  bonusName: string;
  bonusDescription: string;
  bonusEffect: CivBonusEffect;
  personality: PersonalityTraits;
  /**
   * Land this civilization leans toward when starts are assigned (design 2026-11-25, B3). Data only: it changes which
   * civilization gets which already-chosen start, never which sites are chosen and never the start floor.
   */
  startPreferences?: StartPreference[];
}

export type CustomCivPrimaryTraitId =
  | 'trade-dominance'
  | 'naval-supremacy'
  | 'scholarly'
  | 'expansionist'
  | 'stealth'
  | 'wonder-craft';

export type CustomCivTemperamentTrait = PersonalityTrait;

export interface CustomCivDefinition {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly leaderName: string;
  readonly cityNames: readonly string[];
  readonly primaryTrait: CustomCivPrimaryTraitId;
  readonly temperamentTraits: readonly CustomCivTemperamentTrait[];
}

// --- Espionage ---

export type SpyStatus =
  | 'idle'         // unit is on the map, available
  | 'stationed'    // infiltrated enemy city, off map
  | 'embedded'     // inside own city doing counter-espionage
  | 'on_mission'   // running a mission, off map
  | 'cooldown'     // between missions or after expulsion, may be on map
  | 'captured'     // caught, awaiting verdict
  | 'interrogated';// being held for interrogation

export type DisguiseType = 'barbarian' | 'warrior' | 'scout' | 'archer' | 'worker';

export type SpyMissionType =
  // Stage 1 (espionage-scouting tech)
  | 'scout_area'          // reveal fog around target city
  | 'monitor_troops'      // report unit movements near city
  // Stage 2 (espionage-informants tech)
  | 'gather_intel'        // reveal tech progress, treasury, treaties
  | 'identify_resources'  // reveal strategic resources in city territory
  | 'monitor_diplomacy'   // see trade partners and relationships
  // Stage 3 (spy-networks or sabotage tech)
  | 'steal_tech'          // copy one tech target has that you don't
  | 'sabotage_production' // target city loses 3-5 turns of production progress
  | 'incite_unrest'       // increase spyUnrestBonus in target city
  | 'counter_espionage'   // passive defensive assignment (increases CI score)
  // Stage 4 (cryptography or counter-intelligence tech)
  | 'assassinate_advisor' // disable one advisor for 10 turns
  | 'forge_documents'     // diplomatic relationship penalty between two other civs
  | 'fund_rebels'         // escalate unrest in already-unrest city
  | 'arms_smuggling'      // spawn hostile units near target city
  // propaganda tech (#524 MR2a): gates flip_loyalty specifically, not the shared Stage 4 set
  | 'flip_loyalty'        // on success, peacefully transfers a foreign non-capital city to the spy's owner
  // Stage 5 (digital-surveillance and cyber-warfare tech)
  | 'cyber_attack'
  | 'misinformation_campaign'
  | 'election_interference'
  | 'satellite_surveillance'
  // covert-operations tech (#526 MR7): human-initiated only, see chooseAiMission
  | 'sabotage_relief'     // pause a rival's outbreak remedy for 4 turns; witnessed on discovery
  // #442 MR1: black-chambers tech (era 5) — its own bucket, not folded into Stage 4
  | 'intercept_courier'   // severs one active trade route touching the target city
  // #442 MR1: diplomatic-networks tech (era 5) — its own bucket, not folded into Stage 4
  | 'bribe_official'      // steals a capped share of the target civ's treasury
  // #442 MR2: disinformation-bureau tech (era 8) — its own bucket, not folded into Stage 4
  | 'expose_scandal'      // bounded relationship penalty between the target and each of its treaty partners
  // #442 MR2: counterintelligence tech (era 9) — its own bucket. Remote-capable (see
  // missionRequiresPlacedSpy) — the first non-digital remote mission, justified inline there.
  | 'signals_intercept';  // one-time empire-wide snapshot of the target civ's unit positions/health

export interface SpyMission {
  readonly type: SpyMissionType;
  readonly turnsRemaining: number;
  readonly turnsTotal: number;
  readonly targetCivId: string;
  readonly targetCityId: string;
}

export type SpyPromotion = 'infiltrator' | 'handler' | 'sentinel';
// infiltrator: bonus to direct-effect missions (steal, sabotage, assassinate, arms)
// handler:     bonus to influence missions (incite, forge, fund_rebels, counter_esp)
// sentinel:    bonus to counter-intelligence and detection avoidance

export interface Spy {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly targetCivId: string | null;
  readonly targetCityId: string | null;
  readonly position: HexCoord | null;       // null when idle at home
  readonly status: SpyStatus;
  readonly experience: number;              // 0-100
  readonly currentMission: SpyMission | null;
  readonly cooldownTurns: number;           // turns until spy can act again after expulsion
  readonly promotion?: SpyPromotion;          // set once, permanent
  readonly promotionAvailable: boolean;       // true when XP >= 60 and no promotion yet (unused for now, for future UI)
  readonly turnedBy?: string;
  readonly feedsFalseIntel?: boolean;
  /** Turn a captor turned this spy; hidden truth on the owner's record, never rendered (only `capturedOnTurn` is owner-known). */
  readonly turnedOnTurn?: number;
  /** Reports this turned spy falsified, so an exposure can strike exactly those (hidden truth, never rendered). */
  readonly falseReports?: readonly FalseReportRef[];
  /** Last turn the owner was told this spy was captured: a fact the owner knows, and the cue to debrief it. */
  readonly capturedOnTurn?: number;
  /** `capturedOnTurn` of a capture whose turning the owner's Security Bureau already resisted. */
  readonly resistedTurningOnCapture?: number;
  /** While set, the spy is being debriefed and runs no missions; resolved on this turn. */
  readonly debriefUntilTurn?: number;
  readonly lastDebriefTurn?: number;
  readonly unitType: UnitType;                   // physical unit type — needed to recreate unit on expulsion
  readonly disguiseAs?: DisguiseType | null;
  readonly infiltrationCityId?: string | null;  // city spy is currently inside
  readonly cityVisionTurnsLeft?: number;        // turns of full city-tile vision remaining
  readonly cooldownMode?: 'stay_low' | 'passive_observe';
  readonly stolenTechFrom?: Readonly<Record<string, readonly string[]>>; // civId -> techIds already stolen
  readonly lastSweepTurn?: number;              // turn the spy last ran a sweep (prevents double-sweep)
}

export interface DetectedSpyThreat {
  readonly cityId: string;
  readonly foreignCivId: string;
  readonly detectedTurn: number;
  readonly expiresOnTurn: number;
}

export type InterrogationIntelType =
  | 'spy_identity' | 'city_location' | 'production_queue'
  | 'wonder_in_progress' | 'map_area' | 'tech_hint';

export interface InterrogationIntel {
  readonly type: InterrogationIntelType;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface InterrogationRecord {
  readonly id: string;
  readonly spyId: string;
  readonly spyOwner: string;
  readonly turnsRemaining: number;
  readonly extractedIntel: readonly InterrogationIntel[];
}

export interface EspionageCivState {
  readonly spies: Readonly<Record<string, Spy>>;
  readonly maxSpies: number;                // scales with espionage tech
  readonly counterIntelligence: Readonly<Record<string, number>>; // cityId -> detection score (0-100)
  readonly detectedThreats?: Readonly<Record<string, DetectedSpyThreat>>;
  // #419 PR 2: hostile operations that landed on this civ, with the evidence state. Optional and additive (absent = none).
  readonly attributedIncidents?: Readonly<Record<string, OperationIncident>>;
  readonly activeInterrogations?: Readonly<Record<string, InterrogationRecord>>;
  readonly recentDetections?: ReadonlyArray<{ readonly position: HexCoord; readonly turn: number; readonly wasDisguised: boolean }>;
  // #442 MR2 signals_intercept: latest empire-wide troop snapshot per target civ. A
  // one-shot intel reveal, not an ongoing grant (unlike satellite_surveillance) — each
  // new signals_intercept overwrites the previous snapshot for that target, since a
  // stale disposition list has no value once the target's units have moved.
  readonly signalsIntelligence?: Readonly<Record<string, { readonly turn: number; readonly units: ReadonlyArray<{ readonly type: UnitType; readonly position: HexCoord; readonly health: number }> }>>;
  // Post-#442 audit fix: monitor_troops/gather_intel/identify_resources/monitor_diplomacy
  // already computed a MissionResult in resolveMissionResult but never persisted or
  // rendered it (dead computed data — see end-to-end-wiring.md). These four fields follow
  // the exact same snapshot-and-overwrite convention signals_intercept established above:
  // one-shot intel, latest report per target replaces the previous one, no ongoing grant.
  //
  // monitor_troops: city-scoped troop observation, keyed by the observed city (a civ can
  // have multiple cities under separate observation).
  readonly troopObservations?: Readonly<Record<string, { readonly turn: number; readonly targetCivId: string; readonly units: ReadonlyArray<{ readonly type: UnitType; readonly position: HexCoord; readonly health: number }> }>>;
  // gather_intel: civ-wide tech/treasury/treaty snapshot, keyed by target civ. Tech
  // progress is summarized as a count + current research rather than the full completed
  // list, to keep the stored payload a small bounded snapshot rather than an
  // ever-growing raw dump of target-civ state.
  // #992: worldRaceProgress rides the same report and the same overwrite-on-refresh
  // convention -- deliberately NOT a separate race-specific intel channel (see
  // world-race-presentation.ts's own header comment). Present only for a race
  // kind the target civ has actually entered (built the component or queued the
  // launch); absent otherwise, so gathering intel on a non-racing civ adds no key.
  readonly intelReports?: Readonly<Record<string, {
    readonly turn: number; readonly completedTechCount: number; readonly currentResearch: string | null; readonly researchProgress: number; readonly treasury: number; readonly treaties: readonly Treaty[];
    readonly worldRaceProgress?: Readonly<Partial<Record<WorldRaceKind, { readonly componentBuilt: boolean; readonly launchQueued: boolean; readonly launchProgress: number; readonly launchCost: number }>>>;
  }>>;
  // identify_resources: city-territory resource snapshot, keyed by the surveyed city.
  readonly resourceReports?: Readonly<Record<string, { readonly turn: number; readonly targetCivId: string; readonly resources: readonly string[] }>>;
  // monitor_diplomacy: civ-wide relationship/trade-partner snapshot, keyed by target civ.
  readonly diplomacyReports?: Readonly<Record<string, { readonly turn: number; readonly relationships: Record<string, number>; readonly tradePartners: readonly string[] }>>;
}

export type EspionageState = Record<string, EspionageCivState>;

export interface TrainableUnitEntry {
  type: UnitType;
  name: string;
  cost: number;
  techRequired?: string;
  /** Additional technologies required alongside the legacy single-tech gate. */
  requiredTechs?: string[];
  obsoletedByTech?: string;
  /** Retires this unit only after every listed technology is complete. */
  obsoletedWhenAllTechs?: string[];
  upgradesTo?: UnitType;
  civTypeRequired?: string;  // only available/shown for this civ
  replacesUnit?: UnitType;   // hides this standard unit for the civ above
  /** #1506 MR09: explicit hard-material recipe — see `Building.materialCosts`. */
  materialCosts?: MaterialCostRow[];
  resourceRequired?: ResourceType[];
  coastalRequired?: boolean;
  trainedFromBuilding?: string;  // city must contain this building to train the unit
}

export type CombatRole =
  | 'frontline'
  | 'ranged'
  | 'siege'
  | 'shock'
  | 'pursuit'
  | 'reconnaissance'
  | 'detection'
  | 'anti-mounted'
  | 'anti-armor'
  | 'air-superiority'
  | 'ground-air-defense'
  | 'capital-ship'
  | 'escort'
  | 'formation-support'
  | 'capture'
  | 'civilian';

export type UpgradeFamily =
  | 'line-infantry'
  | 'mounted'
  | 'ranged-infantry'
  | 'siege'
  | 'surface-warship'
  | 'submarine'
  | 'fighter'
  | 'bomber'
  | 'naval-strike'
  | 'air-support'
  | 'transport'
  | 'trade'
  | 'espionage'
  | 'detection'
  | 'civilian';

export type LocalInfrastructureFamily =
  | 'mounted-light-support'
  | 'mounted-heavy'
  | 'classical-siege'
  | 'armored';

export interface UnitRoleDefinition {
  primaryRole: CombatRole;
  secondaryRoles?: readonly CombatRole[];
  counters: readonly CombatRole[];
  vulnerableTo: readonly CombatRole[];
  roleSummary: string;
  upgradeFamily: UpgradeFamily;
  /** Typed local-infrastructure families consumed by production and city-healing effects. */
  localInfrastructureFamilies?: readonly LocalInfrastructureFamily[];
  aiRoles: readonly AIStrategicRole[];
  /** Public, player-facing facts that are true regardless of the viewer's private state. */
  publicFacts?: readonly string[];
  terminalReason?: string;
  domainTransitionReason?: string;
}

// --- Civilizations ---

export interface Civilization {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly isHuman: boolean;
  /**
   * The reserved starts this human may choose between on turn 1 (design 2026-11-25, Phase C). Absent when the
   * homeland picker is off, for AI civilizations and on every save that predates it; every reader tolerates absence.
   * Live only while `getActiveHomelandChoice` says so (turn 1, no city, units on the selected option).
   */
  readonly homelandChoice?: HomelandChoice;
  readonly civType: string;              // references CivDefinition.id, 'generic' for legacy
  readonly cities: readonly string[];          // city IDs
  readonly units: readonly string[];           // unit IDs
  readonly techState: TechState;
  readonly gold: number;
  readonly visibility: VisibilityMap;
  readonly knownCivilizations?: readonly string[];
  readonly score: number;
  readonly diplomacy: DiplomacyState;
  readonly advisorDisabledUntil?: Readonly<Partial<Record<AdvisorType, number>>>; // turn number until re-enabled
  readonly researchPenaltyTurns?: number;
  readonly researchPenaltyMultiplier?: number;
  readonly satelliteSurveillanceTargets?: Readonly<Record<string, number>>;
  readonly breakaway?: BreakawayMetadata;
  /** #497: set on a civilization that began as a graduated city-state; the permanent record of where it came from. */
  readonly graduatedFrom?: {
    readonly minorCivId: string;
    readonly definitionId: string;
    readonly turn: number;
    /**
     * Majors that had discovered the city-state when it graduated: the only viewers who may be told where this
     * civilization came from. Absent on a record written before this field existed (treated as nobody).
     */
    readonly knownBy?: readonly string[];
  };
  readonly nearDefeat?: boolean;   // true when cities.length <= 1; used by audio system
  /** Terminal elimination transition; use getCivilizationLiveness for actor eligibility. */
  readonly isEliminated?: boolean;
  readonly lastCombatTurnByLandmass?: Readonly<Record<string, number>>; // landmassId → turn of last combat
  // Per-player challenge (humans only): governs internal-pressure knobs (crisis
  // frequency/severity, unrest contagion) ONLY — AI behavior stays on the
  // game-wide `opponentChallenge`. Falls back to game-wide when unset.
  readonly challenge?: OpponentChallenge;
  readonly pendingChallenge?: OpponentChallenge; // applied at the start of this civ's next turn
  readonly recentCrisisHistory?: readonly string[]; // last 4 crisis flavor ids, for anti-repeat weighting
  readonly lastCrisisOnsetTurn?: number;
  // #990: mirrors lastCrisisOnsetTurn's cooldown-tracking role for the separate
  // event-chain scheduler — deliberately not reused, since a chain and a crisis
  // are scheduled independently and must not share one cooldown clock.
  readonly lastEventChainOnsetTurn?: number;
  readonly feastUntilTurn?: number; // beast-slayer's feast (hunt crisis): +2 happiness while active
  /** #544 MR3: civ-wide Great General earn progress. Absent = no progress yet. */
  readonly generalProgress?: GeneralProgressState;
  /** #544 MR3: every General this civ has ever spawned, alive or dead. A
   * generalDefinitionId in here is never redrawn as a candidate again
   * (contract §13: "a used General never appears again"). */
  readonly generalHistory?: readonly GeneralHistoryEntry[];
  /** #545: shared empire-wide warhead count. Absent (legacy saves, or a
   * civ that has never produced one) means zero — see
   * strategic-arsenal-system.ts's getStrategicArsenal. Never exceeds
   * getStrategicArsenalCapacity in normal play; MR1's capacity resolver
   * intentionally does not clamp this field itself (see spec §1's
   * "capacity is a production-eligibility gate, not a live clamp"). */
  readonly strategicArsenal?: number;
  /** #927 rung 6: Federal Autonomy stance. Undefined/false = centralized
   * (the safe default for legacy saves). Never named `autonomy` alone — that
   * word is already `AutonomyPostureId` in the unrelated Cyber/network-warfare
   * system (src/core/autonomy-state.ts). */
  readonly federalismEnabled?: boolean;
  /** Turn of the most recent federalismEnabled toggle (either direction);
   * enforces FEDERALISM_LOCK_TURNS in faction-system.ts. */
  readonly federalismChangedTurn?: number;
  /** #987: governance policies this civ has chosen to enable. Absent, or a key
   * present with `false`, both mean disabled — the safe "no policies" default
   * for legacy saves. See governance-policy-system.ts's setGovernancePolicy. */
  readonly governancePolicies?: Readonly<Partial<Record<GovernancePolicyId, boolean>>>;
  /** Turn of each policy's most recent toggle (either direction); enforces
   * GOVERNANCE_POLICY_LOCK_TURNS per-policy in governance-policy-system.ts. */
  readonly governancePolicyChangedTurn?: Readonly<Partial<Record<GovernancePolicyId, number>>>;
  /** #928: cities (by id) this civ has assigned a governor to. Absent, or a
   * key present with `false`, both mean ungoverned — the safe default for
   * legacy saves. Keyed by the OWNING civ's own city ids only; a stale entry
   * for a city this civ no longer owns (captured/razed) is inert by
   * construction — every reader filters to `state.cities[id]?.owner ===
   * civId` — so no capture-path teardown is needed. See governor-system.ts. */
  readonly governorAssignments?: Readonly<Record<string, true>>;
  /** Turn of each city's most recent governor assign/remove (either
   * direction); enforces GOVERNOR_REASSIGNMENT_LOCK_TURNS per-city in
   * governor-system.ts. */
  readonly governorAssignmentChangedTurn?: Readonly<Record<string, number>>;
}

export interface BreakawayMetadata {
  readonly originOwnerId: string;
  readonly originCityId: string;
  readonly startedTurn: number;
  readonly establishesOnTurn: number;
  readonly status: 'secession' | 'established';
  /**
   * 0-100. While seceding, the city's will to rejoin its origin owner: it grows with peace and with the owner's
   * cities nearby, and falls during war. At 100 the city votes to come home. Absent means 0 (older saves).
   */
  readonly reunification?: number;
}

// --- Barbarians ---

export interface BarbarianCamp {
  readonly id: string;
  readonly position: HexCoord;
  readonly strength: number;          // grows over time
  readonly spawnCooldown: number;     // turns until next raider spawns
  readonly resurgent?: boolean;       // true for threat-pressure spawned camps
  readonly banditLordName?: string;   // named leader for high-threat resurgent camps
}

export interface BarbarianCampPressure {
  readonly armorLastObservedTurn?: number;
  readonly airLastObservedTurn?: number;
}

export interface PirateFleet {
  readonly id: string;
  readonly unitId: string;            // Unit in state.units with owner === 'pirate'
  readonly targetCivId: string;       // player civ the fleet is pressuring
  readonly targetCityId: string;      // nearest coastal city at spawn time
  readonly landmassId: string;
  readonly era: number;               // era at spawn time, governs siege damage
  readonly plunderCooldown: number;   // turns remaining before next plunder attempt
}

// --- Legendary Beasts ---

export type BeastsMode = 'off' | 'calm' | 'wild';

export type BeastLairStatus = 'dormant' | 'awake' | 'slain' | 'claimed';

export interface PendingHoardChoice {
  readonly lairId: string;
  readonly civId: string;     // slayer civ; only this civ may resolve it
}

export interface BeastLair {
  readonly id: string;                 // `lair-${beastId}`
  readonly beastId: BeastId;
  readonly position: HexCoord;
  readonly status: BeastLairStatus;
  readonly strength: number;           // bonus experience fed to beast units while the lair is ignored
  readonly awakenedTurn?: number;
  readonly slainBy?: string;           // civ id that landed the killing blow
  readonly slainTurn?: number;
  readonly claimedBy?: string;         // civ that chose the Trophy option (MR4)
  readonly unitIds: readonly string[];          // live beast unit ids leashed to this lair
}

export interface BeastsState {
  readonly mode: BeastsMode;
  readonly lairs: Readonly<Record<string, BeastLair>>;
  readonly sightingsByCiv: Readonly<Record<string, readonly BeastId[]>>;   // per-civ bestiary sightings (MR2 populates)
  readonly pendingHoardChoices?: readonly PendingHoardChoice[];   // queued for human players (MR4)
  readonly migrationPending?: boolean;                  // true on legacy saves; processTurn places lairs on first tick
}

// --- Minor Civilizations ---

export const MINOR_CIV_ARCHETYPES = ['militaristic', 'mercantile', 'cultural'] as const;
export type MinorCivArchetype = typeof MINOR_CIV_ARCHETYPES[number];

export type AllyBonus =
  | { type: 'free_unit'; unitType: UnitType; everyNTurns: number }
  | { type: 'gold_per_turn'; amount: number }
  | { type: 'science_per_turn'; amount: number }
  | { type: 'production_per_turn'; amount: number };

export interface MinorCivDefinition {
  id: string;
  name: string;
  archetype: MinorCivArchetype;
  description: string;
  allyBonus: AllyBonus;
  color: string;
}

export const QUEST_TYPES = ['destroy_camp', 'gift_gold', 'defeat_units', 'trade_route', 'sponsor_festival'] as const;
export type QuestType = typeof QUEST_TYPES[number];

export type QuestTarget =
  | { readonly type: 'destroy_camp'; readonly campId: string; readonly position: HexCoord }
  | { readonly type: 'gift_gold'; readonly amount: number }
  | { readonly type: 'defeat_units'; readonly count: number; readonly nearPosition: HexCoord; readonly radius: number; readonly cityId?: string }
  | { readonly type: 'trade_route'; readonly minorCivId: string }
  | { readonly type: 'sponsor_festival'; readonly amount: number; readonly requiresLuxury: true };

export interface QuestReward {
  readonly relationshipBonus: number;
  readonly gold?: number;
  readonly science?: number;
  readonly freeUnit?: UnitType;
}

interface QuestBase {
  readonly id: string;
  readonly type: QuestType;
  readonly description: string;
  readonly target: QuestTarget;
  readonly cityId?: string;
  readonly reward: QuestReward;
  readonly progress: number;
  readonly status: 'active' | 'completed' | 'expired';
  readonly turnIssued: number;
  readonly expiresOnTurn: number | null;
}

export type Quest = QuestBase & (
  | { readonly chainId?: never; readonly stepIndex?: never }
  | { readonly chainId: string; readonly stepIndex: 0 | 1 | 2 }
);

export type MinorCivChainStatus =
  | {
      readonly chainId: string;
      readonly status: 'pending';
      readonly statusTurn: number;
      readonly pendingStepIndex: 0 | 1 | 2;
      readonly pendingExpiresOnTurn: number;
    }
  | { readonly chainId: string; readonly status: 'allied'; readonly statusTurn: number; readonly earnedTurn: number }
  | { readonly chainId: string; readonly status: 'broken'; readonly statusTurn: number; readonly earnedTurn: number };

export type MinorCivRelationshipStatus = 'at-war' | 'hostile' | 'neutral' | 'friendly' | 'allied';

export type MinorCivRegionalGrievanceStatus = 'wary' | 'mobilizing' | 'coalition-talks' | 'cooling';

export type MinorCivRegionalGrievanceCause =
  | {
      readonly type: 'minor-civ-conquest';
      readonly turn: number;
      readonly minorCivId: string;
      readonly distance: number;
      readonly pressure: number;
    }
  | {
      readonly type: 'reparations';
      readonly turn: number;
      readonly actorCivId: string;
      readonly pressure: number;
    };

export interface MinorCivRegionalGrievance {
  readonly targetCivId: string;
  readonly pressure: number;
  readonly status: MinorCivRegionalGrievanceStatus;
  readonly lastUpdatedTurn: number;
  readonly lastConquestTurn?: number;
  readonly decayBlockedUntilTurn?: number;
  readonly causes: readonly MinorCivRegionalGrievanceCause[];
}

export type MinorCivCoalitionStatus = 'forming' | 'active' | 'cooling';

export interface MinorCivCoalitionRecord {
  readonly id: string;
  readonly targetCivId: string;
  readonly memberIds: readonly string[];
  readonly status: MinorCivCoalitionStatus;
  readonly createdTurn: number;
  readonly updatedTurn: number;
  readonly cooldownUntilTurn: number;
}

export interface MinorCivRegionalCooldown {
  readonly targetCivId: string;
  readonly memberIds: readonly string[];
  readonly cooldownUntil: number;
}

export type MinorCivPosture = 'settled' | 'fortifying' | 'mobilizing' | 'recovering';

export type MinorCivPolicy = 'balanced' | 'defense' | 'economy' | 'knowledge' | 'recovery';

export interface MinorCivEconomyState {
  readonly policy: MinorCivPolicy;
  readonly posture: MinorCivPosture;
  readonly lastProcessedTurn: number;
  readonly lastPostureChangeTurn?: number;
  readonly localRecoveryUntilTurn?: number;
  /** Turn on/after which the next emergency levy may fire (#951). Hard gate, independent of posture. */
  readonly levyCooldownUntilTurn?: number;
  /** Last turn a hostile unit stood within the city's alarm radius; holds `mobilizing` briefly (#1692). */
  readonly lastImmediateThreatTurn?: number;
  readonly lastQueueDecisionTurn?: number;
  readonly pendingUnitSpawn?: {
    readonly unitType: UnitType;
    readonly completedTurn: number;
    readonly attempts: number;
  };
  readonly recentProductionSummary?: {
    readonly itemId: string;
    readonly itemClass: 'building' | 'unit' | 'idle';
    readonly completedTurn: number;
  };
}

export type MinorCivLeagueCharter = 'commerce' | 'learning' | 'security' | 'cooperation';

export type MinorCivLeagueReadiness =
  | { readonly kind: 'quiet' }
  | { readonly kind: 'concern'; readonly sinceTurn: number }
  | { readonly kind: 'cooling'; readonly sinceTurn: number };

export interface MinorCivLeague {
  readonly id: string;
  readonly nameKey: string;
  readonly charter: MinorCivLeagueCharter;
  /** Sorted and authoritative: minor civs do not carry a mirrored league ID. */
  readonly memberIds: readonly string[];
  readonly formedTurn: number;
  readonly readiness: MinorCivLeagueReadiness;
}

export interface MinorCivLeagueState {
  readonly leagues: Readonly<Record<string, MinorCivLeague>>;
  readonly nextId: number;
  readonly nextCheckTurn: number;
  readonly lastProcessedTurn: number;
  readonly eligibleAfterTurnByMinorCiv: Readonly<Record<string, number>>;
}

export type QuestAction =
  | { type: 'gift_gold'; actorCivId: string; minorCivId: string; amount: number; turn: number }
  | { type: 'sponsor_festival'; actorCivId: string; minorCivId: string; turn: number }
  | { type: 'trade_route_created'; actorCivId: string; fromCityId: string; toCityId: string; routeId: string; turn: number }
  | { type: 'unit_defeated'; actorCivId: string; defeatedOwnerId: string; unitId: string; position: HexCoord; turn: number }
  | { type: 'camp_destroyed'; actorCivId: string; campId: string; position: HexCoord; turn: number };

export interface MinorCivState {
  readonly id: string;
  readonly definitionId: string;
  readonly cityId: string;
  readonly units: readonly string[];
  readonly diplomacy: DiplomacyState;
  readonly activeQuests: Readonly<Record<string, Quest>>;
  readonly chainStatusByCiv: Readonly<Record<string, MinorCivChainStatus>>;
  readonly questCooldownUntilByCiv: Readonly<Record<string, number>>;
  readonly lastNotifiedStatusByCiv: Readonly<Record<string, MinorCivRelationshipStatus>>;
  readonly regionalGrievanceByCiv?: Readonly<Record<string, MinorCivRegionalGrievance>>;
  readonly economy?: MinorCivEconomyState;
  readonly isDestroyed: boolean;
  readonly garrisonCooldown: number;
  readonly lastEraUpgrade: number;
  /**
   * #497: the turn this city-state came into being (placement or camp evolution). The recorded
   * survival-age fact graduation eligibility reads. Optional only because a save written before
   * schema 38 has none until `migrateMinorCivFoundedTurn` stamps the load turn.
   */
  readonly foundedTurn?: number;
  /**
   * #497: set when this city-state graduated into the major civilization `civId`. A graduated record is
   * also `isDestroyed` and is kept as history: it holds no units, quests or alliances, its city belongs to
   * the new civilization, and camp evolution never reuses its definition. Absent on every ordinary record.
   */
  readonly graduation?: { readonly turn: number; readonly civId: string };
}

// --- Combat ---

export interface CombatResult {
  attackerId: string;
  defenderId: string;
  attackerDamage: number;
  defenderDamage: number;
  attackerSurvived: boolean;
  defenderSurvived: boolean;
  attackerStrength: number;
  defenderStrength: number;
  attackerPosition: HexCoord;
  defenderPosition: HexCoord;
  modifierFacts?: {
    attacker: CombatModifierFact[];
    defender: CombatModifierFact[];
  };
  exchange?: CombatExchangeSummary;
  splashHits?: CombatSplashHit[];
}

export interface CombatSplashHit {
  unitId: string;
  damage: number;
}

// --- Map Scripts ---

export type MapScript =
  | 'procedural'
  | 'earth'
  | 'old-world'
  | 'new-world'
  | 'balanced'
  | 'single-continent';

export type StartPlacementMode = 'balanced' | 'historical';
export type GameOverReason =
  | 'domination'
  | 'all-humans-eliminated'
  | 'science'
  | 'economic'
  | 'cultural'
  | 'diplomatic';

// --- Game Modes ---

export type GameMode = 'solo' | 'hotseat';

export interface HotSeatPlayer {
  readonly name: string;
  readonly slotId: string;     // e.g. 'player-1', 'player-2', 'ai-1'
  readonly civType: string;    // e.g. 'egypt', 'rome' — maps to CivDefinition.id
  readonly isHuman: boolean;
  readonly challenge?: OpponentChallenge; // human players only; per-player crisis/unrest difficulty
}

export interface HotSeatConfig {
  readonly playerCount: number;
  readonly mapSize: 'small' | 'medium' | 'large';
  /** Keep map generation fields in sync with SoloSetupConfig. */
  readonly mapScript?: MapScript;
  readonly startPlacementMode?: StartPlacementMode;
  readonly players: readonly HotSeatPlayer[];
  readonly customCivilizations?: readonly CustomCivDefinition[];
  // #545 MR7: mirrors SoloSetupConfig.settingsOverrides -- lets hot-seat
  // setup (e.g. the superweapons card) pass an explicit settings override
  // through to createHotSeatGame's createDefaultSettings call.
  readonly settingsOverrides?: Partial<GameSettings>;
}

export interface SoloSetupConfig {
  civType: string;
  mapSize: 'small' | 'medium' | 'large';
  opponentCount: number;
  gameTitle: string;
  opponentChallenge?: OpponentChallenge;
  settingsOverrides?: Partial<GameSettings>;
  seed?: string;
  customCivilizations?: readonly CustomCivDefinition[];
  mapScript?: MapScript;
  startPlacementMode?: StartPlacementMode;
}

export interface GameEvent {
  readonly type: string;
  readonly message: string;
  readonly turn: number;
  readonly target?: { readonly kind: 'map'; readonly coord: HexCoord; readonly label: string };
}

// --- Trade & Resources ---

export interface TradeRoute {
  readonly id: string;              // 'route-N' using state.idCounters.nextRouteId
  readonly fromCityId: string;
  readonly toCityId: string;
  readonly goldPerTrip: number;     // replaces goldPerTurn; S5 amortises to effective per-turn
  readonly turnsPerTrip: number;    // ceil(hexDistance(from, to) / 3); stored for display + income math
  readonly foreignCivId?: string;
  /** #1501 MR04: payable service rounds left in the current round trip. Absent on older saves. */
  readonly serviceRoundsRemaining?: number;
  /** #1501 MR04: the turn this route's trader last made validated progress or completed endpoint service. */
  readonly lastProgressTurn?: number;
  /** #1501 MR04: the turn this route was last settled in — the stable settlement identity. */
  readonly lastSettledTurn?: number;
  /** #1502 MR05: the owner paused this route — the trader holds and earns nothing until resumed. */
  readonly paused?: boolean;
  /** #1502 MR05: the owner cancelled it — the trader returns home and the slot frees on arrival. */
  readonly cancelPending?: boolean;
  /** #1502 MR05b: the destination is gone or no longer a legitimate endpoint; the trader is returning. */
  readonly endpointLost?: boolean;
  /** #1502 MR05b: the home a stranded trader returns to when its origin city is lost (chosen once). */
  readonly returnHomeCityId?: string;
  /** #1502 MR05b: the round the current leg began — bounds the leg's detour allowance. */
  readonly legStartedTurn?: number;
  /** #1502 MR05b: extra rounds this leg has spent re-routing around an obstruction. */
  readonly detourRoundsUsed?: number;
  /**
   * #1503 MR06: the interruption the owner has already been told about, so a stationary obstruction
   * or blockade emits exactly one notice per uninterrupted stretch. Cleared as soon as service is
   * no longer interrupted, so the next interruption announces again.
   */
  readonly notifiedInterruption?: TradeRouteInterruptionReason;
  /**
   * #1504 MR07: what this route is for. Absent means `commerce` — exactly the pre-MR07 behavior — so an
   * old save needs no migration and every mode reader tolerates absence. The mode is chosen at
   * assignment and frozen for the round trip, like the rest of the route's terms.
   */
  readonly mode?: TradeRouteModeId;
  /** #1509 MR12: standing buyer targets loaded at the supplier and delivered at home. */
  readonly procurement?: ResourceProcurementTerms;
  /** #1509 MR12: paid cargo currently owned by the route owner and still in transit. */
  readonly manifest?: ResourceManifest;
}

/**
 * @deprecated #1516 MR19 — legacy save shape only. The instant access market is retired; the ordered
 * `retired-market-access` migration consumes these entries once, then the field is never written.
 */
export interface PurchasedResourceEntry {
  readonly civId: string;          // hot-seat: which civ made the purchase
  readonly resource: ResourceType;
  readonly expiresOnTurn: number;  // = state.turn + 10 at time of purchase
}

export interface MarketplaceState {
  /**
   * @deprecated #1516 MR19 — legacy save shape only. Global world prices are retired; posted seller
   * offers are the only price source and nothing in the current runtime reads this field.
   */
  readonly prices?: Readonly<Record<string, number>>;
  /** @deprecated #1516 MR19 — legacy save shape only; see {@link prices}. */
  readonly priceHistory?: Readonly<Record<string, readonly number[]>>;
  /** @deprecated #1516 MR19 — legacy save shape only; the fashion cycle is retired. */
  readonly fashionable?: ResourceType | null;
  /** @deprecated #1516 MR19 — legacy save shape only; the fashion cycle is retired. */
  readonly fashionTurnsLeft?: number;
  readonly tradeRoutes: readonly TradeRoute[];
  /** @deprecated #1516 MR19 — legacy save shape only; consumed by `retired-market-access`. */
  readonly purchasedResources?: readonly PurchasedResourceEntry[];
}

// --- Save Slots ---

export interface SaveSlotMeta {
  id: string;
  name: string;
  civType: string;
  turn: number;
  lastPlayed: string;
  kind?: 'manual' | 'autosave';
  gameMode?: GameMode;
  playerCount?: number;
  playerNames?: string[];
  gameId?: string;
  gameTitle?: string;
}

// --- Tutorial ---

export type TutorialStep =
  | 'welcome'
  | 'found_city'
  | 'explore'
  | 'build_improvement'
  | 'research_tech'
  | 'build_unit'
  | 'combat'
  | 'complete'
  | 'supply_intro'
  | 'general_command_intro';

export interface TutorialState {
  readonly active: boolean;
  readonly currentStep: TutorialStep;
  readonly completedSteps: readonly TutorialStep[];
}

// --- Game State (the whole thing) ---

export interface GameState extends AiGameState, CouncilGameState, NotificationLogState {
  turn: number;
  era: number;
  /** Incremented only by ordered, deterministic save migrations. */
  saveSchemaVersion?: number;
  /** Earned Domination observations; absent only until old saves migrate. */
  dominationIntel?: DominationIntelState;
  /**
   * Pure function of the seed string (see createGameId in game-state.ts) --
   * the base for every deterministic combat/AI/pirate/crisis RNG seed in the
   * codebase. NOT unique per playthrough instance -- two games created with
   * the same seed share the same gameId by design, since reproducibility
   * from a seed is the point. Never use this for save-slot/autosave/epic
   * identity or cross-playthrough cache-key purposes; use playthroughId.
   */
  gameId?: string;
  /**
   * Unique per playthrough instance, even across two games sharing the same
   * seed (and therefore the same gameId above). Salted with the real
   * creation timestamp (see createPlaythroughId in game-state.ts) --
   * deliberately NOT reproducible, since its only job is disambiguating
   * separate playthroughs for save-slot grouping/autosave keys/pruning and
   * cross-playthrough notification-suppression caches. Absent on saves
   * created before this field existed; callers must fall back to gameId.
   */
  playthroughId?: string;
  gameTitle?: string;
  civilizations: Record<string, Civilization>;
  map: GameMap;
  units: Record<string, Unit>;
  cities: Record<string, City>;
  barbarianCamps: Record<string, BarbarianCamp>;
  /** Coarse camp-owned observations; never stores live unit or viewer data. */
  barbarianCampPressure?: Record<string, BarbarianCampPressure>;
  minorCivs: Record<string, MinorCivState>;
  /** Optional so legacy save fixtures remain loadable until normalization. */
  minorCivLeagues?: MinorCivLeagueState;
  minorCivCoalitions?: Record<string, MinorCivCoalitionRecord>;
  minorCivRegionalCooldowns?: Record<string, MinorCivRegionalCooldown>;
  tutorial: TutorialState;
  currentPlayer: string;     // civ ID whose turn it is
  gameOver: boolean;
  winner: string | null;
  /** #1125: equal co-winners when a Legacy Pact wins together; absent for solo victories. */
  winners?: string[];
  gameOverReason?: GameOverReason;
  /** #1125: per-civ Legacy Victory milestone history; absent before any civ reaches Stage 1. */
  legacyVictory?: LegacyVictoryState;
  settings: GameSettings;
  marketplace?: MarketplaceState;
  /** #1499 MR02: directional resource-export grants and legacy route allowances. Absent on old saves. */
  commercePermissions?: CommercePermissionsState;
  /** #1508 MR11: once-per-round posted-price offers, retained cursor and procurement policy. */
  commerceMarket?: CommerceMarketState;
  /** #1125: settled passage voyages keyed by manifest issuance. Absent before the first receipt. */
  freightVoyageReceipts?: Readonly<Record<string, FreightVoyageReceipt>>;
  freightProject?: FreightProject;
  /** #1511 MR14: delivered luxury-service coverage, separate from native resource access. */
  luxuryServiceByCiv?: Record<string, LuxuryServiceState>;
  /** #1512 MR15: national fuel-conservation posture; absent means balanced. */
  fuelConservationByCiv?: Record<string, 'balanced' | 'conserve'>;
  /** #1512 MR15: one-time startup allowance marker; loading never grants twice. */
  fuelStartupGrantedByCiv?: Record<string, boolean>;
  /** #1506 MR09: per-civ native/imported reserve ledgers. Absent before the migration; readers treat it as empty. */
  materialReservesByCiv?: Record<string, ReserveLedger>;
  economyStatusByCiv?: Record<string, EconomyStatus>;
  hotSeat?: HotSeatConfig;
  pendingEvents?: Record<string, GameEvent[]>;
  tribalVillages: Record<string, TribalVillage>;
  beasts?: BeastsState;       // optional: legacy saves have no beasts
  pirateFleets?: Record<string, PirateFleet>;
  pirateFleetCooldownByCivLandmass?: Record<string, number>; // key: '${civId}:${landmassId}'
  resurgentCampCooldownByCivLandmass?: Record<string, number>; // key: '${civId}:${landmassId}'
  discoveredWonders: Record<string, string>;       // wonderId -> first discoverer civId
  wonderDiscoverers: Record<string, string[]>;     // wonderId -> all discoverer civIds
  legendaryWonderProjects?: Record<string, LegendaryWonderProject>;
  legendaryWonderAvailability?: Record<string, LegendaryWonderAvailabilityRecord>;
  completedLegendaryWonders?: Record<string, CompletedLegendaryWonder>;
  legendaryWonderTacticalEffects?: LegendaryWonderTacticalEffectState;
  builtNationalProjects?: Record<string, BuiltNationalProjectRecord>; // key: `${civId}:${buildingId}`
  /** Player-authored, empire-scoped choices made by national projects. */
  nationalProjectChoices?: Record<string, ResourceType>;
  legendaryWonderHistory?: LegendaryWonderHistory;
  legendaryWonderIntel?: Record<string, LegendaryWonderIntelEntry[]>;
  espionage?: EspionageState;
  pirates?: PirateState;       // normalized on load; absent on legacy saves
  embargoes: Embargo[];
  defensiveLeagues: DefensiveLeague[];
  pendingDiplomacyRequests?: PendingDiplomaticRequest[];
  /**
   * #1766: accepted/answered border confrontations. A pending demand lives in `pendingDiplomacyRequests`; this
   * records the promise and its resolution. Additive and optional: an absent value means no confrontation has ever
   * been answered, and every reader uses `?? []`.
   */
  borderConfrontations?: BorderConfrontation[];
  /** #991: a persistent, named historical record per major-vs-major war,
   * keyed by `WarRecord.id`. Absent means no war has ever produced a record
   * yet (old saves, or a fresh game) -- additive, no migration needed; see
   * `war-history-system.ts`'s own header for why. Never deleted, including
   * for a war a now-eliminated civ fought (`historical` in
   * `ELIMINATED_CIV_AREAS`). */
  wars?: Record<string, WarRecord>;
  territoryFrontiers?: Record<string, TerritoryFrontierState>;
  mapScript?: MapScript;  // undefined on old saves → treat as 'procedural'
  startPlacementMode?: StartPlacementMode;
  activeCrises?: Record<string, ActiveCrisis>;
  /** #990: generalized multi-turn historical event chains — crises' sibling
   * consumer of the shared staged-lifecycle engine (`staged-lifecycle-engine.ts`),
   * not a parallel state machine. Absent-means-none; normalized on elimination
   * only (no dedicated load-time normalizer needed — there is no prior shape to
   * repair, this field never existed before this schema). */
  activeEventChains?: Record<string, ActiveEventChain>;
  worldRaces?: Partial<Record<WorldRaceKind, ActiveWorldRace>>;
  /** #1693 Grand Contests: the contest calendar, the open contest and every award. Absent means none yet. */
  grandContests?: GrandContestState;
  /** Non-diplomatic world-pressure actors; normalized on load. */
  crisisForces?: Record<string, CrisisForce>;
  /** Target-scoped Beast Stampede recurrence and lifecycle state; normalized on load. */
  stampedes?: Record<string, StampedeState>;
  /** Target-scoped Rogue Elephant Host state; normalized on load. */
  rogueElephantHosts?: Record<string, RogueElephantHostState>;
  reconReveals?: ReconReveal[];
  patrolReveals?: PatrolReveal[];
  // #591 MR4: religion core. Optional -- absent on legacy saves and the many minimal
  // literal-GameState test fixtures across this codebase (same convention as
  // activeCrises/pirates/espionage). Defaulted to {} in createNewGame for new games and
  // in migrateSaveToCurrent for old saves; every other reader must use `?? {}`.
  religions?: Record<string, Religion>;
  cityFaith?: Record<string, CityFaith>;
  /** #544 MR3: queued General candidate choices, one per civ that has
   * crossed a threshold and not yet chosen. Mirrors BeastsState's
   * pendingHoardChoices shape/convention. */
  pendingGeneralCandidateChoices?: PendingGeneralCandidateChoice[];
  /** #888: registry of fallback-generated officer identities that have been
   * materialised this game (offered as a candidate and/or selected). Keyed by
   * the generated id. The persisted record is authoritative — `resolveGeneralDefinition`
   * reads it and the name pools are never re-consulted, so a later pool edit
   * cannot rename an existing officer. Absent on legacy saves and minimal test
   * fixtures; defaulted to `{}` by migration 23 + `normalizeGeneratedGenerals`,
   * and every reader uses `?? {}` / `resolveGeneralDefinition`'s optional chain. */
  generatedGenerals?: Record<string, GeneratedGeneralIdentity>;
}

// --- Religion (#591 MR4) ---

export type ReligionBoon = 'serenity' | 'tithes' | 'fervor';

export interface Religion {
  readonly id: string;            // 'religion-<ownerCivId>'
  readonly name: string;          // invented, renameable
  readonly ownerCivId: string;
  readonly boon?: ReligionBoon;    // absent = choice pending; re-prompt owner each turn; NO boon effects until chosen
  readonly foundedTurn: number;
}

export interface CityFaith {
  readonly religionId: string;
  readonly isHolyCity?: true;      // founding city — permanently immune to conversion, under ANY owner
  // Per-religion progress ledger (MR5, #592): keyed by candidate religionId, NOT a single
  // slot. This lets ambient passive pressure toward religion A accumulate independently of
  // missionary-driven preach progress toward religion B in the same city — previously a
  // single {toReligionId, points} slot meant a preach investment could be silently wiped
  // out the moment ambient pressure pointed elsewhere. Conversion fires for whichever
  // religionId's bucket first reaches CONVERSION_THRESHOLD.
  readonly conversionProgress?: Readonly<Record<string, number>>;
  // MR5 anti-flip-flop guard: once set, no religionId OTHER than conversionCooldownExemptCivId's
  // faith may convert this city until state.turn >= conversionCooldownUntilTurn. The exempt
  // civ (the city's owner at the moment of the LAST conversion) can always re-convert its own
  // city immediately — this preserves "preach a flipped city back" as an owner privilege while
  // still stopping rival faiths from ping-ponging a border city turn after turn.
  readonly conversionCooldownUntilTurn?: number;
  readonly conversionCooldownExemptCivId?: string;
  // #593 MR6: loyalty flip track. Only ever set for a minor-civ or non-human-AI-owned
  // city bordering a foreign faith's territory (see isLoyaltyTrackEligible in
  // religion-loyalty-system.ts) -- human-owned cities are never tracked here.
  // sinceOwnerId is the city's owner at the moment this record was (re)started --
  // inline review fix: the spec requires "ownership transfers" to clear the record,
  // not just a religionId/target change, so an unrelated conquest (e.g. a third AI
  // civ capturing the city by combat while it still borders the same faith owner)
  // must not let the new owner inherit the old owner's accumulated points.
  readonly loyaltyProgress?: { readonly toCivId: string; readonly points: number; readonly sinceOwnerId: string };
}

export interface ReconReveal {
  readonly ownerCivId: string;
  readonly center: HexCoord;
  readonly range: number;
  readonly expiresAtTurn: number;
}

// #582: submarine-detection half of the Patrol mission. Written alongside a
// ReconReveal by the same resolvePatrolMission call, but consumed separately
// by concealment.ts's hasActiveDetectorInRange -- ordinary terrain/unit
// reconnaissance and submarine detection are different consumers even though
// they share one player action.
export interface PatrolReveal {
  readonly ownerCivId: string;
  readonly center: HexCoord;
  readonly range: number;
  readonly expiresAtTurn: number;
}

export interface GameSettings {
  readonly mapSize: 'small' | 'medium' | 'large';
  readonly soundEnabled: boolean;
  readonly musicEnabled: boolean;
  readonly musicVolume: number;       // 0-1
  readonly sfxVolume: number;         // 0-1
  readonly stingerVolume?: number;    // 0-1; default 1.0
  readonly stingerEnabled?: boolean;  // default true
  readonly tutorialEnabled: boolean;
  readonly beastsMode?: BeastsMode;    // default 'wild' for new games; undefined on legacy saves
  readonly aiContestsBeasts?: boolean; // default false: AI ignores beasts, players keep the glory
  // World-pressure symmetry flags (#526). Optional: legacy saves resolve via
  // resolveWorldPressureFlags defaults — never read these fields directly.
  readonly aiPressure?: 'off' | 'pirates' | 'full';
  readonly aiPressureVisibility?: boolean;
  readonly aiCrisisInteractions?: 'off' | 'benign' | 'full';
  // #545 MR7: superweapons (nukes) toggle. Optional: legacy saves resolve to
  // 'off' via resolveSuperweaponsFlag -- deliberately NOT the same
  // "undefined inherits the live default" convention beastsMode/aiPressure
  // use, since retroactively arming an existing save with no opt-in would
  // defeat the toggle's purpose. New games set this explicitly at creation
  // time (createDefaultSettings for solo, hot-seat setup's own card) --
  // never read this field directly, always go through
  // resolveSuperweaponsFlag/isSuperweaponsEnabled.
  readonly superweapons?: 'off' | 'on';
  /**
   * #497: whether a mature city-state can graduate into a major civilization. Optional: absent on every
   * existing save and resolves to 'off' -- never read this field directly, use isCityStateGraduationEnabled.
   */
  readonly cityStateGraduation?: 'off' | 'on';
  /**
   * Whether humans choose a homeland on turn 1 (design 2026-11-25, Phase C). Optional; an absent value reads as off
   * until the choice panel ships, so every existing save and new game plays as before.
   */
  readonly homelandPicker?: 'off' | 'on';
  /**
   * #1693 Grand Contests. Optional; an absent value reads as on (saves from before the feature join in), and only
   * 'off' disables them -- never read this field directly, use isGrandContestsEnabled.
   */
  readonly grandContests?: 'off' | 'on';
  /**
   * Start style (design 2026-11-25, B3): how close to the best layout starts must be, how strongly civilizations lean
   * toward land that suits them, and whether weak starts are topped up. Chosen at creation only. Optional: absent on
   * every existing save and on a game created without it, which places starts exactly as before this setting
   * existed; the setup screens send it (solo Varied, hot seat Fair). Read it through `resolveStartStyleRules`.
   */
  readonly startStyle?: StartStyle;
  readonly advisorsEnabled: Readonly<Record<AdvisorType, boolean>>;
  readonly councilTalkLevel: CouncilTalkLevel;
  readonly customCivilizations?: readonly CustomCivDefinition[];
  /**
   * End-turn supply-warning delivery filter (#544 MR2, contract §12).
   * Presentation-only: never gates `deriveSupplyWarningTransitions`'s own
   * computation, only which already-derived warnings reach the player.
   * `undefined` (legacy saves) is treated identically to `'all'`.
   */
  readonly supplyWarningPreference?: 'all' | 'critical' | 'off';
}

// --- Events (registered with the kernel's bus, #2056) ---
declare module './event-bus' { interface EventMap extends GameEvents {} }
export interface GameEvents extends DiplomacyEvents, CivilizationEvents, WorldEvents, SessionEvents {
  'unit:move': {
    unitId: string;
    from: HexCoord;
    to: HexCoord;
    path: HexCoord[];
    presentationByViewer: Record<string, {
      unit: Unit;
      visibleSegments: HexCoord[][];
    }>;
  };
  'unit:created': { unit: Unit };
  'unit:destroyed': { unitId: string; position: HexCoord };
  'victory:resolved': {
    winnerId: string;
    winners?: string[];
    reason: GameOverReason;
    turn: number;
  };
  'legacy:stage-reached': {
    civId: string;
    pathId: LegacyPathId;
    stage: Exclude<LegacyStage, 0>;
    turn: number;
  };
  'city:founded': { city: City; founderId: string };
  'city:captured': { cityId: string; newOwner: string; previousOwner: string };
  'city:building-complete': { cityId: string; buildingId: string };
  'city:production-item-dropped': { cityId: string; itemId: string; itemKind: 'building' | 'unit'; reason: ProductionDropReason };
  'city:production-disposition': { civId: string; cityId: string; produced: number; appliedToBuild: number; carriedOver: number; convertedGold: number; convertedScience: number; discarded: number; suppressedByLock: number; withheldByMaterials?: boolean; forfeitedStored?: number; forfeitedGold?: number };
  'city:national-project-built': { civId: string; cityId: string; buildingId: string; eraBuilt: number };
  'city:national-project-expired': { civId: string; cityId: string; buildingId: string };
  'city:national-project-dequeued': { civId: string; cityId: string; buildingId: string };
  'city:unit-trained': { cityId: string; unitType: UnitType };
  'city:cyber-drained': { cityId: string; cityName: string; drainerOwner: string; drainerUnitId: string; goldLost: number; blocked: boolean; victimCivId: string };
  'city:grew': { cityId: string; newPopulation: number };
  'city:maturity-upgraded': { cityId: string; previous: CityMaturity; current: CityMaturity };
  'economy:treasury-strain': { civId: string; level: Exclude<TreasuryStrainLevel, 'none'>; netGoldPerTurn: number; unpaidMaintenance: number };
  'combat:resolved': {
    result: CombatResult;
    visibleToViewerIds: string[];
    attackerType: UnitType;
    defenderType: UnitType;
    attackerOwnerId: string;
    defenderOwnerId: string;
    /** Confirmed by `applyCombatOutcomeToState`: this participant was captured,
     * not destroyed. Present only when a capture actually happened, so a
     * presentation layer can never mistake a capture for a death (#657). */
    attackerCaptureKind?: CaptureKind;
    defenderCaptureKind?: CaptureKind;
    spyIdentifications?: CombatSpyIdentifications;
  };
  'combat:spy-identified': { recipientCivId: string; unitType: UnitType };
  /** A pillage that actually burned a finished improvement and/or a road, emitted
   * by `applyPillageToState` for the player, AI civs and barbarians alike (#657).
   * Canceled or rejected pillages never reach it. */
  'pillage:resolved': {
    coord: HexCoord;
    improvement: ImprovementType | null;
    roadPillaged: boolean;
    pillagerOwnerId: string;
  };
  'combat:reward-earned': { reward: CombatRewardNotification };
  'improvement:started': { unitId: string; coord: HexCoord; type: ImprovementType };
  'improvement:completed': { coord: HexCoord; type: ImprovementType };
  'territory:tile-flipped': {
    coord: HexCoord;
    previousOwner: string;
    newOwner: string;
    improvement: ImprovementType;
    constructionCancelled: boolean;
  };
  'city:sacked': { cityId: string; source: 'barbarian' | 'pirate'; goldLost: number };
  'city:counter-fire': { cityId: string; attackerUnitId: string; source: 'barbarian' | 'pirate'; damage: number; attackerDied: boolean };
  'city:coastal-battery-fired': {
    cityId: string; attackerUnitId: string; recipientCivId: string;
    source: 'player' | 'ai' | 'barbarian' | 'pirate'; damage: number; attackerDied: boolean;
  };
  // #974: renamed from 'city:naval-bombarded' -- land and air units bombard cities too,
  // so the old name became a lie. `domain` says who fired.
  'unit:hold-siege-ended': { unitId: string; cityId: string; reason: string };
  'city:bombarded': {
    cityId: string; recipientCivId: string; source: 'player' | 'ai'; hpLost: number;
      domain: 'land' | 'naval' | 'air';
  };
  /** #545 MR4: fired by the strategic-launch flow's onConfirmLaunch handlers
   * after a successful executeStrategicLaunch commit, so the defending civ
   * gets a delivered notification -- same pattern as city:naval-bombarded
   * above (the resolver itself is pure and emits nothing). */
  'city:strategic-strike': { cityId: string; recipientCivId: string; actorCivId: string; goldLost: number };
  'tutorial:step': { step: TutorialStep; message: string; advisor: 'builder' | 'explorer' | 'scholar' };
  'trade:route-created': { route: TradeRoute };
  'trade:route-ended': { routeId: string; fromCityId: string; toCityId: string; reason: 'unit-died' | 'unit-disbanded' | 'war-declared' | 'hostile-relations' | 'embargo' | 'trips-exhausted' | 'unit-captured' | 'espionage' | 'permission-expired' | 'cancelled' | 'endpoint-lost' };
  /** #1502 MR05: the owner cancelled the route; the trader is returning home before it ends. */
  'trade:route-cancelled': { routeId: string; fromCityId: string; toCityId: string };
  /** #1503 MR06: one notice per route per uninterrupted stretch (dedup lives on the route). */
  'trade:route-interrupted': { routeId: string; fromCityId: string; toCityId: string; reason: TradeRouteInterruptionReason };
  'trade:route-delivered': { unitId: string; routeId: string; toCityId: string };
  'trade:price-changed': { resource: ResourceType; oldPrice: number; newPrice: number };
  'wonder:discovered': { civId: string; wonderId: string; position: HexCoord; isFirstDiscoverer: boolean };
  'wonder:eruption': { wonderId: string; position: HexCoord; tilesAffected: HexCoord[] };
  'wonder:legendary-ready': { civId: string; cityId: string; wonderId: string };
  'wonder:legendary-availability': {
    recipientCivId: string;
    wonderId: string;
    status: LegendaryWonderAvailabilityStatus;
    cityActions: NotificationCityAction[];
  };
  'wonder:legendary-completed': { civId: string; cityId: string; wonderId: string; turnCompleted: number };
  'wonder:legendary-lost': { civId: string; cityId: string; wonderId: string; goldRefund: number; transferableProduction: number };
  'wonder:legendary-race-revealed': { observerId: string; civId: string; cityId: string; wonderId: string };
  'minor-civ:quest-issued': { minorCivId: string; majorCivId: string; quest: Quest };
  'minor-civ:quest-progressed': { minorCivId: string; majorCivId: string; quest: Quest };
  'minor-civ:quest-retargeted': { minorCivId: string; majorCivId: string; quest: Quest };
  'minor-civ:quest-cancelled': { minorCivId: string; majorCivId: string; chainId: string; stepIndex: number };
  'minor-civ:quest-chain-pending': { minorCivId: string; majorCivId: string; chainId: string; stepIndex: number };
  'minor-civ:quest-completed': { minorCivId: string; majorCivId: string; quest: Quest; reward: QuestReward };
  'minor-civ:evolved': { campId: string; minorCivId: string; position: HexCoord };
  'minor-civ:destroyed': { minorCivId: string; conquerorId: string };
  'minor-civ:allied': { minorCivId: string; majorCivId: string; chainId?: string };
  'minor-civ:alliance-broken': { minorCivId: string; majorCivId: string; chainId: string };
  'minor-civ:scuffle': { attackerId: string; defenderId: string; position: HexCoord };
  'minor-civ:guerrilla': { minorCivId: string; targetCivId: string; position: HexCoord };
  'minor-civ:era-upgrade': { minorCivId: string; newEra: number };
  'minor-civ:relationship-threshold': { minorCivId: string; majorCivId: string; newStatus: MinorCivRelationshipStatus };
  'minor-civ:quest-expired': { minorCivId: string; majorCivId: string; quest: Quest };
  'minor-civ:coalition-status': { minorCivId: string; targetCivId: string; status: MinorCivRegionalGrievanceStatus };
  'minor-civ:coalition-war': { coalitionId: string; targetCivId: string; memberIds: string[] };
  'minor-civ:league-changed': {
    happenedTurn: number;
    notices: Array<{ recipientCivId: string; message: string; type: 'info' | 'warning' | 'success' }>;
  };
  'minor-civ:production-completed': {
    minorCivId: string;
    cityId: string;
    itemId: string;
    itemClass: 'building' | 'unit';
  };
  'espionage:spy-recruited': { civId: string; spy: Spy };
  'espionage:spy-assigned': { civId: string; spyId: string; targetCivId: string; targetCityId: string };
  'espionage:spy-arrived': { civId: string; spyId: string; targetCityId: string };
  'espionage:mission-started': { civId: string; spyId: string; missionType: SpyMissionType };
  'espionage:mission-succeeded': { civId: string; spyId: string; missionType: SpyMissionType; result: Record<string, unknown> };
  'espionage:mission-failed': { civId: string; spyId: string; missionType: SpyMissionType };
  'espionage:spy-detected': { detectingCivId: string; spyOwner: string; spyId: string; cityId: string };
  'espionage:spy-detected-traveling': { detectingCivId: string; spyOwner: string; spyUnitId: string; position: HexCoord; wasDisguised: boolean };
  'espionage:spy-expelled': { civId: string; spyId: string; spyName: string; fromCivId: string; cooldownTurns: number };
  'espionage:spy-captured': { capturingCivId: string; spyOwner: string; spyId: string };
  'espionage:spy-recalled': { civId: string; spyId: string; reason?: string };
  'espionage:spy-infiltrated': { civId: string; spyId: string; cityId: string };
  'espionage:spy-caught-infiltrating': { capturingCivId: string; spyOwner: string; spyId: string; cityId: string };
  'espionage:spy-auto-exfiltrated': { civId: string; spyId: string; cityId: string };
  'espionage:spy-promoted': { civId: string; spyId: string; promotion: SpyPromotion };
  'espionage:advisor-assassinated': { targetCivId: string; advisorType: AdvisorType; disabledUntilTurn: number };
  'espionage:documents-forged': { civA: string; civB: string; relationshipPenalty: number };
  'espionage:city-flipped': { civId: string; victimCivId: string; cityId: string };
  'espionage:spy-executed': { executingCivId: string; spyOwner: string; spyId: string; spyName: string };
  'espionage:intel-extracted': { captorId: string; intel: InterrogationIntel[] };
  'unit:obsolete': { civId: string; unitId: string; unitType: UnitType };
  'espionage:spy-expired': { civId: string; spyId: string; spyName: string; unitType: UnitType };
  'unit:journey-blocked': { unitId: string; position: HexCoord };
  // #990 event chains. Transition-owned, same discipline as the crisis:* events above.
  'eventchain:started':     { chainId: string; kind: EventChainKind; civId: string; cityIds: readonly string[] };
  'eventchain:choice-made': { chainId: string; stageId: string; optionId: string; actorCivId: string; wasDefaulted: boolean };
  // A typed canonical completion event other systems (council memory, future
  // #993 big-moment presentation) can derive from — #990 does not itself wire
  // this into any history ledger; see event-chain-lifecycle.ts's header comment.
  'eventchain:resolved':    { chainId: string; kind: EventChainKind; civId: string; outcome: 'resolved' | EventChainCancellationReason; priorChoices: readonly EventChainChoiceRecord[] };
  // #526 MR7 sabotage_relief: fired only when the covert sabotage is discovered (the
  // detection roll at mission-success time) -- an undiscovered sabotage fires nothing,
  // per spec §Interactions "Undiscovered: no penalty."
  'espionage:sabotage-relief-discovered': { crisisId: string; actorCivId: string; targetCivId: string };
  // #442 MR1 intercept_courier: the espionage turn severs the route through
  // trade-system's canonical removeRouteById and emits this event only afterwards
  // (#1201), so a listener never observes an interception that has not happened.
  'espionage:courier-intercepted': { civId: string; targetCivId: string; routeId: string; fromCityId: string; toCityId: string };
  'espionage:official-bribed': { civId: string; targetCivId: string; amount: number };
  // #442 MR2 expose_scandal: bounded multilateral reputation broadcast — fires once per
  // successful mission, naming every partner civ whose relationship with the target
  // soured (already capped/deduped by resolveMissionResult before this fires).
  'espionage:scandal-exposed': { civId: string; targetCivId: string; partnerCivIds: string[] };
  // Post-#442 audit fix: immediate acknowledgement that a purely-informational mission
  // (monitor_troops/gather_intel/identify_resources/monitor_diplomacy) produced a report
  // now persisted on the acting civ's EspionageCivState — see the matching fields there.
  // Attacker-only: this is passive reconnaissance with no attribution/detection
  // consequence today, so the target is never notified (unlike courier-intercepted/
  // official-bribed/scandal-exposed above, which are all detectable disruptive acts).
  'espionage:intel-report-acquired': { civId: string; spyId: string; missionType: SpyMissionType; targetCivId: string };
  /** A debrief exposed a double agent: its owner learns who turned it and its false reports are struck. */
  'espionage:double-agent-exposed': { ownerCivId: string; captorCivId: string; spyId: string; spyName: string; falseReportCount: number; turnsTurned: number };
  /** A debrief found nothing. Says nothing about whether the spy is really clean. */
  'espionage:debrief-clean': { civId: string; spyId: string; spyName: string };
}

// --- Crisis Events & Revolutionary Movements ---

export type CrisisArchetype = 'outbreak' | 'catastrophe' | 'hunt' | 'famine';

export interface ActiveCrisis {
  readonly id: string;
  readonly flavorId: string;
  readonly archetype: CrisisArchetype;
  readonly targetCivId: string;
  readonly cityIds: readonly string[];
  readonly tileKeys: readonly string[];
  readonly startedTurn: number;
  readonly stage: CrisisStage;
  readonly turnsInStage: number;
  readonly quarantinedCityIds?: readonly string[];
  readonly remedyCompletionByCity?: Readonly<Record<string, number>>; // cityId -> turn remedy completes
  readonly huntEntityId?: string;
  readonly foeName?: string;
  readonly lastHuntKillerCivId?: string;
  readonly aidedByCivIds?: readonly string[]; // #526 MR6 send_aid: enforces once-per-crisis-per-actor
  // #526 MR7 sabotage_relief: one active sabotage per crisis, across all actors.
  readonly sabotage?: { readonly byCivId: string; readonly untilTurn: number; readonly discovered: boolean };
  // #590 MR3: consecutive turns of positive food surplus per city, toward the famine
  // archetype's passive auto-contain path (independent of remedy/quarantine).
  readonly famineSurplusStreakByCity?: Readonly<Record<string, number>>;
  // #919 MR1: cityId -> turn through which a just-cured city is immune to re-infection
  // by THIS crisis. Optional; absent on older saves. Pruned once entries expire.
  readonly curedUntilTurn?: Readonly<Record<string, number>>;
}

// --- Event Chains (#990) ---
//
// Deliberately its own type family, not a merge of ActiveCrisis into a single
// generic shape — see `staged-lifecycle-engine.ts`'s header comment for why:
// crises and chains share the reusable turn-processing LOOP, not their record
// shape, so each keeps its own type safety (crisis's cityIds/tileKeys/hunt
// fields have no chain equivalent, and a chain's priorChoices/pendingChoice
// have no crisis equivalent).

/** One extensible chain-kind id. #990 ships exactly one ('financial-panic') —
 * see `event-chain-definitions.ts`'s own non-goal note against pre-declaring
 * kinds with no shipped definition. */
export type EventChainKind = 'financial-panic';

export interface EventChainChoiceRecord {
  readonly stageId: string;
  readonly optionId: string;
  readonly turn: number;
  readonly actorCivId: string;
}

export type EventChainCancellationReason =
  | 'city-lost'       // a participating city (per `cityIds`) changed owner
  | 'civ-eliminated'  // the target civ was eliminated
  | 'invalid';        // a stage's own eligibility predicate refused (definition-specific)

export interface ActiveEventChain {
  readonly id: string;
  readonly kind: EventChainKind;
  readonly targetCivId: string;
  /** Participating cities, same convention as `ActiveCrisis.cityIds` — empty for
   * an empire-scoped chain with no single-city dependency. */
  readonly cityIds: readonly string[];
  /** Current stage id within `getEventChainDefinition(kind).stages`. */
  readonly stageId: string;
  readonly startedTurn: number;
  readonly turnsInStage: number;
  /** The turn this stage next auto-evaluates (a timer-driven stage) — ignored
   * while `pendingChoice` is set, since that stage instead waits on a decision. */
  readonly nextEvaluationTurn: number;
  /** Ordered, append-only — never rewritten. A later stage reads this to know
   * what was decided earlier; never re-derived from other state. */
  readonly priorChoices: readonly EventChainChoiceRecord[];
  /** Present exactly while this instance is waiting on a decision (human input
   * or AI policy) for its current stage. Absent otherwise — never a separate
   * boolean flag duplicating this presence check. */
  readonly pendingChoice?: { readonly stageId: string; readonly optionIds: readonly string[] };
  /** A human decision-maker that hasn't chosen by this turn gets the stage's
   * `defaultOptionId` applied automatically — a chain must never wait forever
   * on player input. Ignored for AI-controlled civs, which resolve same-turn. */
  readonly pendingChoiceExpiresTurn?: number;
}

// #992: one shared framework for a competitive global objective every living
// civ can race toward. Deliberately minimal persisted state -- see
// `world-race-system.ts`'s header for why: own progress and a rival's current
// state are both DERIVED live from canonical systems (national projects,
// city production, espionage intel) rather than snapshotted here. This
// record only holds the few world-level facts nothing else already tracks:
// which public milestones have fired (so they announce exactly once) and the
// eventual winner (a permanent chronicle, like a legendary wonder's
// first-discoverer credit).

export interface ActiveWorldRace {
  readonly kind: WorldRaceKind;
  /** Public milestone: the prerequisite tech exists somewhere in the world. Names no civ. */
  readonly announcedUnlocked?: true;
  /** Public milestone: some entrant has begun the final launch stage. Names no civ -- see world-race-presentation.ts. */
  readonly announcedLaunchBegun?: true;
  readonly winnerCivId?: string;
  readonly completedTurn?: number;
}
