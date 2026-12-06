// AI Legacy Victory pursuit affinities and Stage-2 rival counterplay (#1125).
// Consumes the observer-safe Legacy Hub projection so AI never cheats across fog of war.
import { LEGACY_PATH_IDS, type LegacyPathId } from '@/core/types/legacy-victory';
import { projectLegacyVictoryHubForViewer } from '@/systems/legacy-victory-presentation';
import { getCivDefinition } from '@/systems/civ-definitions';

type GameState = Parameters<typeof projectLegacyVictoryHubForViewer>[0];
type PersonalityTraits = NonNullable<ReturnType<typeof getCivDefinition>>['personality'];

export interface AILegacyPlan {
  readonly preferredPath: LegacyPathId;
  readonly pathScores: Readonly<Record<LegacyPathId, number>>;
  /** Known rivals who have reached Stage 2+ on a Legacy path. */
  readonly stage2Threats: readonly { civId: string; pathId: LegacyPathId }[];
}

export function getPersonalityLegacyAffinities(
  personality: PersonalityTraits,
): Record<LegacyPathId, number> {
  const traits = new Set(personality.traits);
  const economic = 1.0 + (traits.has('trader') ? 0.6 : 0) + (traits.has('expansionist') ? 0.2 : 0);
  let cultural = 1.0 + (traits.has('diplomatic') ? 0.25 : 0) + (1 - personality.warLikelihood) * 0.4;
  let diplomatic = 1.0 + (traits.has('diplomatic') ? 0.65 : 0) + personality.diplomacyFocus * 0.4;

  if (traits.has('aggressive')) {
    diplomatic *= 0.5;
    cultural *= 0.8;
  }

  return { economic, cultural, diplomatic };
}

export function evaluateAILegacyPlan(
  state: GameState,
  civId: string,
  personalityOverride?: PersonalityTraits,
): AILegacyPlan | null {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return null;

  const personality: PersonalityTraits = personalityOverride
    ?? getCivDefinition(civ.civType)?.personality
    ?? { traits: [], warLikelihood: 0.3, expansionDrive: 0.5, diplomacyFocus: 0.5 };
  const affinities = getPersonalityLegacyAffinities(personality);
  const hub = projectLegacyVictoryHubForViewer(state, civId);

  const progressByPath: Record<LegacyPathId, number> = {
    economic: 0,
    cultural: 0,
    diplomatic: 0,
  };
  const stage2Threats: Array<{ civId: string; pathId: LegacyPathId }> = [];

  for (const card of hub.legacyPaths) {
    progressByPath[card.pathId] = (card.liveStage + card.nextStageProgress) / 3;
    for (const rival of card.knownRivalContenders) {
      stage2Threats.push({ civId: rival.civId, pathId: card.pathId });
    }
  }

  const pathScores: Record<LegacyPathId, number> = {
    economic: affinities.economic * (1 + progressByPath.economic * 2),
    cultural: affinities.cultural * (1 + progressByPath.cultural * 2),
    diplomatic: affinities.diplomatic * (1 + progressByPath.diplomatic * 2),
  };

  let preferredPath: LegacyPathId = 'economic';
  for (const pathId of LEGACY_PATH_IDS) {
    if (pathScores[pathId] > pathScores[preferredPath]) {
      preferredPath = pathId;
    }
  }

  return {
    preferredPath,
    pathScores,
    stage2Threats,
  };
}

/**
 * Production weight multiplier nudging AI cities toward their preferred Legacy path
 * (e.g., markets/harbors/banks for Economic; Legendary Wonders for Cultural).
 */
export function getAILegacyProductionMultiplier(
  plan: AILegacyPlan | null,
  itemId: string,
): number {
  if (!plan) return 1;
  if (plan.preferredPath === 'economic') {
    if (
      itemId === 'marketplace'
      || itemId === 'harbor'
      || itemId === 'bank'
      || itemId === 'stock_exchange'
      || itemId === 'caravanserai'
    ) {
      return 1.35;
    }
  }
  if (plan.preferredPath === 'cultural' && itemId.startsWith('legendary:')) {
    return 1.35;
  }
  return 1;
}
