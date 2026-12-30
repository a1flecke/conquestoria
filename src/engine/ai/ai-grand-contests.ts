import { requireIndex } from '@/kernel/record-entry';
// #1693 Grand Contests: how an AI civilization gives gold to the open contest.
import type { EventBus } from '@/kernel/event-bus';
import type { GrandContestEntrant } from '@/core/types/grand-contests';
import { resolveCivDefinition } from '@/domain/civs';
import { hasMetCivilization } from '@/domain/visibility';
import { dispatchEngineEmpireAction } from '@/engine/commands';
import { getOpenGrandContest } from '@/systems/grand-contest-actions';
import { GRAND_CONTEST_RULES, isGrandContestsEnabled } from '@/domain/cities';
import { getContestShare, getGoldToReachShare, getMedalForShare } from '@/systems/grand-contest-scoring';
import { openGoldBudget } from './ai-gold-budget';

type GameState = Parameters<typeof getOpenGrandContest>[0];

/** A beaten published leader is beaten by this much share, so a tie never counts as taking the champion's place. */
const CHAMPION_MARGIN = 0.01;
const MEDALS_LOW_TO_HIGH = ['bronze', 'silver', 'gold'] as const;

/** True when the civ has at least one owned city and every owned city has finished building (converting output). */
function hasFinishedCityBuilding(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ) return false;
  let ownedCount = 0;
  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId) continue;
    ownedCount += 1;
    if (city.productionQueue.length > 0 || city.idleProduction == null) return false;
  }
  return ownedCount > 0;
}

/**
 * The medal share a civilization's personality aims for: traders and diplomats want gold, warlords settle for bronze.
 * #2276: once every owned city has finished building and is converting production, even a warlord has no remaining
 * city-construction sink for surplus gold and competes for gold medals (empire-wide yields and unit XP).
 */
function ambitionShare(state: GameState, civId: string): number {
  const shares = GRAND_CONTEST_RULES.medalShares;
  if (hasFinishedCityBuilding(state, civId)) return shares.gold;
  const civType = state.civilizations[civId]?.civType ?? 'generic';
  const traits = new Set(resolveCivDefinition(state, civType)?.personality.traits ?? []);
  if (traits.has('trader') || traits.has('diplomatic')) return shares.gold;
  if (traits.has('aggressive')) return shares.bronze;
  return shares.silver;
}

/** The exact gift for the highest medal above the one it holds that `spare` can buy, or 0 when none is in reach. */
function bestMedalGiftWithin(entrant: GrandContestEntrant, spare: number): number {
  const held = getMedalForShare(getContestShare(entrant));
  const heldRank = held ? MEDALS_LOW_TO_HIGH.indexOf(held) : -1;
  for (let rank = MEDALS_LOW_TO_HIGH.length - 1; rank > heldRank; rank -= 1) {
    const need = getGoldToReachShare(entrant, GRAND_CONTEST_RULES.medalShares[requireIndex(MEDALS_LOW_TO_HIGH, rank)]);
    if (need > 0 && need <= spare) return need;
  }
  return 0;
}

/**
 * Gives this round's gift, if any. Deterministic and the same on every difficulty. The civ reads its rivals only
 * through the published standings of civs it has met (what a player's panel shows), never their live gifts, and the
 * gold moves only through `donateToContest`, the action a human player uses.
 */
export function applyAIGrandContestDonations(state: GameState, civId: string, bus: EventBus): GameState {
  if (!isGrandContestsEnabled(state.settings)) return state;
  const contest = getOpenGrandContest(state);
  const entrant = contest?.entrants[civId];
  if (!contest || !entrant) return state;

  const spare = openGoldBudget(civId).spare(state, 'contest');
  if (spare <= 0) return state;

  let target = ambitionShare(state, civId);
  // Only rivals it has met, the rows a player's own contest panel shows.
  const leader = Math.max(0, ...Object.entries(contest.published)
    .filter(([otherId]) => otherId !== civId && hasMetCivilization(state, civId, otherId))
    .map(([, standing]) => standing.share));
  const chase = Math.min(1, leader + CHAMPION_MARGIN);
  if (chase > target && getGoldToReachShare(entrant, chase) <= spare) target = chase;

  const need = getGoldToReachShare(entrant, target);
  const gift = need <= spare ? need : bestMedalGiftWithin(entrant, spare);
  if (gift <= 0) return state;

  const result = dispatchEngineEmpireAction(state, {
    actor: { kind: state.civilizations[civId]?.isHuman ? 'automation' : 'ai', civId },
    action: { kind: 'donate-grand-contest', amount: gift },
    bus,
  });
  if (!result.ok) return state;
  return result.state;
}
