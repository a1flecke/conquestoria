import { requireIndex } from '@/kernel/record-entry';
// #1693 Grand Contests: what one seat is shown. Validation reads the whole state; this projection does not.
import { sanitizeHexColor } from '@/kernel/html-safety';
import type { GrandContestEffect, GrandContestId, GrandContestMedal } from '@/core/types/grand-contests';
import { getVisibility, hasMetCivilization } from '@/domain/visibility';
import type { LegendaryLandmarkFamily } from './legendary-wonder-landmark-types';
import { canDonateToContest, getOpenGrandContest, type DonateWarning } from './grand-contest-actions';
import { GRAND_CONTEST_DEFINITIONS, GRAND_CONTEST_RULES } from './grand-contest-definitions';
import { getGrandContestEligibility } from './grand-contest-eligibility';
import { isGrandContestsEnabled } from './grand-contests-flag';
import { getActiveGrandContestPrizes } from './grand-contest-prizes';
import { getContestShare, getGoldToReachShare, getMedalForShare } from './grand-contest-scoring';
import { TECH_TREE } from '@/domain/research';

type GameState = Parameters<typeof canDonateToContest>[0];

export interface GrandContestRowView {
  /** Only civilizations the viewer has met have a row. */
  civId: string;
  name: string;
  color: string | null;
  isViewer: boolean;
  share: number;
  medal: GrandContestMedal | null;
  /** The gold given, for the viewer's own row only. */
  donated: number | null;
}

export type GrandContestViewerStatus =
  | { kind: 'entrant'; options: Array<{ label: string; amount: number; warnings: DonateWarning[] }> }
  | { kind: 'joins-at-turn-end' }
  | { kind: 'locked'; reasonText: string };

export interface GrandContestPanelView {
  contestName: string;
  icon: string;
  editionLabel: string;
  tagline: string;
  turnsLeft: number;
  prizes: { bronze: string; silver: string; gold: string; champion: string };
  /** The viewer's own row first (live), then every other entrant in published order. */
  rows: GrandContestRowView[];
  viewerStatus: GrandContestViewerStatus;
}

export interface GrandContestMedalCaseEntry {
  contestName: string;
  editionLabel: string;
  medal: GrandContestMedal | null;
  champion: boolean;
  turn: number;
}

const MEDALS_LOW_TO_HIGH = ['bronze', 'silver', 'gold'] as const satisfies readonly GrandContestMedal[];
const MEDAL_LABEL: Record<GrandContestMedal, string> = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold' };

/** Prize text, generated from the effect so it can never disagree with what the prize does. */
export function describeGrandContestEffect(effect: GrandContestEffect): string {
  switch (effect.kind) {
    case 'food': return `+${effect.amount} food in every city`;
    case 'production': return `+${effect.amount} production in every city`;
    case 'happiness': return `+${effect.amount} happiness`;
    case 'unit-xp': return `New combat units start with +${effect.amount} experience`;
  }
}

/**
 * #2045: one line per Grand Contest prize `civId` holds now, for its own city panel: what it gives and how long. A
 * prize is full strength until its halfway turn, then half, and ends when the next edition of its contest opens.
 * Empty while contests are off, as the prizes then give nothing.
 */
export function describeActiveGrandContestPrizes(state: GameState, civId: string): string[] {
  if (!isGrandContestsEnabled(state.settings) || state.civilizations[civId]?.isEliminated) return [];
  return getActiveGrandContestPrizes(state, civId).map(prize => {
    const def = GRAND_CONTEST_DEFINITIONS[prize.award.contestId];
    const tier = prize.source === 'champion' || !prize.award.medal ? 'Champion' : `${MEDAL_LABEL[prize.award.medal]} medal`;
    const lasts = prize.strength === 1
      ? `Full strength until turn ${prize.award.halfwayTurn}, then half.`
      : `Half strength until the next ${def.name} opens.`;
    return `${def.icon} ${def.name}, ${tier}: ${describeGrandContestEffect(prize.effect)}. ${lasts}`;
  });
}

export function formatEditionLabel(edition: number): string {
  const lastTwo = edition % 100;
  const last = edition % 10;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? 'th' : last === 1 ? 'st' : last === 2 ? 'nd' : last === 3 ? 'rd' : 'th';
  return `${edition}${suffix} edition`;
}

/**
 * A rival's row, or null for a civ the viewer has not met: an anonymous row would still reveal that it exists, so it
 * has none (the viewer-safety contract, as in the world-race panel's known rivals).
 */
function rowFor(state: GameState, viewerId: string, civId: string, share: number, medal: GrandContestMedal | null): GrandContestRowView | null {
  const civ = state.civilizations[civId];
  if (!civ || !hasMetCivilization(state, viewerId, civId)) return null;
  return { civId, name: civ.name, color: sanitizeHexColor(civ.color), isViewer: false, share, medal, donated: null };
}

function viewerStatusFor(state: GameState, viewerId: string): GrandContestViewerStatus {
  const contest = getOpenGrandContest(state)!;
  const viewer = state.civilizations[viewerId];
  const live = !viewer?.isEliminated ? contest.entrants[viewerId] : undefined;
  if (live) {
    const share = getContestShare(live);
    const held = getMedalForShare(share);
    const heldRank = held ? MEDALS_LOW_TO_HIGH.indexOf(held) : -1;
    const options = MEDALS_LOW_TO_HIGH.slice(heldRank + 1).flatMap(medal => {
      const amount = getGoldToReachShare(live, GRAND_CONTEST_RULES.medalShares[medal]);
      const check = canDonateToContest(state, viewerId, amount);
      return check.ok ? [{ label: `Reach ${MEDAL_LABEL[medal]}: ${amount} gold`, amount, warnings: check.warnings }] : [];
    });
    return { kind: 'entrant', options };
  }
  const eligibility = getGrandContestEligibility(state, viewerId, contest.contestId);
  if (eligibility.eligible) return { kind: 'joins-at-turn-end' };
  if (eligibility.reason === 'missing-tech') {
    const techName = TECH_TREE.find(tech => tech.id === eligibility.techId)?.name ?? eligibility.techId;
    return { kind: 'locked', reasonText: `Unlocks with ${techName}` };
  }
  if (eligibility.reason === 'below-era') return { kind: 'locked', reasonText: `Unlocks in Era ${eligibility.minEra}` };
  return { kind: 'locked', reasonText: 'Your civilization can no longer compete' };
}

/**
 * The open contest as `viewerId` sees it, or null when contests are off or none is open. The viewer's own row reads
 * its live entrant (its gold is its own); every other row reads `published`, the standing announced at the last round
 * end, so a rival's gift this round is never shown early.
 */
export function buildGrandContestPanelView(state: GameState, viewerId: string): GrandContestPanelView | null {
  if (!isGrandContestsEnabled(state.settings)) return null;
  const contest = getOpenGrandContest(state);
  if (!contest) return null;
  const def = GRAND_CONTEST_DEFINITIONS[contest.contestId];

  const rows: GrandContestRowView[] = [];
  const live = contest.entrants[viewerId];
  const viewer = state.civilizations[viewerId];
  if (live && viewer && !viewer.isEliminated) {
    const share = getContestShare(live);
    rows.push({
      civId: viewerId, name: viewer.name, color: sanitizeHexColor(viewer.color), isViewer: true,
      share, medal: getMedalForShare(share), donated: live.donated,
    });
  }
  for (const [civId, standing] of Object.entries(contest.published)) {
    if (civId === viewerId) continue;
    const row = rowFor(state, viewerId, civId, standing.share, standing.medal);
    if (row) rows.push(row);
  }

  const medalPrize = (index: 0 | 1 | 2) => describeGrandContestEffect({ kind: def.medalEffectKind, amount: def.medalAmounts[index] });
  return {
    contestName: def.name,
    icon: def.icon,
    editionLabel: formatEditionLabel(contest.edition),
    tagline: def.tagline,
    turnsLeft: Number.isFinite(contest.closesAfterTurn) && Number.isFinite(state.turn)
      ? Math.max(0, contest.closesAfterTurn - state.turn)
      : 0,
    prizes: { bronze: medalPrize(0), silver: medalPrize(1), gold: medalPrize(2), champion: describeGrandContestEffect(def.championEffect) },
    rows,
    viewerStatus: viewerStatusFor(state, viewerId),
  };
}

/** Every award the viewer has won, newest first. Awards are a chronicle: they stay after their prize fades. */
export function buildGrandContestMedalCase(state: GameState, viewerId: string): GrandContestMedalCaseEntry[] {
  return (state.grandContests?.awards ?? [])
    .filter(award => award.civId === viewerId)
    .map(award => ({
      contestName: GRAND_CONTEST_DEFINITIONS[award.contestId].name,
      editionLabel: formatEditionLabel(award.edition),
      medal: award.medal,
      champion: award.champion,
      turn: award.awardedTurn,
    }))
    .sort((a, b) =>
      (Number.isFinite(b.turn) ? b.turn : -Infinity) - (Number.isFinite(a.turn) ? a.turn : -Infinity)
      || a.contestName.localeCompare(b.contestName)
      || a.editionLabel.localeCompare(b.editionLabel));
}

export interface GrandContestBadgeView {
  icon: string;
  contestName: string;
  turnsLeft: number;
}

/** The HUD badge: shown only while contests are on and one is open. An open contest is world news, the same for every seat. */
export function getGrandContestBadge(state: GameState): GrandContestBadgeView | null {
  if (!isGrandContestsEnabled(state.settings)) return null;
  const contest = getOpenGrandContest(state);
  if (!contest) return null;
  const def = GRAND_CONTEST_DEFINITIONS[contest.contestId];
  const turnsLeft = Number.isFinite(contest.closesAfterTurn) && Number.isFinite(state.turn)
    ? Math.max(0, contest.closesAfterTurn - state.turn)
    : 0;
  return { icon: def.icon, contestName: def.name, turnsLeft };
}

type ContestClosedEvent = { contestId: GrandContestId; results: Array<{ civId: string; medal: GrandContestMedal | null; champion: boolean; landmarkCityId?: string }> };

/**
 * What a closing contest tells one seat: its own champion title or medal, otherwise who won (named only if met). The
 * single source of this copy, shared by the notification and the ceremony.
 */
export function describeGrandContestResultForViewer(
  state: GameState,
  event: ContestClosedEvent,
  viewerId: string,
): { message: string; type: 'success' | 'info' } {
  const name = GRAND_CONTEST_DEFINITIONS[event.contestId].name;
  const own = event.results.find(r => r.civId === viewerId);
  if (own?.champion) {
    const city = own.landmarkCityId ? state.cities[own.landmarkCityId] : undefined;
    return { type: 'success', message: city ? `You won the ${name}! A trophy now stands in ${city.name}.` : `You won the ${name}!` };
  }
  if (own?.medal) return { type: 'success', message: `You earned ${MEDAL_LABEL[own.medal]} in the ${name}.` };
  const champion = event.results.find(r => r.champion);
  if (!champion) return { type: 'info', message: `The ${name} ended without a champion.` };
  const championName = hasMetCivilization(state, viewerId, champion.civId)
    ? state.civilizations[champion.civId]?.name
    : undefined;
  return {
    type: 'info',
    message: championName ? `${championName} won the ${name}.` : `A civilization you have not yet met won the ${name}.`,
  };
}

/** #1693: the ceremony card for a seat that won a medal or the championship in a closing contest. */
export interface GrandContestMedalMomentItem {
  civId: string;
  contestId: GrandContestId;
  edition: number;
  contestName: string;
  icon: string;
  champion: boolean;
  headline: string;
  /** What the seat now has, generated from the prize effects. */
  prizeLines: string[];
}

/**
 * The moment for the seat on screen (`state.currentPlayer`), only if it is human and won something. Other seats'
 * results reach them as notifications; a queued moment never crosses a hot-seat handoff (`clearForHandoff`).
 */
export function buildGrandContestMedalMomentItem(state: GameState, event: ContestClosedEvent & { edition: number }): GrandContestMedalMomentItem | null {
  const viewerId = state.currentPlayer;
  if (!state.civilizations[viewerId]?.isHuman) return null;
  const own = event.results.find(r => r.civId === viewerId);
  if (!own || (!own.medal && !own.champion)) return null;
  const def = GRAND_CONTEST_DEFINITIONS[event.contestId];
  const prizeLines: string[] = [];
  if (own.medal) {
    const tier = MEDALS_LOW_TO_HIGH.indexOf(own.medal);
    prizeLines.push(describeGrandContestEffect({ kind: def.medalEffectKind, amount: requireIndex(def.medalAmounts, tier) }));
  }
  if (own.champion) prizeLines.push(describeGrandContestEffect(def.championEffect));
  return {
    civId: viewerId, contestId: event.contestId, edition: event.edition, contestName: def.name, icon: def.icon,
    champion: own.champion, headline: describeGrandContestResultForViewer(state, event, viewerId).message, prizeLines,
  };
}

export interface GrandContestTrophyMapEntry {
  cityId: string;
  coord: { q: number; r: number };
  family: LegendaryLandmarkFamily;
  label: string;
}

/** The landmark art each contest's trophy uses. */
export const GRAND_CONTEST_TROPHY_FAMILIES: Readonly<Record<GrandContestId, LegendaryLandmarkFamily>> = {
  'grand-exhibition': 'hall',
  'harvest-fair': 'garden',
  'festival-of-flight': 'spire',
  'polar-expedition': 'gateway',
  'bazaar-gala': 'exchange',
  'space-showcase': 'observatory',
  'digital-expo': 'network',
  'robot-games': 'laboratory',
  'mars-gala': 'signal',
};

/**
 * #1693: a champion's trophy, standing in the city that was its capital when it won. The trophy belongs to the city, so
 * it stays through a capture, and goes only if the city is destroyed. Shown on any city the viewer has explored (a
 * trophy is a public monument), oldest first.
 */
export function getGrandContestTrophyMapEntries(state: GameState, viewerId: string): GrandContestTrophyMapEntry[] {
  const visibility = state.civilizations[viewerId]?.visibility;
  if (!visibility) return [];
  const entries: GrandContestTrophyMapEntry[] = [];
  for (const award of state.grandContests?.awards ?? []) {
    if (!award.champion || !award.landmarkCityId) continue;
    const city = state.cities[award.landmarkCityId];
    if (!city || getVisibility(visibility, city.position) === 'unexplored') continue;
    const def = GRAND_CONTEST_DEFINITIONS[award.contestId];
    entries.push({
      cityId: city.id, coord: { ...city.position }, family: GRAND_CONTEST_TROPHY_FAMILIES[award.contestId],
      label: `${def.name}, ${formatEditionLabel(award.edition)}`,
    });
  }
  return entries;
}
