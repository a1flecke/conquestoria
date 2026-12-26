import type { GameState, SpyMissionType, SpyPromotion, UnitType } from '@/core/types';
import {
  ESPIONAGE_MODIFIERS,
  ESPIONAGE_SUCCESS_CHANCE_MAX,
  ESPIONAGE_SUCCESS_CHANCE_MIN,
} from './espionage-modifier-definitions';
import { getCapitalCityId } from './capital-system';
import { getActiveNationalProjectsForCiv } from './national-project-system';
import {
  HANDLER_MISSIONS,
  INFILTRATION_BASE,
  INFILTRATOR_MISSIONS,
  MISSION_BASE_SUCCESS,
} from './espionage-catalog';
import { clamp } from '@/kernel/compare';

/**
 * Espionage probability queries (#1009): the success-chance formula, the
 * UI-facing modifier breakdown and the infiltration chance. Pure reads that
 * never mutate state and never draw from an RNG.
 */
export function getSpySuccessChance(
  spyExperience: number,
  counterIntel: number,
  missionType: SpyMissionType,
  promotion?: SpyPromotion,
  modifierDelta: number = 0,
): number {
  // counter_espionage is not a resolvable mission with a success roll -- see
  // MISSION_BASE_SUCCESS's comment. This function's parameter stays the full
  // SpyMissionType since real callers pass mission-type variables generically, but every
  // one of them draws from getAvailableMissions(), which excludes counter_espionage, so
  // this branch is never actually reached at runtime. 0 documents "not applicable"
  // explicitly rather than silently falling back to a fabricated number.
  if (missionType === 'counter_espionage') return 0;
  const base = MISSION_BASE_SUCCESS[missionType];
  const safeXp = Number.isFinite(spyExperience) ? Math.max(0, spyExperience) : 0;
  const safeCi = Number.isFinite(counterIntel) ? Math.max(0, counterIntel) : 0;
  const safeDelta = Number.isFinite(modifierDelta) ? modifierDelta : 0;
  const expBonus = safeXp * 0.003;     // +0.3% per XP point, max +30%
  const ciPenalty = safeCi * 0.004;      // -0.4% per CI point, max -40%

  let promotionBonus = 0;
  if (promotion === 'infiltrator' && INFILTRATOR_MISSIONS.has(missionType)) {
    promotionBonus = 0.10;
  } else if (promotion === 'handler' && HANDLER_MISSIONS.has(missionType)) {
    promotionBonus = 0.10;
  } else if (promotion === 'sentinel') {
    promotionBonus = 0.05;
  }

  return clamp(base + expBonus + promotionBonus - ciPenalty + safeDelta, ESPIONAGE_SUCCESS_CHANCE_MIN, ESPIONAGE_SUCCESS_CHANCE_MAX);
}

export interface EspionageModifierBreakdownPart {
  label: string;
  delta: number;
}

export interface EspionageModifierBreakdown {
  missionSuccessDelta: number;
  detectionDelta: number;
  parts: EspionageModifierBreakdownPart[];
}

// Offense rows apply when the acting civ owns the source; defense rows apply when the
// target civ owns the source. National-project rows fade-scale like other NP effects
// (see getActiveNationalProjectsForCiv / getNationalProjectMultiplier).
/**
 * Required, named roles for a modifier query (#1022). Three bare `string`s
 * passed positionally could be transposed silently, which inverts every
 * offense row against every defense row and misreports the odds.
 */
export interface EspionageModifierQuery {
  /** The civ performing the mission. */
  actingCivId: string;
  /** The civ the mission is aimed at. */
  targetCivId: string;
  /** The target city the mission is scoped to. */
  targetCityId: string;
  /**
   * The mission being resolved or previewed (#1335). Required so a mission-scoped
   * modifier row can never be silently skipped by a caller that forgot it — the same
   * named-role discipline as #1022.
   */
  missionType: SpyMissionType;
}

export function getEspionageModifierBreakdown(
  state: GameState,
  query: EspionageModifierQuery,
): EspionageModifierBreakdown {
  const { actingCivId, targetCivId, targetCityId, missionType } = query;
  const actingCiv = state.civilizations[actingCivId];
  const targetCiv = state.civilizations[targetCivId];
  const actingTechs = actingCiv && !actingCiv.isEliminated ? actingCiv.techState.completed : [];
  const targetTechs = targetCiv && !targetCiv.isEliminated ? targetCiv.techState.completed : [];
  const rawCity = state.cities[targetCityId];
  const targetCity = targetCiv && !targetCiv.isEliminated && rawCity?.owner === targetCivId ? rawCity : undefined;
  const targetIsCapital = Boolean(targetCity) && getCapitalCityId(state, targetCivId) === targetCityId;
  const activeActingNationalProjects = actingCiv && !actingCiv.isEliminated
    ? getActiveNationalProjectsForCiv(state, actingCivId)
    : [];

  let missionSuccessDelta = 0;
  let detectionDelta = 0;
  const parts: EspionageModifierBreakdownPart[] = [];

  for (const row of ESPIONAGE_MODIFIERS) {
    if (row.condition === 'targetIsCapital' && !targetIsCapital) continue;
    if (row.missions && !row.missions.includes(missionType)) continue;

    let active = false;
    let scaledDelta = row.delta;

    if (row.side === 'offense') {
      if (row.source.kind === 'tech') {
        active = actingTechs.includes(row.source.id);
      } else if (row.source.kind === 'nationalProject') {
        const project = activeActingNationalProjects.find(p => p.id === row.source.id);
        if (project) {
          active = true;
          scaledDelta = row.delta * project.fadeMultiplier;
        }
      }
    } else {
      if (row.source.kind === 'tech') {
        active = targetTechs.includes(row.source.id);
      } else if (row.source.kind === 'building') {
        active = targetCity?.buildings.includes(row.source.id) ?? false;
      }
    }

    if (!active) continue;
    if (row.effect === 'missionSuccess') missionSuccessDelta += scaledDelta;
    else detectionDelta += scaledDelta;
    parts.push({ label: row.label, delta: scaledDelta });
  }

  return { missionSuccessDelta, detectionDelta, parts };
}

export function getInfiltrationSuccessChance(
  unitType: UnitType,
  experience: number,
  cityCI: number,
): number {
  const base = INFILTRATION_BASE[unitType] ?? 0.50;
  const safeXp = Number.isFinite(experience) ? Math.max(0, experience) : 0;
  const safeCi = Number.isFinite(cityCI) ? Math.max(0, cityCI) : 0;
  return Math.max(0.10, Math.min(0.90, base + safeXp * 0.003 - safeCi * 0.004));
}
