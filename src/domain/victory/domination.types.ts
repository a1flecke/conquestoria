export type DominationDisposition = 'eliminated' | 'independent' | 'vassal' | 'provisional';

export interface DominationActorFact {
  civId: string;
  disposition: DominationDisposition;
  overlordId: string | null;
}

export interface DominationProgress {
  contenderId: string;
  eligible: boolean;
  ineligibleReason: 'not-living-major' | 'vassal' | 'provisional' | 'noncompetitive' | null;
  rivalCount: number;
  securedRivalCount: number;
  eliminatedRivalIds: string[];
  directVassalIds: string[];
  unresolvedRivalIds: string[];
  independentRivalIds: string[];
  provisionalCivIds: string[];
  conditionMet: boolean;
}

export interface DominationDefeatFact {
  readonly civId: string;
  readonly civName: string;
  readonly observedTurn: number;
  readonly defeatedById: string | null;
  readonly source: 'participant' | 'witness';
}

export interface DominationPoliticalReport {
  readonly contenderId: string;
  readonly observedTurn: number;
  readonly contenderRole: 'independent' | 'vassal' | 'provisional' | 'unknown';
  readonly directVassalIds: readonly string[];
  readonly defeatedCivIds: readonly string[];
}

export interface DominationObserverIntel {
  readonly defeatsByCivId: Readonly<Record<string, DominationDefeatFact>>;
  readonly reportsByContenderId: Readonly<Record<string, DominationPoliticalReport>>;
}

export type DominationIntelState = Readonly<Record<string, DominationObserverIntel>>;

export interface DominationKnownActorFact {
  civId: string;
  civName: string;
  disposition: DominationDisposition | 'unknown';
  overlordId: string | null;
  observedTurn: number | null;
  evidence: 'own' | 'defeat' | 'observation' | 'report' | 'unconfirmed';
}

export interface DominationKnowledge {
  observerId: string;
  turn: number;
  ownRole: DominationDisposition;
  ownOverlordId: string | null;
  knownActorFacts: DominationKnownActorFact[];
  ownDirectVassalIds: string[];
  ownEarnedDefeatIds: string[];
  knownCivIds: string[];
  reports: DominationPoliticalReport[];
  unconfirmedKnownCivIds: string[];
}

export interface DominationPanelRow {
  civId: string;
  civName: string;
  evidence: 'current' | 'reported' | 'unknown';
  reportTurn: number | null;
  text: string;
  warning: boolean;
}

export type DominationPanelGuidance =
  | { kind: 'text'; text: string }
  | { kind: 'diplomacy'; text: string }
  | { kind: 'owned-city'; text: string; cityId: string }
  | { kind: 'espionage'; text: string };

export interface DominationPanelModel {
  viewerId: string;
  ruleText: string;
  ownStatusText: string;
  ownVassalCount: number;
  ownEarnedDefeatCount: number;
  rows: DominationPanelRow[];
  uncertaintyText: string;
  guidance: DominationPanelGuidance;
}
