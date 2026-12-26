import type { GameState } from '@/core/types';
import type { AiGameState, OpponentChallenge } from '@/core/types/ai';

export interface OpponentChallengeProfile {
  mobilizationRounds: number;
  maxPrimaryForce: number;
  retreatHealthPercent: number;
  tacticalTopK: number;
  seededSuboptimalChance: number;
  /** How far below its best action a mistake may fall, in Production-Turn Equivalents (`ai-value-model.ts`). */
  seededMistakeScoreBand: number;
  maxIndependentCrisesPerHuman: number;
  recoveryRounds: number;
  planReconsiderRounds: number;
  crisisCooldownTurns: number;
  crisisGraceMaxEra: number;
  crisisGraceMinTurns: number;
  crisisSeverityMultiplier: number;
  // Barbarian/pirate city sieges only permanently destroy an undefended city once
  // state.era exceeds this value for the city owner's resolved challenge; below it,
  // a city that hits 0 HP is sacked (survives at 1 HP) instead. See #522.
  citySiegeDestructionEra: number;
  // AI competence knobs (#526/#528): how well an AI civ responds to world pressure
  // (crises, pirate fleets) once it is pressure-eligible. Lower delay / higher gold
  // multiplier / higher dispatch weight = tougher, more responsive AI.
  crisisResponseDelayTurns: number;   // crisis age before the AI acts
  crisisRemedyGoldMultiplier: number; // treasury needed as multiple of remedy cost
  crisisDispatchWeight: number;       // multiplier on dispatch objective score
  // #542: scales both the AI production priority boost for building a destroyer when a
  // submarine threat has been sighted, and the tactical preference for routing an
  // available destroyer to escort a vulnerable naval civilian near that sighting.
  // Detection range, visibility rules, and combat modifiers are NEVER difficulty-scaled --
  // only this eagerness knob is.
  submarineEscortWeight: number;
  // #541: scales how eagerly a barbarian camp's raid plan (barbarian-system.ts)
  // prefers a pillage-capable resource-tile raid target over a plain unit-raid
  // target. Pirates use a separate plunder/blockade targeting model and don't
  // consume this field. Player-side pillage rules are identical at every
  // difficulty — only barbarian raid-target frequency changes.
  pillageAggressivenessMultiplier: number;
  // #544 MR5: how eagerly the AI spends a scarce Command Charge once an
  // ability opportunity clears the shared spend layer's bar (higher = more
  // willing to act on a marginal opportunity). Eligibility, cooldown, and
  // charge count are NEVER difficulty-scaled -- only this weight, matching
  // submarineEscortWeight/pillageAggressivenessMultiplier's existing
  // eagerness-knob convention above.
  heroicCommandEagernessWeight: number;
  // #544 MR5: how heavily the shared spend layer penalizes issuing an
  // ability while the General itself is in danger (adjacent to a visible
  // hostile unit). Higher = more risk-averse with the General's safety.
  generalSafetyWeight: number;
  // #545 MR5: how strongly known strategic (nuclear) capability on a potential
  // war target raises the war-declaration threshold in shouldDeclareWar.
  // Deterrence, not immunity -- see the "never grants immunity" invariant
  // test in tests/engine/ai/ai-personality.test.ts. Veteran gets the LARGEST value
  // here (opposite polarity from an eagerness knob like submarineEscortWeight)
  // because veteran is the "smartest" difficulty and should respect a
  // demonstrated deterrent the most -- same explorer < standard < veteran
  // direction as every other knob, different effect.
  strategicDeterrenceCautionWeight: number;
  // #545 MR5: probability-of-launching-this-turn once an AI is
  // retaliation-eligible (isStrategicStrikeRetaliation true for some legal
  // target). Explorer lowest ("heavily suppressed"), veteran highest
  // ("maximally willing"). Hard-capped below 1.0 -- retaliation is never
  // automatic/scripted. First-use willingness is NOT a probability knob
  // (Explorer/Standard never authorize it; Veteran's gate is the
  // deterministic existential-threat check in ai-strategic-doctrine.ts) --
  // this knob governs retaliation only.
  strategicLaunchRetaliationWillingness: number;
}

export const OPPONENT_CHALLENGE_PROFILES: Record<OpponentChallenge, OpponentChallengeProfile> = {
  explorer: {
    mobilizationRounds: 2,
    maxPrimaryForce: 4,
    retreatHealthPercent: 55,
    tacticalTopK: 3,
    seededSuboptimalChance: 0.3,
    seededMistakeScoreBand: 0.5,
    maxIndependentCrisesPerHuman: 1,
    recoveryRounds: 3,
    planReconsiderRounds: 3,
    crisisCooldownTurns: 20,
    crisisGraceMaxEra: 2,
    crisisGraceMinTurns: 45,
    crisisSeverityMultiplier: 0.5,
    citySiegeDestructionEra: 3,
    crisisResponseDelayTurns: 4,
    crisisRemedyGoldMultiplier: 3.0,
    crisisDispatchWeight: 0.5,
    submarineEscortWeight: 0.3,
    pillageAggressivenessMultiplier: 0.5,
    heroicCommandEagernessWeight: 0.6,
    generalSafetyWeight: 1.5,
    strategicDeterrenceCautionWeight: 0.05,
    strategicLaunchRetaliationWillingness: 0.15,
  },
  standard: {
    mobilizationRounds: 1,
    maxPrimaryForce: 6,
    retreatHealthPercent: 40,
    tacticalTopK: 2,
    seededSuboptimalChance: 0.1,
    seededMistakeScoreBand: 0.3,
    maxIndependentCrisesPerHuman: 2,
    recoveryRounds: 2,
    planReconsiderRounds: 2,
    crisisCooldownTurns: 16,
    crisisGraceMaxEra: 1,
    crisisGraceMinTurns: 35,
    crisisSeverityMultiplier: 1.0,
    citySiegeDestructionEra: 2,
    crisisResponseDelayTurns: 2,
    crisisRemedyGoldMultiplier: 2.0,
    crisisDispatchWeight: 1.0,
    submarineEscortWeight: 1.0,
    pillageAggressivenessMultiplier: 1.0,
    heroicCommandEagernessWeight: 1.0,
    generalSafetyWeight: 1.0,
    strategicDeterrenceCautionWeight: 0.1,
    strategicLaunchRetaliationWillingness: 0.5,
  },
  veteran: {
    mobilizationRounds: 0,
    maxPrimaryForce: 8,
    retreatHealthPercent: 25,
    tacticalTopK: 1,
    seededSuboptimalChance: 0,
    seededMistakeScoreBand: 0,
    maxIndependentCrisesPerHuman: 3,
    recoveryRounds: 1,
    planReconsiderRounds: 1,
    crisisCooldownTurns: 10,
    crisisGraceMaxEra: 1,
    crisisGraceMinTurns: 20,
    crisisSeverityMultiplier: 1.3,
    citySiegeDestructionEra: 1,
    crisisResponseDelayTurns: 0,
    crisisRemedyGoldMultiplier: 1.2,
    crisisDispatchWeight: 1.5,
    submarineEscortWeight: 1.6,
    pillageAggressivenessMultiplier: 1.3,
    heroicCommandEagernessWeight: 1.4,
    generalSafetyWeight: 0.7,
    strategicDeterrenceCautionWeight: 0.15,
    strategicLaunchRetaliationWillingness: 0.85,
  },
};

export function isOpponentChallenge(value: unknown): value is OpponentChallenge {
  return value === 'explorer' || value === 'standard' || value === 'veteran';
}

export function resolveOpponentChallenge(
  state: Pick<AiGameState, 'opponentChallenge'>,
): OpponentChallenge {
  return isOpponentChallenge(state.opponentChallenge) ? state.opponentChallenge : 'standard';
}

// Per-civ challenge governs internal-pressure knobs (crises, unrest contagion)
// ONLY — AI opponent behavior always stays on the game-wide `opponentChallenge`.
export function resolveChallengeForCiv(
  state: Pick<GameState, 'opponentChallenge' | 'civilizations'>,
  civId: string,
): OpponentChallenge {
  const civ = state.civilizations[civId];
  if (civ?.isHuman && isOpponentChallenge(civ.challenge)) return civ.challenge;
  return resolveOpponentChallenge(state);
}

// Severity for world pressure (crises, pirate fleets). Humans: personal challenge.
// AI: ALWAYS 'standard' — never resolveChallengeForCiv, whose game-wide
// opponentChallenge would invert difficulty (veteran would make AI suffer MORE,
// making the game easier). Spec: docs/superpowers/specs/2026-07-11-world-pressure-symmetry-design.md
export function resolvePressureSeverityForCiv(
  state: Pick<GameState, 'opponentChallenge' | 'civilizations'>,
  civId: string,
): OpponentChallenge {
  const civ = state.civilizations[civId];
  if (civ?.isHuman) return resolveChallengeForCiv(state, civId);
  return 'standard';
}

export function getChallengeProfileForCiv(
  state: Pick<GameState, 'opponentChallenge' | 'civilizations'>,
  civId: string,
): OpponentChallengeProfile {
  return OPPONENT_CHALLENGE_PROFILES[resolveChallengeForCiv(state, civId)];
}

export function setPendingOpponentChallenge(
  state: GameState,
  challenge: OpponentChallenge,
): GameState {
  if (challenge === resolveOpponentChallenge(state)) {
    if (state.pendingOpponentChallenge === undefined) return state;
    const { pendingOpponentChallenge: _removed, ...withoutPending } = state;
    return withoutPending;
  }
  return state.pendingOpponentChallenge === challenge
    ? state
    : { ...state, pendingOpponentChallenge: challenge };
}

export function setPendingChallengeForCiv(
  state: GameState,
  civId: string,
  challenge: OpponentChallenge,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  if (challenge === resolveChallengeForCiv(state, civId)) {
    if (civ.pendingChallenge === undefined) return state;
    const { pendingChallenge: _removed, ...withoutPending } = civ;
    return { ...state, civilizations: { ...state.civilizations, [civId]: withoutPending } };
  }
  return civ.pendingChallenge === challenge
    ? state
    : { ...state, civilizations: { ...state.civilizations, [civId]: { ...civ, pendingChallenge: challenge } } };
}

// Applies civId's own pendingChallenge (if any) — call whenever currentPlayer
// switches to civId, since "applies at the start of your next turn" means
// exactly that transition, not just the once-per-round hotseat cycle boundary.
export function applyPendingChallengeForCiv(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.pendingChallenge === undefined) return state;
  if (!isOpponentChallenge(civ.pendingChallenge)) {
    const { pendingChallenge: _removed, ...withoutPending } = civ;
    return { ...state, civilizations: { ...state.civilizations, [civId]: withoutPending } };
  }
  return {
    ...state,
    civilizations: {
      ...state.civilizations,
      [civId]: { ...civ, challenge: civ.pendingChallenge, pendingChallenge: undefined },
    },
  };
}

export function applyPendingOpponentChallenge(state: GameState): GameState {
  if (state.pendingOpponentChallenge === undefined) return state;
  if (!isOpponentChallenge(state.pendingOpponentChallenge)) {
    const { pendingOpponentChallenge: _removed, ...withoutPending } = state;
    return withoutPending;
  }
  return {
    ...state,
    opponentChallenge: state.pendingOpponentChallenge,
    pendingOpponentChallenge: undefined,
  };
}
