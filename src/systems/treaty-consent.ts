/**
 * #901 target-side treaty/peace consent policy. Deliberately a **cycle-free
 * leaf** (imports only `@/core/types`) so `diplomacy-system.ts` and `diplomacy-vassalage.ts` can call it
 * without an import cycle -- the plan's stated architecture. Pure functions of
 * relationship + personality + already-known strategic capability: no
 * `GameState`, no RNG, no difficulty input (Explorer / Standard / Veteran
 * share identical consent thresholds per the design). Invoked by
 * `proposeTreatyAgreement` for both the human->AI and AI->AI paths.
 */
import type { TreatyDeclineReason, TreatyType } from '@/core/types/diplomacy';

export type AgreementKind = Exclude<TreatyType, 'vassalage' | 'tribute'> | 'peace';
export type { TreatyDeclineReason };

export interface TreatyConsent {
  accepted: boolean;
  reason?: TreatyDeclineReason;
}

export interface VassalageConsentInput {
  relationship: number;
  diplomacyFocus: number;
  militaryCount: number;
  vassalCount: number;
  warCount: number;
}

/** Recipient-owned capacity and trust only; never reads a foreign army or treasury. */
export function evaluateVassalageConsent(input: VassalageConsentInput): TreatyConsent {
  if (input.relationship < 0) return { accepted: false, reason: 'relations-too-strained' };
  return input.diplomacyFocus >= 0.3 && input.warCount <= 1
    && input.militaryCount >= 2 * (input.vassalCount + 1)
    ? { accepted: true }
    : { accepted: false, reason: 'strategic-caution' };
}

export interface TreatyConsentInput {
  kind: AgreementKind;
  relationship: number;
  diplomacyFocus: number;
  targetHasKnownStrategicCapability: boolean;
  actorHasKnownStrategicCapability: boolean;
  /**
   * Peace-only, and OPTIONAL: a non-omniscient estimate of each side's
   * militarily-relevant strength as the *target* perceives it. When both are
   * provided, a target that is visibly outmatched sues for peace even at a
   * bad relationship. `proposeTreatyAgreement` does not yet compute these
   * (that needs the AI perception layer — see `ai-strength.ts` /
   * `ai-perception.ts` — threaded into the diplomacy call site), so peace
   * consent currently reduces to the relationship test. Tracked as #901
   * follow-up work; do not pass placeholder constants here.
   */
  targetVisibleStrength?: number;
  proposerVisibleStrength?: number;
  /** Peace-only: the war has gone `WAR_STALEMATE_ROUNDS` with no city changing hands (#1693). */
  warStalemated?: boolean;
}

export function evaluateTreatyConsent(input: TreatyConsentInput): TreatyConsent {
  switch (input.kind) {
    case 'non_aggression_pact':
      return input.relationship > -20 && input.diplomacyFocus > 0.3
        ? { accepted: true }
        : { accepted: false, reason: 'relations-too-strained' };
    case 'trade_agreement':
      return input.relationship > 0
        ? { accepted: true }
        : { accepted: false, reason: 'relations-too-strained' };
    case 'open_borders':
      return input.relationship > 20 && input.diplomacyFocus > 0.4
        ? { accepted: true }
        : { accepted: false, reason: 'strategic-caution' };
    case 'alliance':
      return input.relationship > 40 && input.diplomacyFocus > 0.5
        ? { accepted: true }
        : { accepted: false, reason: 'relations-too-strained' };
    case 'legacy_pact':
      return input.relationship > 55 && input.diplomacyFocus > 0.45
        ? { accepted: true }
        : { accepted: false, reason: 'relations-too-strained' };
    case 'arms_control_pact':
      return input.relationship > 0 && input.diplomacyFocus > 0.4
        && input.targetHasKnownStrategicCapability && input.actorHasKnownStrategicCapability
        ? { accepted: true }
        : { accepted: false, reason: 'strategic-caution' };
    case 'peace':
      return evaluatePeaceConsent(input);
  }
}

/** A civ whose own strength is below this fraction of its counterpart's sees itself as outmatched (peace and tribute). */
const OUTMATCHED_STRENGTH_RATIO = 0.7;

export interface TributeConsentInput {
  /** The target's own perception of the demander's strength (never the demander's real roster). */
  demanderEstimate: { hasUsableObservation: boolean; uncertaintyLower: number };
  /** The target's own strength: its own units are not hidden from itself. */
  ownStrength: number;
}

/**
 * An AI target yields to a tribute demand only when, from what it can itself see, the demander is clearly stronger:
 * its own strength is under 70% of the demander's conservative (lower-bound) strength. A demander it has never
 * observed gives it no reason to yield, so the answer is no; the demand itself reveals nothing about the demander's army.
 * Personality and difficulty do not enter.
 */
export function evaluateTributeConsent(input: TributeConsentInput): { accepted: boolean } {
  const { demanderEstimate, ownStrength } = input;
  if (
    !demanderEstimate.hasUsableObservation
    || !Number.isFinite(demanderEstimate.uncertaintyLower)
    || demanderEstimate.uncertaintyLower <= 0
    || !Number.isFinite(ownStrength)
  ) return { accepted: false };
  return { accepted: ownStrength < demanderEstimate.uncertaintyLower * OUTMATCHED_STRENGTH_RATIO };
}

export function evaluatePeaceConsent(input: TreatyConsentInput): TreatyConsent {
  const outmatched =
    input.targetVisibleStrength !== undefined
    && input.proposerVisibleStrength !== undefined
    && Number.isFinite(input.targetVisibleStrength)
    && Number.isFinite(input.proposerVisibleStrength)
    && input.targetVisibleStrength < input.proposerVisibleStrength * OUTMATCHED_STRENGTH_RATIO;
  // #1693: a stalemated war is worth ending whatever the relationship; a war drives relations down and never up.
  return outmatched || input.warStalemated === true || (Number.isFinite(input.relationship) && input.relationship > -20)
    ? { accepted: true }
    : { accepted: false, reason: 'peace-not-acceptable' };
}
