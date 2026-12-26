// Declarative definitions and map-scaled thresholds for the 3 Legacy Victory paths (#1125).
import type { LegacyPathId } from '@/core/types/legacy-victory';
import { clamp } from '@/kernel/compare';

export type LegacyActionRoute = 'trade' | 'wonders' | 'diplomacy' | 'city';

export interface LegacyStageMetadata {
  readonly stage: 1 | 2 | 3;
  readonly name: string;
  readonly rewardTitle: string;
  readonly rewardSummary: string;
}

export interface LegacyPathDefinition {
  readonly id: LegacyPathId;
  readonly title: string;
  readonly icon: string;
  readonly tagline: string;
  readonly victoryRuleSummary: string;
  readonly actionLabel: string;
  readonly actionRoute: LegacyActionRoute;
  readonly stages: readonly [LegacyStageMetadata, LegacyStageMetadata, LegacyStageMetadata];
}

const LEGACY_PATH_DEFINITIONS: Readonly<Record<LegacyPathId, LegacyPathDefinition>> = {
  economic: {
    id: 'economic',
    title: 'Golden Trade Empire',
    icon: '🪙',
    tagline: 'Connect the world with booming trade routes, rich markets, and unstoppable wealth.',
    victoryRuleSummary: 'A Golden Trade Empire Victory is won by linking the world in active trade while sustaining unmatched commercial wealth.',
    actionLabel: 'Open Diplomacy & Trade',
    actionRoute: 'diplomacy',
    stages: [
      {
        stage: 1,
        name: 'Trade Hub',
        rewardTitle: 'Merchant Charter',
        rewardSummary: '+20% gold from active trade routes.',
      },
      {
        stage: 2,
        name: 'Commercial Power',
        rewardTitle: 'Guild Credit',
        rewardSummary: '+1 trade route capacity and +10% production in cities hosting a trade route.',
      },
      {
        stage: 3,
        name: 'Golden Trade Empire',
        rewardTitle: 'World Legacy',
        rewardSummary: 'Your commercial network defines the age and wins the campaign.',
      },
    ],
  },
  cultural: {
    id: 'cultural',
    title: 'Age of Wonders',
    icon: '🏛️',
    tagline: 'Build breathtaking Legendary Wonders, discover the world\'s marvels, and inspire thriving, happy cities.',
    victoryRuleSummary: 'An Age of Wonders Victory is won by constructing enduring Legendary Wonders across eras while leading a thriving, open civilization.',
    actionLabel: 'View City & Wonders',
    actionRoute: 'wonders',
    stages: [
      {
        stage: 1,
        name: 'Rising Renown',
        rewardTitle: 'Patronage',
        rewardSummary: '+15% production toward Legendary Wonders.',
      },
      {
        stage: 2,
        name: 'Beacon of Civilization',
        rewardTitle: 'Golden Aura',
        rewardSummary: '+15% city growth in stable cities.',
      },
      {
        stage: 3,
        name: 'Age of Wonders',
        rewardTitle: 'World Legacy',
        rewardSummary: 'Your wonders and culture inspire the entire world and win the campaign.',
      },
    ],
  },
  diplomatic: {
    id: 'diplomatic',
    title: 'World Accord',
    icon: '🕊️',
    tagline: 'Unite nations through lasting alliances, protect smaller kingdoms, and lead the world in peace.',
    victoryRuleSummary: 'A World Accord Victory is won by uniting major empires and minor kingdoms in lasting, trustworthy peace.',
    actionLabel: 'Open Diplomacy',
    actionRoute: 'diplomacy',
    stages: [
      {
        stage: 1,
        name: 'Trusted Envoy',
        rewardTitle: 'Diplomatic Prestige',
        rewardSummary: '+20% faster relationship gains with neighbors and minor kingdoms.',
      },
      {
        stage: 2,
        name: 'Guardian of Peace',
        rewardTitle: 'Accord Shield',
        rewardSummary: '+10% defensive strength when defending friendly territory.',
      },
      {
        stage: 3,
        name: 'World Accord',
        rewardTitle: 'World Legacy',
        rewardSummary: 'Your peaceful accord unites the world and wins the campaign.',
      },
    ],
  },
};

export interface LegacyThresholds {
  economic: {
    stage1Routes: number;
    stage1NetGold: number;
    stage2ForeignPartners: number;
    stage2NetGold: number;
    stage2Treasury: number;
    stage3ForeignPartners: number;
    stage3NetGold: number;
    stage3Treasury: number;
    stage3Cities: number;
  };
  cultural: {
    stage1Wonders: number;
    stage1NaturalWondersAlt: number;
    stage1Cities: number;
    stage2Wonders: number;
    stage2Eras: number;
    stage2PeacefulMajors: number;
    stage3Wonders: number;
    stage3Eras: number;
    stage3Cities: number;
    stage3AvgPop: number;
    stage3PeacefulMajors: number;
  };
  diplomatic: {
    stage1Partners: number;
    stage2MajorAllies: number;
    stage2MinorAlliesAlt: number;
    stage3MajorAllies: number;
    stage3MinorAllies: number;
  };
}

/**
 * Scales Legacy thresholds cleanly to the current campaign's living major and minor civ counts
 * so Duel, Small, Standard, and Large maps all match Domination's approximate mid-to-late
 * campaign difficulty (Eras 6-10).
 */
export function computeLegacyThresholds(
  livingOtherMajors: number,
  livingMinors: number,
): LegacyThresholds {
  const otherMajors = Math.max(1, livingOtherMajors);
  const totalMajors = otherMajors + 1;
  const extraMajors = Math.max(0, totalMajors - 2);

  const econStage3Partners = clamp(Math.ceil(otherMajors * 0.6), 1, otherMajors);
  const culturalStage3Wonders = totalMajors <= 3 ? 4 : totalMajors <= 5 ? 5 : 6;
  const culturalStage3PeacefulMajors = Math.max(1, Math.ceil(otherMajors * 0.5));
  const diploStage3MajorAllies = Math.max(1, Math.ceil(otherMajors * 0.6));
  const diploStage3MinorAllies = livingMinors === 0 ? 0 : Math.min(livingMinors, Math.max(1, Math.ceil(livingMinors * 0.5)));

  return {
    economic: {
      stage1Routes: 2,
      stage1NetGold: 30,
      stage2ForeignPartners: Math.min(otherMajors + livingMinors, 2),
      stage2NetGold: 100,
      stage2Treasury: 2000,
      stage3ForeignPartners: econStage3Partners,
      stage3NetGold: 180 + extraMajors * 25,
      stage3Treasury: 4000 + extraMajors * 500,
      stage3Cities: 4,
    },
    cultural: {
      stage1Wonders: 1,
      stage1NaturalWondersAlt: 2,
      stage1Cities: 3,
      stage2Wonders: 3,
      stage2Eras: 2,
      stage2PeacefulMajors: 1,
      stage3Wonders: culturalStage3Wonders,
      stage3Eras: 3,
      stage3Cities: 4,
      stage3AvgPop: 6,
      stage3PeacefulMajors: culturalStage3PeacefulMajors,
    },
    diplomatic: {
      stage1Partners: 1,
      stage2MajorAllies: Math.min(otherMajors, 2),
      stage2MinorAlliesAlt: Math.min(livingMinors, 2),
      stage3MajorAllies: diploStage3MajorAllies,
      stage3MinorAllies: diploStage3MinorAllies,
    },
  };
}

export function getLegacyPathDefinition(pathId: LegacyPathId): LegacyPathDefinition {
  return LEGACY_PATH_DEFINITIONS[pathId];
}
