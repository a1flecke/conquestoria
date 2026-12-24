import { requireIndex } from '@/systems/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import type { EspionageCivState, GameState, HexCoord, PersonalityTraits, SpyMissionType } from './ai-perception';
import type { MajorCivView } from '@/systems/actor-perception';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { getAvailableMissions } from '@/systems/espionage-catalog';
import { getCapitalCity, getCapitalCityId } from '@/systems/capital-system';
import { getAiGrudgeBonuses } from './ai-espionage-grudges';

function getPersonality(state: GameState, civType: string): PersonalityTraits {
  const def = resolveCivDefinition(state, civType);
  return def?.personality ?? {
    traits: [],
    warLikelihood: 0.5,
    diplomacyFocus: 0.5,
    expansionDrive: 0.5,
  };
}

export function shouldAiStationDefensiveSpy(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  const espState = state.espionage?.[civId];
  if (!civ || !espState) return false;

  const hasStage3Espionage = civ.techState.completed.includes('spy-networks') || civ.techState.completed.includes('sabotage');
  if (!hasStage3Espionage) return false;

  // #1722: never garrison the civ's last mobile operative. An embedded spy cannot start a
  // mission and the AI never unembeds one, so spending the only operative on the capital
  // left the civ with no espionage at all. Counting non-embedded (not just non-captured)
  // keeps the reserve true even if the capital moves after a capture.
  const mobileSpies = Object.values(espState.spies)
    .filter(spy => spy.status !== 'captured' && spy.status !== 'embedded').length;
  if (mobileSpies < 2) return false;

  const capitalId = getCapitalCityId(state, civId);
  if (!capitalId) return false;

  return (espState.counterIntelligence[capitalId] ?? 0) === 0;
}

/**
 * #1693: the one place an AI spy mission start becomes observable.
 *
 * `startMissionForCiv` (over `startMission`) is the only authority on whether a mission actually started, and the
 * accepted spy record is the only authority on *which* mission — so the event is emitted
 * from that result, never from the candidate the AI considered first. The payload stays
 * `civId`/`spyId`/`missionType`: it never names the (hidden) target. A refused start
 * leaves the record unchanged, so it emits nothing.
 */
export function emitAiMissionStarted(
  bus: EventBus,
  civId: string,
  spyId: string,
  acceptedEspionage: EspionageCivState,
): void {
  const missionType = acceptedEspionage.spies[spyId]?.currentMission?.type;
  if (!missionType) return;
  bus.emit('espionage:mission-started', { civId, spyId, missionType });
}

export function hasStationedSpyIntel(state: GameState, civId: string, targetCivId: string, targetCityId: string): boolean {
  const espionageState = state.espionage?.[civId];
  if (!espionageState) {
    return false;
  }

  return Object.values(espionageState.spies).some(spy =>
    spy.status === 'stationed'
    && spy.targetCivId === targetCivId
    && spy.targetCityId === targetCityId,
  );
}



export function shouldAiRecruitSpy(state: GameState, aiCivId: string): boolean {
  const civ = state.civilizations[aiCivId];
  if (!civ) return false;
  const hasEspTech = civ.techState.completed.some(t => t.startsWith('espionage-'));
  if (!hasEspTech) return false;
  const espState = state.espionage?.[aiCivId];
  if (!espState) return false;
  const activeSpies = Object.values(espState.spies).filter(s => s.status !== 'captured').length;
  return activeSpies < espState.maxSpies;
}

export function chooseAiSpyTarget(
  state: GameState,
  aiCivId: string,
  perception?: MajorCivView,
): { civId: string; cityId: string; position: HexCoord } | null {
  const aiDip = state.civilizations[aiCivId]?.diplomacy;
  if (!aiDip) return null;

  // #419 PR 3: remembered, proven attackers (the AI's own record only) rank above an indifferent neighbour.
  const grudges = getAiGrudgeBonuses(state, aiCivId);
  const targets: Array<{ civId: string; score: number }> = [];
  for (const [civId, relationship] of Object.entries(aiDip.relationships)) {
    if (civId === aiCivId) continue;
    const hasKnownCity = perception
      ? perception.knownCities.some(city =>
          city.owner === civId
          && city.position !== null
          && city.confidence !== 'rumored')
      : state.civilizations[civId]?.cities.some(cityId =>
          Boolean(state.cities[cityId]));
    if (!hasKnownCity) continue;
    let score = Math.abs(Math.min(0, relationship));
    if (aiDip.atWarWith.includes(civId)) score += 100;
    score += grudges[civId] ?? 0;
    targets.push({ civId, score });
  }

  targets.sort((a, b) => b.score - a.score);
  if (targets.length === 0) return null;

  const bestCivId = requireIndex(targets, 0).civId;
  const city = perception
    ? perception.knownCities
        .filter(candidate =>
          candidate.owner === bestCivId
          && candidate.position !== null
          && candidate.confidence !== 'rumored')
        .sort((left, right) =>
          (right.observedTurn ?? -1) - (left.observedTurn ?? -1)
          || left.id.localeCompare(right.id))[0]
    : getCapitalCity(state, bestCivId);
  if (!city) return null;

  return {
    civId: bestCivId,
    cityId: city.id,
    position: city.position!,
  };
}

const AGGRESSIVE_STAGE5_MISSION_ORDER: SpyMissionType[] = [
  'flip_loyalty', 'cyber_attack', 'misinformation_campaign', 'satellite_surveillance',
  'election_interference', 'expose_scandal', 'intercept_courier', 'bribe_official', 'steal_tech', 'sabotage_production',
  'arms_smuggling', 'incite_unrest', 'signals_intercept', 'gather_intel', 'monitor_troops',
  'monitor_diplomacy', 'identify_resources', 'scout_area',
];
const AGGRESSIVE_MISSION_ORDER: SpyMissionType[] = [
  'flip_loyalty', 'signals_intercept', 'intercept_courier', 'bribe_official', 'steal_tech', 'sabotage_production', 'arms_smuggling',
  'incite_unrest', 'gather_intel', 'monitor_troops',
  'monitor_diplomacy', 'identify_resources', 'scout_area',
];
const DIPLOMATIC_MISSION_ORDER: SpyMissionType[] = [
  'forge_documents', 'expose_scandal', 'flip_loyalty', 'bribe_official', 'intercept_courier', 'incite_unrest', 'fund_rebels',
  'gather_intel', 'monitor_diplomacy', 'identify_resources',
  'monitor_troops', 'scout_area', 'steal_tech',
];
// #1087: also the deter/recover defensive-leaning order -- no offensive first-strike
// missions (flip_loyalty, cyber_attack, arms_smuggling) appear at all, so it already
// satisfies "defensive-leaning" without inventing new authored content for the purpose.
const NEUTRAL_MISSION_ORDER: SpyMissionType[] = [
  'gather_intel', 'monitor_diplomacy', 'identify_resources',
  'monitor_troops', 'scout_area', 'steal_tech',
  'sabotage_production', 'incite_unrest', 'intercept_courier', 'bribe_official', 'expose_scandal', 'signals_intercept',
];

export function chooseAiMission(
  state: GameState,
  aiCivId: string,
): SpyMissionType | null {
  return rankAiMissions(state, aiCivId)[0] ?? null;
}

/**
 * Every mission the AI could run, best first: its personality/intent order, then anything else available.
 * `chooseAiMission` is the head of this list; the infiltrated-spy path walks it until a start is accepted (#419 PR 3).
 */
export function rankAiMissions(
  state: GameState,
  aiCivId: string,
): SpyMissionType[] {
  const civ = state.civilizations[aiCivId];
  if (!civ) return [];
  // sabotage_relief is human-initiated only in this arc (spec §Interactions: "Aid,
  // exploit, and sabotage are human-initiated only... AI-initiated versions are a
  // future extension") -- excluded here rather than relying on it never sorting first.
  const available: SpyMissionType[] = getAvailableMissions(civ.techState.completed)
    .filter(mission => mission !== 'sabotage_relief');
  if (available.length === 0) return [];

  const personality = getPersonality(state, civ.civType ?? 'generic');
  const traits = new Set(personality.traits);
  // #1087: a civ currently pursuing conquest (dominate) plays aggressive espionage
  // regardless of base personality, and a civ under threat or recovering (deter/recover)
  // plays defensively regardless of base personality -- the civ's current *situation*
  // overrides its fixed trait, which the pre-#1087 trait-only branch could never express.
  // expand/develop keep the original trait-based fallback unchanged.
  const intent = state.opponentAI?.nationalIntentByCiv[aiCivId]?.current ?? 'develop';
  const hasStage5 = available.includes('cyber_attack') || available.includes('misinformation_campaign');

  let preferredOrder: SpyMissionType[];
  if (intent === 'deter' || intent === 'recover') {
    preferredOrder = NEUTRAL_MISSION_ORDER;
  } else if (hasStage5 && (civ.civType === 'annuvin' || intent === 'dominate' || traits.has('aggressive'))) {
    preferredOrder = AGGRESSIVE_STAGE5_MISSION_ORDER;
  } else if (intent === 'dominate' || traits.has('aggressive')) {
    preferredOrder = AGGRESSIVE_MISSION_ORDER;
  } else if (traits.has('diplomatic') || traits.has('trader')) {
    preferredOrder = DIPLOMATIC_MISSION_ORDER;
  } else {
    preferredOrder = NEUTRAL_MISSION_ORDER;
  }

  const ranked = preferredOrder.filter(mission => available.includes(mission));
  return [...ranked, ...available.filter(mission => !ranked.includes(mission))];
}

/**
 * #1338: the AI's Imperial Levy policy. Pure, owned/current information only,
 * difficulty-independent, and expressed through the one canonical command.
 *
 * Considers the light levy on a city held by recent conquest when the civ is under
 * real gold pressure and the city's post-levy unrest would stay safely below the
 * trigger threshold. Ends it when that margin becomes unsafe or the gold need
 * passes. Only recently-conquered cities are inspected.
 */
