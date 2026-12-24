// Council and strategic-assessment-digest contracts (#1361). CouncilState / council memory / AssessmentDigest are persisted; shapes are save-stable.
// Ephemeral projections (StrategicAssessment, StrategicOpportunity) deliberately live beside their systems, not here.

// --- Advisors ---

export type AdvisorType =
  | 'builder'
  | 'explorer'
  | 'chancellor'
  | 'warchief'
  | 'treasurer'
  | 'scholar'
  | 'spymaster'
  | 'artisan';

export type CouncilTalkLevel = 'quiet' | 'normal' | 'chatty' | 'chaos';

/**
 * Typed dispatch context for a `CouncilCard.actionLabel` button -- avoids
 * parsing a city/wonder id back out of a concatenated card `id` (both
 * `city-<n>` and wonder ids contain hyphens, so that string cannot be split
 * unambiguously). Event-chain drama cards omit this and are still dispatched
 * via their own id-prefix parse (`parseEventChainCardId`), unchanged from #990.
 */
export type CouncilCardAction =
  | { readonly kind: 'scout' }
  | { readonly kind: 'open-city'; readonly cityId: string }
  | { readonly kind: 'open-quest'; readonly minorCivId: string }
  | { readonly kind: 'open-wonder'; readonly cityId: string; readonly wonderId: string }
  /** #1237: no research chosen -- science is discarded until the player picks one in the tech panel. */
  | { readonly kind: 'open-tech' }
  /** #1237: the Domination lane opens the victory-progress panel (it covers Domination only, not world races). */
  | { readonly kind: 'open-victory-progress' }
  /** #1334: open the Diplomacy panel (tribute demands and agreements are answered and read there). */
  | { readonly kind: 'open-diplomacy' }
  /** #1374: open the Governance panel (free capacity can be spent on a policy or governor there). */
  | { readonly kind: 'open-governance' };

export interface CouncilCard {
  readonly id: string;
  readonly advisor: AdvisorType;
  readonly bucket: 'do-now' | 'soon' | 'to-win' | 'drama';
  readonly cardType?: 'standard' | 'wonder';
  readonly title: string;
  readonly summary: string;
  readonly why: string;
  readonly priority: number;
  readonly actionLabel?: string;
  readonly action?: CouncilCardAction;
}

export interface CouncilAgenda {
  readonly doNow: readonly CouncilCard[];
  readonly soon: readonly CouncilCard[];
  readonly toWin: readonly CouncilCard[];
  readonly drama: readonly CouncilCard[];
}

export interface CouncilInterrupt {
  readonly civId: string;
  readonly advisor: AdvisorType;
  readonly summary: string;
  readonly sourceCardId: string;
}

export interface CouncilState {
  readonly talkLevel: CouncilTalkLevel;
  readonly lastShownTurn: number;
}

export type CouncilMemoryOutcome =
  | 'pending'
  | 'followed'
  | 'ignored'
  | 'succeeded'
  | 'failed'
  | 'obsolete';

export type CouncilMemoryKind =
  | 'frontier-expansion'
  | 'watch-rival-city'
  | 'wonder-plan'
  | 'city-development'
  | 'advisor-disagreement';

export type CouncilCallbackTone = 'reflective' | 'smug' | 'resentful';

export interface CouncilMemorySubjects {
  readonly cityId?: string;
  readonly civId?: string;
  readonly regionKey?: string;
  readonly wonderId?: string;
  readonly advisorFor?: AdvisorType;
  readonly advisorAgainst?: AdvisorType;
  readonly forAction?: string;
  readonly againstAction?: string;
}

export interface CouncilMemoryEntry {
  readonly key: string;
  readonly advisor: AdvisorType;
  readonly kind: CouncilMemoryKind;
  readonly turn: number;
  readonly subjects: CouncilMemorySubjects;
  readonly outcome?: CouncilMemoryOutcome;
  readonly previousOutcome?: CouncilMemoryOutcome;
  readonly lastCallbackTurn?: number;
}

export interface CouncilMemoryLedger {
  readonly entries: readonly CouncilMemoryEntry[];
  readonly eraCallbackCount: number;
  readonly callbackEra: number;
}

export type CouncilMemoryState = Readonly<Record<string, CouncilMemoryLedger>>;

// --- Strategic assessment history (#1238) ---
// The unions live here (not in `strategic-assessment.ts`) so the persisted digest can name them
// without `core` importing a system; `strategic-assessment.ts` re-exports them.

/**
 * The one inventory of strategic constraint kinds (#1357). The union below, the persisted-digest validator and the
 * presentation table all derive from it, so a kind added here cannot be missing from one of them.
 */
export const STRATEGIC_CONSTRAINT_KINDS = ['food', 'production', 'science', 'gold', 'unrest', 'supply', 'blockade'] as const;
export type StrategicConstraintKind = typeof STRATEGIC_CONSTRAINT_KINDS[number];

export type VictoryStage = 'not-started' | 'building' | 'competitive' | 'leading' | 'at-risk';

/** Coarse severity band; edges match the bands documented in `strategic-assessment.ts` (1-39 / 40-69 / 70+). */
export type AssessmentSeverityBucket = 'low' | 'mid' | 'high';

/**
 * What a viewer last saw of their own strategic assessment, kept only so the Council can say what
 * changed since. A digest, never the full assessment: bucketed severities and lane stages, no copy,
 * no rival facts. Written for one civ at the end of its own turn.
 */
export interface AssessmentDigest {
  /** The turn the digest was recorded on. */
  readonly turn: number;
  readonly constraints: ReadonlyArray<{ readonly kind: StrategicConstraintKind; readonly bucket: AssessmentSeverityBucket; readonly focusCityId?: string }>;
  readonly victory: ReadonlyArray<{ readonly id: string; readonly stage: VictoryStage }>;
}

/** The Council-owned slice of `GameState` (#1361): advisor memory and the per-civ assessment digest. `GameState` extends it unchanged. */
export interface CouncilGameState {
  readonly councilMemory?: CouncilMemoryState;
  /** #1238: per-civ digest of the last strategic assessment that civ left behind (see `assessment-history.ts`). Absent = no history yet. */
  readonly assessmentDigestByCiv?: Readonly<Record<string, AssessmentDigest>>;
}
