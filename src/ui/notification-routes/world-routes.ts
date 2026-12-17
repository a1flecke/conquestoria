import { requireIndex } from '@/systems/record-entry';
// src/ui/notification-routes/world-routes.ts
// #1250: world-scale events — era advance, legendary wonders, world races, strategic warnings. Public
// ones name no civ; ones that name a civ anonymise it for a viewer who has not met them.
import type { GameEvents, GameState } from '@/core/types';
import { getLegendaryWonderNotification } from '@/ui/legendary-wonder-notifications';
import { presentStrategicWarning } from '@/ui/strategic-warning-presentation';
import type { WorldAge } from '@/systems/era-types';
import { hasMetCivilization } from '@/systems/discovery-system';
import { getWorldRaceDefinition } from '@/systems/world-race-definitions';
import { getLegacyPathDefinition } from '@/systems/legacy-victory-definitions';
import { GRAND_CONTEST_DEFINITIONS, GRAND_CONTEST_RULES } from '@/systems/grand-contest-definitions';
import { describeGrandContestResultForViewer, formatEditionLabel } from '@/systems/grand-contest-presentation';
import { deliverViewerWarning, type NotificationSink } from './notification-sink';
import type { LOSS_SFX } from '@/audio/sfx-catalog';

const WONDER_LOSS_CUE = 'wonder-lost' satisfies keyof typeof LOSS_SFX;

export function routeStrategicWarning(
  event: GameEvents['ai:strategic-warning'],
  sink: NotificationSink,
): void {
  deliverViewerWarning(sink, event.viewerId, presentStrategicWarning(event),
    event.playAudio ? 'ai:strategic-warning' : undefined);
}

type LegendaryWonderRoutingEvent =
  | { type: 'wonder:legendary-ready'; civId: string; cityId: string; wonderId: string }
  | { type: 'wonder:legendary-completed'; civId: string; cityId: string; wonderId: string; turnCompleted: number }
  | { type: 'wonder:legendary-lost'; civId: string; cityId: string; wonderId: string; goldRefund: number; transferableProduction: number }
  | { type: 'wonder:legendary-race-revealed'; observerId: string; civId: string; cityId: string; wonderId: string }
  | { type: 'wonder:legendary-availability'; recipientCivId: string; wonderId: string; status: GameEvents['wonder:legendary-availability']['status']; cityActions: GameEvents['wonder:legendary-availability']['cityActions'] };

// Routes legendary-wonder events. `legendary-completed` fans out across all civs
// (class-2 global event; the helper redacts the builder's name for civs that have
// not met the builder). The other three events target a single civ per the helper
// contract: builder for ready/lost, observer for race-revealed.
export function routeLegendaryWonder(
  state: GameState,
  event: LegendaryWonderRoutingEvent,
  sink: NotificationSink,
): void {
  if (event.type === 'wonder:legendary-availability') {
    const wonderName = getLegendaryWonderNotificationName(event.wonderId);
    const message = event.status === 'buildable'
      ? `${wonderName} is ready to build.`
      : `${wonderName} is now ${event.status.replace(/_/g, ' ')}.`;
    sink(event.recipientCivId, message, event.status === 'buildable' ? 'info' : 'warning', undefined, event.cityActions);
    return;
  }
  if (event.type === 'wonder:legendary-completed') {
    for (const civId of Object.keys(state.civilizations)) {
      const notification = getLegendaryWonderNotification(state, civId, event);
      if (notification) sink(civId, notification.message, notification.type);
    }
    return;
  }
  const target = event.type === 'wonder:legendary-race-revealed' ? event.observerId : event.civId;
  const notification = getLegendaryWonderNotification(state, target, event);
  if (!notification) return;
  if (event.type === 'wonder:legendary-lost') {
    sink(target, notification.message, notification.type, undefined, undefined, WONDER_LOSS_CUE);
    return;
  }
  sink(target, notification.message, notification.type);
}

/**
 * #497: a city-state became a major civilization. Only the majors that had discovered the city-state (the same list
 * the conversion used to record contact) are told; nobody else learns the new name from this event. The log entry is
 * the historical record. The graduate itself is told nothing: it has no player.
 */
export function routeMinorCivGraduated(
  state: GameState,
  event: GameEvents['minor-civ:graduated'],
  sink: NotificationSink,
): void {
  const civ = state.civilizations[event.civId];
  // A new graduate owns exactly the one city it came from; find it by owner rather than by roster position.
  const city = Object.values(state.cities).find(c => c.owner === event.civId);
  if (!civ || !city) return;
  for (const recipientId of event.discovererCivIds) {
    if (recipientId === event.civId || !state.civilizations[recipientId]) continue;
    sink(
      recipientId,
      `${civ.name}, a city-state you know, has grown into a full civilization. You can now treat with it in Diplomacy.`,
      'info',
      { kind: 'map', coord: city.position, label: civ.name },
    );
  }
}

function getLegendaryWonderNotificationName(wonderId: string): string {
  return wonderId.split('-').map(word => requireIndex(word, 0).toUpperCase() + word.slice(1)).join(' ');
}

// Era advancement is a world event, not attributable to whoever currentPlayer
// happens to be at emit time (#551) -- deliver to every human civ via the
// delivery contract, which handles hot-seat queueing and solo toasting itself.
export function routeEraAdvanced(
  era: WorldAge,
  humanCivIds: string[],
  sink: NotificationSink,
): void {
  for (const civId of humanCivIds) {
    sink(civId, `The world has entered Era ${era}!`, 'success');
    if (era === 2) {
      sink(
        civId,
        // #919 MR3: at Era-2 onset no civ has a happiness building yet — name only the
        // levers that actually exist now, plus the real Era-2 answer (Magistracy → Courthouse).
        `Era 2 begins — cities can now feel unrest. Overcrowding, distance from your capital, and war all add pressure. Garrison units, spend gold to appease, trade for luxuries, or research Magistracy to build Courthouses.`,
        'info',
      );
    }
  }
}

// #992 world races. 'unlocked' and 'launch-begun' are genuinely public --
// they name no civ, so every civ gets the identical message regardless of
// contact/discovery. 'completed' follows the SAME fan-out-and-anonymize
// convention as legendary-wonder completion (see routeReligionFounded's own
// comment contrasting the two): everyone learns the race is over, but the
// winner's name is redacted for a viewer who hasn't met them.
export function routeWorldRaceUnlocked(
  state: GameState,
  event: GameEvents['worldrace:unlocked'],
  sink: NotificationSink,
): void {
  const name = getWorldRaceDefinition(event.kind).displayName;
  for (const civId of Object.keys(state.civilizations)) {
    sink(civId, `The ${name} race has become possible.`, 'info');
  }
}

export function routeWorldRaceLaunchBegun(
  state: GameState,
  event: GameEvents['worldrace:launch-begun'],
  sink: NotificationSink,
): void {
  const name = getWorldRaceDefinition(event.kind).displayName;
  for (const civId of Object.keys(state.civilizations)) {
    sink(civId, `A ${name} launch attempt has begun somewhere in the world.`, 'info');
  }
}

// A rival's win cancels this civ's own launch entry (a standing building or a queued one) and refunds
// half its invested work. Recipient: that civ only -- the city is its own, and the event names no rival.
export function routeWorldRaceEntryMooted(
  state: GameState,
  event: GameEvents['worldrace:entry-mooted'],
  sink: NotificationSink,
): void {
  const name = getWorldRaceDefinition(event.kind).displayName;
  const cityName = state.cities[event.cityId]?.name ?? 'One of your cities';
  const outcome = event.goldRefund > 0
    ? `${cityName} stopped its ${name} launch and recovered ${event.goldRefund} gold.`
    : `${cityName} removed the ${name} launch from its queue.`;
  sink(event.civId, `The ${name} race is over. ${outcome}`, 'warning');
}

export function routeWorldRaceCompleted(
  state: GameState,
  event: GameEvents['worldrace:completed'],
  sink: NotificationSink,
): void {
  const name = getWorldRaceDefinition(event.kind).displayName;
  const winner = state.civilizations[event.winnerCivId];
  for (const civId of Object.keys(state.civilizations)) {
    const isWinner = civId === event.winnerCivId;
    const message = isWinner
      ? `Your empire has won the ${name} race!`
      : hasMetCivilization(state, civId, event.winnerCivId)
        ? `${winner?.name ?? 'A rival civilization'} has won the ${name} race.`
        : `A civilization you have not yet met has won the ${name} race.`;
    sink(civId, message, isWinner ? 'success' : 'info');
  }
}

/**
 * #1125: Legacy Victory milestone notifications.
 * - Stage 1 & 2 celebrate the achieving civ with its unlocked mid-game reward.
 * - Stage 2 additionally alerts ONLY other living civilizations that have already met
 *   the contender (unmet civs receive nothing — zero discovery leak).
 */
export function routeLegacyStageReached(
  state: GameState,
  event: GameEvents['legacy:stage-reached'],
  sink: NotificationSink,
): void {
  if (event.stage === 3) return; // Victory ceremony announces Stage 3 completion.
  const def = getLegacyPathDefinition(event.pathId);
  const stageMeta = requireIndex(def.stages, event.stage - 1);
  const contender = state.civilizations[event.civId];
  if (!contender || contender.isEliminated) return;

  sink(
    event.civId,
    `${def.icon} ${def.title} — Stage ${event.stage} (${stageMeta.name}) reached! Unlocked ${stageMeta.rewardTitle}: ${stageMeta.rewardSummary}`,
    'success',
  );

  if (event.stage === 2) {
    for (const recipientId of Object.keys(state.civilizations)) {
      if (recipientId === event.civId) continue;
      const recipient = state.civilizations[recipientId];
      if (!recipient || recipient.isEliminated) continue;
      if (!hasMetCivilization(state, recipientId, event.civId)) continue;
      sink(
        recipientId,
        `${def.icon} Reports say ${contender.name} has become a ${stageMeta.name} — one step from a ${def.title} Victory!`,
        'warning',
      );
    }
  }
}

// #1693 Grand Contests. Recipient rule for all three: every living major civilization (a contest is world news). The
// closing result is per seat; a champion is named only to a seat that has met it.
function livingMajorCivIds(state: GameState): string[] {
  return Object.values(state.civilizations).filter(civ => !civ.isEliminated).map(civ => civ.id);
}

export function routeGrandContestOpened(
  state: GameState,
  event: GameEvents['grand-contest:opened'],
  sink: NotificationSink,
): void {
  const name = GRAND_CONTEST_DEFINITIONS[event.contestId].name;
  const message = `The ${name} has begun! Give gold over the next ${GRAND_CONTEST_RULES.windowTurns} turns to win medals.`;
  for (const civId of livingMajorCivIds(state)) sink(civId, message, 'info');
}

export function routeGrandContestClosingSoon(
  state: GameState,
  event: GameEvents['grand-contest:closing-soon'],
  sink: NotificationSink,
): void {
  const name = GRAND_CONTEST_DEFINITIONS[event.contestId].name;
  const message = `${event.turnsLeft} ${event.turnsLeft === 1 ? 'turn' : 'turns'} left in the ${name}.`;
  for (const civId of livingMajorCivIds(state)) sink(civId, message, 'info');
}

export function routeGrandContestClosed(
  state: GameState,
  event: GameEvents['grand-contest:closed'],
  sink: NotificationSink,
): void {
  for (const civId of livingMajorCivIds(state)) {
    const { message, type } = describeGrandContestResultForViewer(state, event, civId);
    sink(civId, message, type);
  }
}

// #2045: a fading prize is the winner's own news. Recipient rule: the award's civilization only, while it is alive.
export function routeGrandContestPrizeFaded(
  state: GameState,
  event: GameEvents['grand-contest:prize-faded'],
  sink: NotificationSink,
): void {
  if (!livingMajorCivIds(state).includes(event.civId)) return;
  const def = GRAND_CONTEST_DEFINITIONS[event.contestId];
  const contest = `the ${def.name} (${formatEditionLabel(event.edition)})`;
  const message = event.strength === 0
    ? `${def.icon} The next ${def.name} has opened, so your prizes from ${contest} have ended. Win them back!`
    : `${def.icon} Your prizes from ${contest} are now at half strength, until the next ${def.name} opens.`;
  sink(event.civId, message, 'info');
}
