// Grand Contests (#1693): repeating world contests that give late-game gold a use. Every persisted contest shape lives
// here. Leaf: no runtime imports.

export type GrandContestId =
  | 'grand-exhibition'
  | 'harvest-fair'
  | 'festival-of-flight'
  | 'polar-expedition'
  | 'bazaar-gala'
  | 'space-showcase'
  | 'digital-expo'
  | 'robot-games'
  | 'mars-gala';

export type GrandContestMedal = 'bronze' | 'silver' | 'gold';

/**
 * A prize effect. Food and production are per city (the national-project civ-yield semantics); happiness is
 * empire-wide; unit XP is experience on newly completed combat units. Gold and science are deliberately absent: a
 * gold prize feeds the hoard and science is worthless to the fully-teched civs that hoard.
 */
export type GrandContestEffect =
  | { kind: 'food'; amount: number }
  | { kind: 'production'; amount: number }
  | { kind: 'happiness'; amount: number }
  | { kind: 'unit-xp'; amount: number };

export type GrandContestEffectKind = GrandContestEffect['kind'];

export interface GrandContestEntrant {
  civId: string;
  /** Fixed when the civ enrols; never changes during an edition, so a civ's bar only ever goes up. */
  wealth: number;
  donated: number;
  joinedTurn: number;
  lastDonationTurn: number | null;
}

export interface GrandContestStanding {
  share: number;
  medal: GrandContestMedal | null;
}

export interface ActiveGrandContest {
  /** `${contestId}#${edition}` */
  id: string;
  contestId: GrandContestId;
  edition: number;
  openedTurn: number;
  closesAfterTurn: number;
  entrants: Record<string, GrandContestEntrant>;
  /** The round-end snapshot: the only view of a rival's standing any player or AI gets. */
  published: Record<string, GrandContestStanding>;
}

export interface GrandContestAward {
  contestId: GrandContestId;
  edition: number;
  civId: string;
  medal: GrandContestMedal | null;
  champion: boolean;
  awardedTurn: number;
  /** Full strength before this turn, half after. Only ever moves later. */
  halfwayTurn: number;
  /** The champion's capital at award time; the trophy stands there. */
  landmarkCityId?: string;
}

export interface GrandContestState {
  /** At most one entry. */
  active: Record<string, ActiveGrandContest>;
  history: Partial<Record<GrandContestId, { lastEdition: number; lastClosedTurn: number }>>;
  awards: GrandContestAward[];
  nextOpenAfterTurn: number;
}
