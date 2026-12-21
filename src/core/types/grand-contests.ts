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
  | { readonly kind: 'food'; readonly amount: number }
  | { readonly kind: 'production'; readonly amount: number }
  | { readonly kind: 'happiness'; readonly amount: number }
  | { readonly kind: 'unit-xp'; readonly amount: number };

export type GrandContestEffectKind = GrandContestEffect['kind'];

export interface GrandContestEntrant {
  readonly civId: string;
  /** Fixed when the civ enrols; never changes during an edition, so a civ's bar only ever goes up. */
  readonly wealth: number;
  readonly donated: number;
  readonly joinedTurn: number;
  readonly lastDonationTurn: number | null;
}

export interface GrandContestStanding {
  readonly share: number;
  readonly medal: GrandContestMedal | null;
}

export interface ActiveGrandContest {
  /** `${contestId}#${edition}` */
  readonly id: string;
  readonly contestId: GrandContestId;
  readonly edition: number;
  readonly openedTurn: number;
  readonly closesAfterTurn: number;
  readonly entrants: Readonly<Record<string, GrandContestEntrant>>;
  /** The round-end snapshot: the only view of a rival's standing any player or AI gets. */
  readonly published: Readonly<Record<string, GrandContestStanding>>;
}

export interface GrandContestAward {
  readonly contestId: GrandContestId;
  readonly edition: number;
  readonly civId: string;
  readonly medal: GrandContestMedal | null;
  readonly champion: boolean;
  readonly awardedTurn: number;
  /** Full strength before this turn, half after. Only ever moves later. */
  readonly halfwayTurn: number;
  /** The champion's capital at award time; the trophy stands there. */
  readonly landmarkCityId?: string;
}

export interface GrandContestState {
  /** At most one entry. */
  readonly active: Readonly<Record<string, ActiveGrandContest>>;
  readonly history: Readonly<Partial<Record<GrandContestId, { readonly lastEdition: number; readonly lastClosedTurn: number }>>>;
  readonly awards: readonly GrandContestAward[];
  readonly nextOpenAfterTurn: number;
}
