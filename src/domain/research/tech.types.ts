import type { UnitType } from '@/core/types/unit-type';

export type TechTrack =
  | 'military' | 'economy' | 'science' | 'civics' | 'exploration'
  | 'agriculture' | 'medicine' | 'philosophy' | 'arts' | 'maritime'
  | 'metallurgy' | 'construction' | 'communication' | 'espionage' | 'spirituality';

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
