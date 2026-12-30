// Diplomacy, war and pending-request contracts (#1361). Persisted via DiplomacyState / GameState; shapes are save-stable.
// Contract/data types and the pending-request kind inventory only: no behavior lives here.

// --- Diplomacy ---

export type DiplomaticAction =
  | 'declare_war'
  | 'request_peace'
  | 'non_aggression_pact'
  | 'trade_agreement'
  | 'open_borders'
  | 'alliance'
  | 'legacy_pact'
  | 'offer_vassalage'
  | 'petition_independence'
  | 'release_vassal'
  | 'defend_vassal'
  | 'propose_embargo'
  | 'join_embargo'
  | 'propose_league'
  | 'invite_to_league'
  | 'petition_league'
  | 'leave_league'
  | 'reabsorb_breakaway'
  | 'arms_control_pact'
  | 'demand_tribute'
  | 'demand_withdrawal';

export type TreatyType = 'non_aggression_pact' | 'trade_agreement' | 'open_borders' | 'alliance' | 'legacy_pact' | 'vassalage' | 'arms_control_pact' | 'tribute';

/**
 * #1334: the directional terms of a standalone tribute contract (a strong civilization coercing a weaker, known one
 * into a temporary gold payment without war). Fixed when the demand is made; never recomputed from a later era.
 */
export interface TributeTerms {
  readonly demanderId: string;
  readonly payerId: string;
  readonly goldPerRound: number;
}

/**
 * #1090: canonical here (not in `src/systems/treaty-consent.ts`, which imports it) so this event
 * payload type can reference it without a dependency on the consent rules. `treaty-consent.ts`
 * is the sole computer of a `TreatyDeclineReason` value; this file only names the shape.
 */
export type TreatyDeclineReason = 'relations-too-strained' | 'strategic-caution' | 'peace-not-acceptable' | 'terms-too-costly';

export interface Treaty {
  readonly type: TreatyType;
  readonly civA: string;
  readonly civB: string;
  readonly turnsRemaining: number;     // -1 = permanent until broken
  readonly goldPerTurn?: number;       // for trade agreements
  // #545 MR6: only set for arms_control_pact -- see computeArmsControlCap in
  // superweapons/arsenal.queries.ts. Absent on every other treaty type.
  readonly arsenalCap?: number;
  /** #1334: only set for `type === 'tribute'`; `turnsRemaining` counts the payment rounds left. Mirrored on both civs. */
  readonly tribute?: TributeTerms;
}

export interface DiplomaticEvent {
  readonly type: string;               // 'war_declared', 'peace_made', 'treaty_broken', etc.
  readonly turn: number;
  readonly otherCiv: string;
  readonly weight: number;             // decays over time
}

export interface VassalageState {
  readonly overlord: string | null;
  readonly vassals: readonly string[];
  readonly protectionScore: number;
  readonly protectionTimers: ReadonlyArray<{
    readonly attackerCivId: string;
    readonly turnsRemaining: number;
  }>;
  readonly peakCities: number;
  readonly peakMilitary: number;
}

export interface DiplomacyState {
  readonly relationships: Readonly<Record<string, number>>;    // civId -> score (-100 to +100)
  readonly treaties: readonly Treaty[];
  readonly events: readonly DiplomaticEvent[];
  readonly atWarWith: readonly string[];
  readonly treacheryScore: number;
  readonly vassalage: VassalageState;
  /** #545 MR4 spec §11: ids of every civ that has ever struck this civ with a
   * strategic strike. Append-only, never pruned or decayed -- unlike the
   * capped rolling `events` log, a nuclear strike must never be "forgotten"
   * for retaliation-classification purposes. Optional (absent means never
   * struck), matching this codebase's convention for new fields on widely
   * hand-constructed types (e.g. `Civilization.strategicArsenal?`) -- a
   * required field here would break every test file that builds a
   * `DiplomacyState` literal without it. Always read via `?? []`; see
   * superweapons/launch.queries.ts's isStrategicStrikeRetaliation. */
  readonly strategicStrikesReceivedFrom?: readonly string[];
  /** #988: this civ's own declared purpose for each war it holds, keyed by
   * opponent civ id. Absent map, or a missing key for an opponent this civ is
   * at war with, both mean "no declared goal" (a war can exist without one --
   * white peace stays available either way). Never persist derived
   * satisfaction here; {@link getWarGoalStatus} recomputes it from live state
   * every time. */
  readonly warGoals?: Readonly<Record<string, WarGoal>>;
}

export type WarGoalKind = 'conquer_city' | 'liberate_city' | 'force_vassalage';

export interface WarGoal {
  readonly kind: WarGoalKind;
  readonly opponentCivId: string;
  /** Required for 'conquer_city' and 'liberate_city'; unused for 'force_vassalage'. */
  readonly targetCityId?: string;
  readonly declaredTurn: number;
  /** Bookkeeping for overreach detection (#988) -- every city taken from
   * `opponentCivId` while this goal is active increments this, regardless of
   * whether it was the declared target. Not a history ledger: a per-war
   * counter only, cleared by peace (see `makePeace`). Redeclaring a goal
   * against the same still-at-war opponent deliberately carries this forward
   * rather than resetting it -- see `declareWarGoal`'s doc comment for why. */
  readonly citiesCapturedFromOpponent: number;
  /** One-time guard so exceeding the goal costs reputation exactly once per
   * war, not once per turn it stays exceeded. */
  readonly overreachPenaltyApplied: boolean;
}

export type WarGoalStatus = 'none' | 'active' | 'satisfied' | 'exceeded' | 'abandoned';

export type SettlementTermKind = 'transfer_city' | 'reparations' | 'vassalize' | 'release_vassal';

/**
 * One executable peace term. Every variant maps onto a canonical state
 * transition that already exists elsewhere (`transferCapturedCityOwnership`,
 * plain gold arithmetic, `commitVassalageAgreement`, `releaseVassal`) -- a
 * term the engine cannot enforce must never be constructed (#988).
 */
export interface SettlementTerm {
  readonly kind: SettlementTermKind;
  /** transfer_city only: the city changing hands. */
  readonly cityId?: string;
  /** transfer_city: current owner ceding the city. reparations: the payer. */
  readonly fromCivId?: string;
  /** transfer_city: the recipient. reparations: the payee. */
  readonly toCivId?: string;
  /** reparations only: one-time gold amount. */
  readonly goldAmount?: number;
  /** vassalize / release_vassal: the civ becoming/ceasing to be a vassal. */
  readonly vassalId?: string;
  /** vassalize only: the civ becoming overlord. */
  readonly overlordId?: string;
}

// --- War History (#991) ---

export type WarParticipantSide = 'aggressor' | 'defender';
/** `no-enemy-left`: the last combatant it was at war with in this record was eliminated, and others fight on. */
export type WarLeaveReason = 'peace' | 'eliminated' | 'no-enemy-left';
export type WarOutcome = 'settled' | 'white-peace' | 'aggressor-eliminated' | 'defender-eliminated';

/** One civ's membership span in a war. A civ dragged in later (vassal, league)
 * gets its own entry with `joinedTurn` after `war.startTurn`. */
export interface WarParticipant {
  readonly civId: string;
  readonly side: WarParticipantSide;
  readonly joinedTurn: number;
  /** Absent while still a combatant. */
  readonly leftTurn?: number;
  readonly leaveReason?: WarLeaveReason;
}

/**
 * A recorded, deterministic fact about a war -- never a heuristic "importance
 * score." Every variant is something the engine can determine exactly at the
 * moment it happens (#991: "a turning point must be defined by rule... not by
 * heuristic scoring, or the record becomes unreproducible"). Plain
 * serializable facts only, matching `GeneralCareerEvent`'s own convention --
 * presentation resolves names/copy later, never stored here.
 */
export type WarHistoryEvent =
  | { readonly type: 'declared'; readonly turn: number; readonly aggressorId: string; readonly defenderId: string }
  | { readonly type: 'participant-joined'; readonly turn: number; readonly civId: string; readonly side: WarParticipantSide }
  | { readonly type: 'participant-left'; readonly turn: number; readonly civId: string; readonly reason: WarLeaveReason }
  | { readonly type: 'participant-eliminated'; readonly turn: number; readonly civId: string }
  | { readonly type: 'city-captured'; readonly turn: number; readonly cityId: string; readonly cityName: string; readonly fromCivId: string; readonly toCivId: string; readonly wasCapital: boolean }
  | { readonly type: 'battle-casualty'; readonly turn: number; readonly victimCivId: string; readonly killerCivId: string; readonly unitType: string; readonly observedByViewerIds?: readonly string[] }
  | { readonly type: 'goal-declared'; readonly turn: number; readonly civId: string; readonly opponentCivId: string; readonly kind: WarGoalKind }
  | { readonly type: 'settlement-signed'; readonly turn: number; readonly termCount: number }
  | { readonly type: 'concluded'; readonly turn: number; readonly outcome: WarOutcome };

/**
 * A persistent, named historical record of one war -- the object #991 exists
 * to create. Distinct from, and never a replacement for, the capped rolling
 * `DiplomaticEvent` log on `DiplomacyState` (#991's own non-goal). Survives
 * elimination of any participant (`historical` in `ELIMINATED_CIV_AREAS`) --
 * a chronicle entry, like `GeneralHistoryEntry`/discovered wonders.
 */
export interface WarRecord {
  readonly id: string;
  /** Deterministic template choice (index into a fixed candidate array) so a
   * viewer missing knowledge of a participant can re-render the SAME chosen
   * template with a redacted name, rather than a different canonical string
   * being computed twice. Never re-rolled. */
  readonly nameTemplateIndex: number;
  /** The two civs at the moment of declaration -- distinct from `participants`,
   * which also carries every later join/leave. */
  readonly originalAggressorId: string;
  readonly originalDefenderId: string;
  readonly startTurn: number;
  /** Absent while the war is ongoing. */
  readonly endTurn?: number;
  readonly participants: readonly WarParticipant[];
  /** Append-only, soft-capped (see `MAX_WAR_HISTORY_EVENTS` in war-history-system.ts). */
  readonly events: readonly WarHistoryEvent[];
  readonly outcome?: WarOutcome;
}

export interface Embargo {
  readonly id: string;
  readonly targetCivId: string;
  readonly participants: readonly string[];
  readonly proposedTurn: number;
}

export interface DefensiveLeague {
  readonly id: string;
  readonly members: readonly string[];
  readonly formedTurn: number;
}

/**
 * The one inventory of pending diplomatic request kinds (#1354 follow-up). The union is derived from it, and the
 * load-time validator table in `src/engine/persistence/pending-request-normalization.ts` is typed over the union, so a new kind
 * cannot be added without saying how it is validated when a save is loaded.
 */
export const PENDING_DIPLOMATIC_REQUEST_TYPES = ['peace', 'treaty', 'independence', 'settlement', 'tribute', 'withdrawal'] as const;

/**
 * #1766: one border confrontation's persistent outcome. A pending demand lives in
 * `pendingDiplomacyRequests` (type `withdrawal`); this record is written when the recipient answers and is the
 * canonical home of an accepted promise and of its resolution. `fromCivId`/`toCivId` on the request are the host
 * (the civ whose cities are threatened) and the intruder being asked to pull back.
 *
 * A promise is live while `status === 'promised'`; the per-round reconciliation resolves it at `deadlineTurn` or
 * invalidates it when war, vassalage, an alliance, Open Borders, or an elimination makes it moot. Only armed units
 * inside the existing `BORDER_TENSION_RADIUS` count, through `hasBorderTension`.
 */
export interface BorderConfrontation {
  /** The pending request id this outcome answered. */
  readonly id: string;
  /** The approached civ -- the one whose cities are threatened. */
  readonly hostCivId: string;
  /** The civ asked to withdraw. */
  readonly intruderCivId: string;
  readonly issuedTurn: number;
  /** Last turn on which compliance is evaluated. Set only for an accepted promise. */
  readonly deadlineTurn?: number;
  readonly status: 'promised' | 'fulfilled' | 'broken' | 'refused' | 'invalidated';
  /** Set when the record reached a terminal status. */
  readonly resolvedTurn?: number;
}

export interface PendingDiplomaticRequest {
  readonly id: string;
  readonly type: typeof PENDING_DIPLOMATIC_REQUEST_TYPES[number];
  readonly treatyType?: TreatyType;        // set when type === 'treaty'
  readonly turnsRemaining?: number;         // treaty duration to sign with (mirrors AI decision: 10 for NAP, -1 otherwise); for a withdrawal demand, the promise window on acceptance
  /** #988: set when type === 'settlement' -- a negotiated peace offer with
   * executable terms. An empty array is a valid (if unusual) settlement offer
   * carrying no terms beyond ending the war; plain unconditional white peace
   * keeps using type 'peace' with no terms field at all. */
  readonly terms?: readonly SettlementTerm[];
  /** #1334: set when type === 'tribute' -- the immutable proposed terms (`fromCivId` is the demander, `toCivId` the payer). */
  readonly tribute?: TributeTerms & { readonly rounds: number };
  readonly fromCivId: string;
  readonly toCivId: string;
  readonly turnIssued: number;
}
