import type { City, GameState, MinorCivDefinition, TutorialStep, Unit } from '@/core/types';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import type { AdvisorType } from '@/core/types/council';
import { getOwnedCities, getOwnedCityCount } from '@/systems/city-ownership';
import { getOwnedUnitCount } from '@/systems/unit-ownership';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import { resolveGeneralDefinition } from '@/systems/great-general-definitions';
import { resolveGeneralMechanics } from '@/systems/great-general-specialties';
import { mapDistance } from '@/kernel/hex-utils';
import { hasCityGarrison } from '@/systems/city-siege-system';
import { isHostileOwnerTo } from '@/systems/owner-hostility';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { EventBus } from '@/kernel/event-bus';
import { isAtWar } from '@/systems/diplomacy-queries';
import { isDiplomaticRequestLive } from '@/systems/diplomacy-requests';
import { getVassalageEligibility } from '@/systems/diplomacy-vassal-rules';
import { NEW_WORLD_START_POSITIONS } from '@/systems/new-world-start-anchors';
import { hasDiscoveredMinorCiv } from '@/systems/discovery-system';
import { isMinorCivAllianceActive } from '@/systems/quest-chain-system';
import { isMinorCivAtWar } from '@/systems/minor-civ-diplomacy';
import { getNextCouncilCallback, markCouncilCallbackDelivered } from '@/systems/council-memory';
import { getIdleCityIds, needsResearchChoice } from '@/systems/planning-system';
import { getCivAvailableResources } from '@/systems/resource-acquisition-system';
import { RESOURCE_DEFINITIONS } from '@/systems/resource-definitions';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import { getPirateTributeQuote } from '@/systems/pirate-actions';
import { getMinorCivLeaguesForPlayer } from '@/systems/minor-civ-league-presentation';
import { unitParticipatesInLandSupply } from '@/systems/supply-participation';

/**
 * Session-scoped tip suppression. Cleared on page load (module re-init).
 * Shared across all players in a hot-seat session — tips are tutorial reminders,
 * not per-player notifications.
 */
export const SESSION_SHOWN_TIPS = new Set<string>();

interface AdvisorMessage {
  id: string;
  advisor: AdvisorType;
  icon: string;
  /** A plain string, or a resolver for era/tech-aware copy (#919 MR3). */
  message: string | ((state: GameState) => string);
  trigger: (state: GameState) => boolean;
  /** If set, maps to a tutorial step (for backward compat) */
  tutorialStep?: TutorialStep;
}

/**
 * Whether the viewing seat has a discovered, active city-state ally whose ally bonus is `bonusType`. The ally
 * advice credits a specific yield, so it must follow the bonus the ally really pays (`applyAllyBonuses`), not
 * its archetype label: two "cultural" city-states give production, and a militaristic ally gives units.
 */
function hasActiveAllyGiving(state: GameState, bonusType: MinorCivDefinition['allyBonus']['type']): boolean {
  return Object.values(state.minorCivs).some(mc =>
    hasDiscoveredMinorCiv(state, state.currentPlayer, mc.id)
    && isMinorCivAllianceActive(state, state.currentPlayer, mc.id)
    && MINOR_CIV_DEFINITIONS.find(def => def.id === mc.definitionId)?.allyBonus.type === bonusType,
  );
}

const ADVISOR_MESSAGES: AdvisorMessage[] = [
  // --- Builder (tutorial) ---
  {
    id: 'welcome',
    advisor: 'builder',
    icon: '🏗️',
    message: 'Welcome, leader! Your tribe has found a promising land. Select your Settler and found a city to begin building your civilization.',
    trigger: () => true,
    tutorialStep: 'welcome',
  },
  {
    id: 'found_city',
    advisor: 'builder',
    icon: '🏗️',
    message: 'Excellent! Your city is growing. Build a Shrine to start generating science, or train a Warrior to defend your borders. Tap your city to see options.',
    trigger: (state) => getOwnedCityCount(state, state.currentPlayer) > 0,
    tutorialStep: 'found_city',
  },
  {
    id: 'build_improvement',
    advisor: 'builder',
    icon: '🏗️',
    message: "Your Worker can build Farms, Mines, Lumber Camps, and Watermills, or drain swamps on nearby tiles. Select the Worker and choose an improvement to boost your city's output.",
    trigger: (state) => Object.values(state.units).some(u => u.owner === state.currentPlayer && u.type === 'worker'),
    tutorialStep: 'build_improvement',
  },
  {
    id: 'build_unit',
    advisor: 'builder',
    icon: '🏗️',
    message: 'Your city can train units. Open the city panel and queue up a Warrior to defend your borders.',
    trigger: (state) => getIdleCityIds(state, state.currentPlayer).length > 0,
    tutorialStep: 'build_unit',
  },

  // --- Explorer (tutorial) ---
  {
    id: 'explore',
    advisor: 'explorer',
    icon: '🔭',
    message: 'The world awaits! Send a unit into the unknown, or train a Scout to do it faster. Who knows what we might find out there?',
    trigger: (state) => getOwnedCityCount(state, state.currentPlayer) > 0,
    tutorialStep: 'explore',
  },
  {
    id: 'research_tech',
    advisor: 'scholar',
    icon: '📚',
    message: 'Knowledge is power! Open the Tech panel and choose something to research. Each discovery unlocks new possibilities.',
    trigger: (state) => needsResearchChoice(state, state.currentPlayer) && state.turn >= 2,
    tutorialStep: 'research_tech',
  },
  {
    id: 'combat',
    advisor: 'explorer',
    icon: '🔭',
    message: 'Barbarians! Move your Warrior next to them and tap the enemy to attack. Be careful — they fight back!',
    trigger: (state) => {
      const vis = state.civilizations[state.currentPlayer]?.visibility;
      if (!vis) return false;
      return Object.values(state.units).some(u => u.owner === 'barbarian' && vis.tiles[`${u.position.q},${u.position.r}`] === 'visible');
    },
    tutorialStep: 'combat',
  },
  {
    id: 'tutorial_complete',
    advisor: 'builder',
    icon: '🏗️',
    message: "You're doing great! You now know the basics. Explore, expand, research, and conquer. The world is yours to shape!",
    trigger: (state) => state.turn >= 10,
    tutorialStep: 'complete',
  },
  {
    // #544 MR2: first-time supply tutorial. Like every other tutorial-tagged
    // entry, it is keyed session-wide in `shownIds` (non-tutorial advice is
    // keyed per viewing seat). In hot-seat,
    // this means the first human player to trigger it "spends" it for every
    // player sharing the session, the same pre-existing characteristic
    // 'welcome'/'found_city'/etc. already have; not a regression this entry
    // introduces, so left consistent with the established pattern rather
    // than special-cased.
    id: 'supply_intro',
    advisor: 'builder',
    icon: '🏗️',
    message: 'Units far from home lose supply over time: Full Supply, then Stable but Unsupported, then Overextended (worsening combat and movement penalties). Toggle the Supply overlay (top-right) to see your coverage, and watch the unit panel for stage and recovery guidance.',
    trigger: (state) => Object.values(state.units).some(
      unit => unit.owner === state.currentPlayer
        && unitParticipatesInLandSupply(unit)
        && unit.landSupply !== undefined
        && unit.landSupply.state !== 'full',
    ),
    tutorialStep: 'supply_intro',
  },
  {
    // #544 MR4: first-General command tutorial. Same session-wide shownIds
    // convention as supply_intro -- see that entry's comment for why.
    id: 'general_command_intro',
    advisor: 'builder',
    icon: '⚔️',
    message: 'Your Great General can pause supply degradation for nearby units automatically, and holds a few lifetime Command Charges (usually 3) shared across Rally (heal and steady a battered unit), Seize the Moment (one more action for a unit that already acted), and Last Stand (hold a position with a defense bonus and a one-time survival save). All three share one cooldown — spending the last charge retires the General at the end of that turn. Some Generals have a specialty that changes these numbers.',
    // #544 MR4 review fix: scope through the current player's own unit
    // roster (civ.units), not a global Object.values(state.units) scan --
    // every other trigger/eligibility function in this arc (Rally, Seize,
    // Last Stand, passive stabilization, the crisis hint below) already
    // scopes this way.
    trigger: (state) => (state.civilizations[state.currentPlayer]?.units ?? []).some(id => {
      const unit = state.units[id];
      return unit?.type === 'great_general' && unit.generalNoCommandThisTurn !== true;
    }),
    tutorialStep: 'general_command_intro',
  },
  {
    // #544 MR4 contract §24: "optional hints only for obvious crises... never
    // nag just because an ability is ready." No tutorialStep -- this is a
    // recurring contextual hint, not a one-time tutorial step.
    id: 'general_last_stand_crisis_hint',
    advisor: 'warchief',
    icon: '⚔️',
    message: 'One of our units is badly wounded near an active General. Last Stand could hold the line if the position matters.',
    trigger: (state) => {
      const civ = state.civilizations[state.currentPlayer];
      if (!civ) return false;
      const generals = civ.units
        .map((id): Unit | undefined => state.units[id])
        .filter((u): u is Unit => u !== undefined && u.type === 'great_general' && !u.generalNoCommandThisTurn);
      if (generals.length === 0) return false;
      const woundedNearby = civ.units
        .map((id): Unit | undefined => state.units[id])
        .filter((u): u is Unit => u !== undefined && u.health <= 25 && !UNIT_CLASS_BY_TYPE[u.type].includes('civilian'));
      return woundedNearby.some(unit => generals.some(general => {
        const definition = resolveGeneralDefinition(state, general.generalDefinitionId);
        if (!definition) return false;
        return mapDistance(state.map, general.position, unit.position)
          <= resolveGeneralMechanics(definition).commandRange;
      }));
    },
  },

  // --- Pirate Waters ---
  {
    id: 'warchief_pirate_sighting',
    advisor: 'warchief',
    icon: '☠',
    message: 'Organized pirates have been reported at sea. Escort valuable shipping and investigate Pirate Waters before raids escalate.',
    trigger: (state) => getPirateWatersPresentation(state, state.currentPlayer).factions.length > 0,
  },
  {
    id: 'treasurer_pirate_demand_unaffordable',
    advisor: 'treasurer',
    icon: '💰',
    message: 'A pirate tribute demand exceeds our treasury. Protect coastal income while we gather enough gold or prepare to break the threat.',
    trigger: (state) => getPirateWatersPresentation(state, state.currentPlayer).factions.some(entry => {
      const faction = state.pirates?.factions[entry.factionId];
      if (!faction?.demandByCiv[state.currentPlayer]) return false;
      const quote = getPirateTributeQuote(state, entry.factionId, state.currentPlayer);
      return !quote.available && quote.reason?.toLowerCase().includes('gold') === true;
    }),
  },

  // --- Explorer — Resource Accessibility ---
  {
    id: 'resources-intro',
    advisor: 'explorer',
    icon: '🗺️',
    message: 'Special resources are scattered across the world — Iron, Silk, Ivory, and more. '
           + 'Each unlocks powerful units and buildings. Explore to find them!',
    trigger: (state) => {
      if (SESSION_SHOWN_TIPS.has('resources-intro')) return false;
      if (state.turn < 3) return false;
      const civ = state.civilizations[state.currentPlayer];
      if (!civ) return false;
      return getCivAvailableResources(state, state.currentPlayer).size === 0;
    },
  },

  // --- Chancellor ---
  {
    id: 'chancellor_hostile_civ',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'My liege, a neighboring civilization grows hostile. Consider diplomacy before conflict erupts.',
    trigger: (state) => {
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      if (!playerDip) return false;
      return Object.entries(playerDip.relationships).some(
        ([civId, score]) => score < -30 && !isAtWar(playerDip, civId),
      );
    },
  },
  {
    id: 'chancellor_alliance_opportunity',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'Excellent news! A civilization views us favorably. This could be a good time to propose a treaty.',
    trigger: (state) => {
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      if (!playerDip) return false;
      return Object.entries(playerDip.relationships).some(
        ([_, score]) => score > 40 && playerDip.treaties.length === 0,
      );
    },
  },
  {
    id: 'chancellor_at_war',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'We are at war! Consider seeking peace if our forces are spread thin, or press the attack if we have the advantage.',
    trigger: (state) => {
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      if (!playerDip) return false;
      return playerDip.atWarWith.length > 0;
    },
  },
  {
    id: 'chancellor_unrest_warning',
    advisor: 'chancellor',
    icon: '🎩',
    // #919 MR3: era/tech-aware — only names the Courthouse once Magistracy is researched,
    // so this never becomes a dead promise the way "build happiness improvements" was.
    message: (state) => {
      const hasMagistracy = state.civilizations[state.currentPlayer]?.techState.completed.includes('magistracy') ?? false;
      const courthouseClause = hasMagistracy
        ? ' Building a Courthouse in your largest or most distant cities eases the pressure that scale and distance create.'
        : '';
      return `Discontent is spreading through one of our cities. Garrison it, end a war, or ease the pressure before unrest hardens into revolt.${courthouseClause}`;
    },
    trigger: (state) => Object.values(state.cities).some(
      c => c.owner === state.currentPlayer && c.unrestLevel === 1,
    ),
  },
  {
    id: 'chancellor_revolt_warning',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'A city is in open revolt. Production is collapsing until rebel pressure is broken and order is restored.',
    trigger: (state) => Object.values(state.cities).some(
      c => c.owner === state.currentPlayer && c.unrestLevel === 2,
    ),
  },

  {
    id: 'chancellor_crisis_active',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'One of our cities has an active crisis. Open its city panel for a Quarantine or Remedy response.',
    trigger: (state) => Object.values(state.activeCrises ?? {}).some(
      c => c.targetCivId === state.currentPlayer,
    ),
  },
  {
    id: 'chancellor_vassalage_available',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'You have a vassalage offer. Review the tribute income and protection promise in Diplomacy before deciding.',
    trigger: state => (state.pendingDiplomacyRequests ?? []).some(r => r.type === 'treaty' && r.treatyType === 'vassalage'
      && r.toCivId === state.currentPlayer && isDiplomaticRequestLive(state, r)
      && getVassalageEligibility(state, r.fromCivId, r.toCivId).ok),
  },
  {
    id: 'chancellor_under_threat_vassalage',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'We can offer vassalage for protection. It costs 25% tribute and independent war and treaty choices. Compare neighbors in Diplomacy.',
    trigger: state => Object.keys(state.civilizations).some(id => getVassalageEligibility(state, state.currentPlayer, id).ok),
  },
  {
    id: 'chancellor_embargo_opportunity',
    advisor: 'chancellor',
    icon: '🎩',
    message: "An enemy's trade network is a vulnerability. Consider proposing an embargo.",
    trigger: (state) => {
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      if (!playerDip || playerDip.atWarWith.length === 0) return false;
      const tradeRoutes = state.marketplace?.tradeRoutes;
      if (!tradeRoutes) return false;
      return playerDip.atWarWith.some(enemyId => {
        const hasRoute = tradeRoutes.some(r => r.foreignCivId === enemyId);
        if (!hasRoute) return false;
        const alreadyEmbargoed = (state.embargoes).some(
          e => e.targetCivId === enemyId && e.participants.includes(state.currentPlayer),
        );
        return !alreadyEmbargoed;
      });
    },
  },
  {
    id: 'chancellor_league_suggestion',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'Multiple hostile neighbors threaten us. Consider forming a defensive league with a friendly civ.',
    trigger: (state) => {
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      if (!playerDip) return false;
      const hostile = Object.values(playerDip.relationships).filter(r => r < -20).length;
      if (hostile < 2) return false;
      const hasFriendly = Object.values(playerDip.relationships).some(r => r > 20);
      if (!hasFriendly) return false;
      const inLeague = (state.defensiveLeagues).some(l => l.members.includes(state.currentPlayer));
      return !inLeague;
    },
  },
  {
    id: 'chancellor_treachery_warning',
    advisor: 'chancellor',
    icon: '🎩',
    message: 'Breaking this treaty will damage our reputation with all civilizations.',
    trigger: (state) => {
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      if (!playerDip) return false;
      if (playerDip.treaties.length === 0) return false;
      const treatyPartners = playerDip.treaties.map(t =>
        t.civA === state.currentPlayer ? t.civB : t.civA,
      );
      return treatyPartners.some(partnerId => (playerDip.relationships[partnerId] ?? 0) < -10);
    },
  },

  // --- War Chief ---
  {
    id: 'warchief_enemy_near_border',
    advisor: 'warchief',
    icon: '⚔️',
    message: 'Enemy forces spotted near our borders! Station warriors nearby to protect our cities.',
    trigger: (state) => {
      const playerCities = state.civilizations[state.currentPlayer]?.cities ?? [];
      if (playerCities.length === 0) return false;
      const vis = state.civilizations[state.currentPlayer]?.visibility;
      if (!vis) return false;

      // An enemy is a hostile owner (barbarians have their own tip) whose unit the viewer can actually see: on a
      // visible tile, not aboard a ship, not concealed. A peaceful neighbour's caravan is not an enemy force.
      const enemies = Object.values(state.units).filter(unit =>
        unit.owner !== 'barbarian'
        && !unit.transportId
        && isHostileOwnerTo(state, state.currentPlayer, unit.owner)
        && vis.tiles[`${unit.position.q},${unit.position.r}`] === 'visible'
        && !isUnitConcealedFrom(state, unit, state.currentPlayer));
      return playerCities
        .map((cityId): City | undefined => state.cities[cityId])
        .some(city => city !== undefined && enemies.some(unit => mapDistance(state.map, unit.position, city.position) <= 4));
    },
  },
  {
    id: 'warchief_undefended_city',
    advisor: 'warchief',
    icon: '⚔️',
    message: 'One of our cities has no garrison! Train a warrior or move troops there immediately.',
    trigger: (state) => {
      // The garrison a capture respects: a unit aboard a docked ship or an aircraft based at the airfield
      // does not stop a raider taking the city, so it must not silence this warning either.
      const playerCities = state.civilizations[state.currentPlayer]?.cities ?? [];
      return playerCities.some(cityId => {
        const city = state.cities[cityId];
        return city !== undefined && !hasCityGarrison(state.units, city);
      });
    },
  },
  {
    id: 'warchief_barbarian_camp',
    advisor: 'warchief',
    icon: '⚔️',
    message: 'A barbarian camp lurks nearby. Destroy it before they grow stronger and raid our lands!',
    trigger: (state) => {
      const vis = state.civilizations[state.currentPlayer]?.visibility;
      if (!vis) return false;
      return Object.values(state.barbarianCamps).some(
        camp => vis.tiles[`${camp.position.q},${camp.position.r}`] === 'visible',
      );
    },
  },

  // --- Scholar (unlocks when techState.completed.length > 0) ---
  {
    id: 'scholar_wonder',
    advisor: 'scholar',
    icon: '📚',
    message: 'Fascinating! This wonder could advance our knowledge. Settle nearby to benefit.',
    trigger: () => false, // Triggered via event in main.ts on wonder discovery
  },
  {
    id: 'scholar_no_research',
    advisor: 'scholar',
    icon: '📚',
    message: 'Our scholars are idle! Choose a tech to research.',
    trigger: (state) => {
      const civ = state.civilizations[state.currentPlayer];
      if (!civ) return false;
      if (civ.techState.completed.length === 0) return false;
      return needsResearchChoice(state, state.currentPlayer) && state.turn >= 2;
    },
  },
  {
    id: 'scholar_tech_complete',
    advisor: 'scholar',
    icon: '📚',
    message: 'Excellent progress! Our understanding deepens.',
    trigger: () => false, // Triggered via event
  },
  {
    id: 'scholar_village_science',
    advisor: 'scholar',
    icon: '📚',
    message: 'The villagers shared ancient knowledge with us!',
    trigger: () => false, // Triggered via event on village science outcome
  },
  {
    id: 'scholar_village_tech',
    advisor: 'scholar',
    icon: '📚',
    message: 'Remarkable — the villagers taught us something entirely new!',
    trigger: () => false, // Triggered via event on village free_tech outcome
  },
  {
    id: 'scholar_era',
    advisor: 'scholar',
    icon: '📚',
    message: "We're making strides. Continue researching to reach a new era.",
    trigger: (state) => {
      const civ = state.civilizations[state.currentPlayer];
      if (!civ || civ.techState.completed.length === 0) return false;
      return state.turn > 0 && state.turn % 20 === 0;
    },
  },

  // --- Treasurer (unlocks when gold >= 50 or has trade route) ---
  {
    id: 'treasurer_rich_idle',
    advisor: 'treasurer',
    icon: '💎',
    message: "We're sitting on a fortune! Invest in buildings or units.",
    trigger: (state) => {
      const civ = state.civilizations[state.currentPlayer];
      if (!civ || civ.gold <= 100) return false;
      return civ.cities.every(cityId => {
        const city = state.cities[cityId];
        return !city || city.productionQueue.length === 0;
      });
    },
  },
  {
    id: 'treasurer_broke',
    advisor: 'treasurer',
    icon: '💎',
    message: 'Our coffers are nearly empty. We need gold-producing tiles or trade.',
    trigger: (state) => {
      const civ = state.civilizations[state.currentPlayer];
      if (!civ) return false;
      if (getOwnedCityCount(state, state.currentPlayer) === 0 || state.turn < 5) return false;
      // Every campaign starts at 0 gold, so a small but growing treasury is not a warning (#1692).
      const netGoldPerTurn = state.economyStatusByCiv?.[state.currentPlayer]?.netGoldPerTurn;
      if (netGoldPerTurn !== undefined && netGoldPerTurn > 0) return false;
      return civ.gold < 10;
    },
  },
  {
    id: 'treasurer_village_gold',
    advisor: 'treasurer',
    icon: '💎',
    message: 'A generous village! Our coffers grow.',
    trigger: () => false, // Triggered via event
  },
  {
    id: 'treasurer_trade_route',
    advisor: 'treasurer',
    icon: '💎',
    message: 'Trade is flowing. Each route strengthens our economy.',
    trigger: () => false, // Triggered via event on trade route creation
  },
  {
    id: 'treasurer_wonder_yields',
    advisor: 'treasurer',
    icon: '💎',
    message: 'Our city near a wonder is thriving from its bounty.',
    trigger: () => false, // Triggered via event
  },
  {
    id: 'treasurer_camp_reward',
    advisor: 'treasurer',
    icon: '💎',
    message: 'The spoils of victory bolster our treasury.',
    trigger: () => false, // Triggered via event
  },
  // --- Artisan ---
  {
    id: 'artisan_legendary_ready',
    advisor: 'artisan',
    icon: '🎨',
    message: 'A legendary wonder now lies within our grasp. Open that city\'s Build list, choose its Wonder Ambitions card, then Start Construction.',
    trigger: (state: GameState) => Object.values(state.legendaryWonderProjects ?? {}).some(
      project => project.ownerId === state.currentPlayer && project.phase === 'ready_to_build',
    ),
  },
  {
    id: 'artisan_race_warning',
    advisor: 'artisan',
    icon: '🎨',
    message: 'Another civilization is closing in on a wonder we covet. If we delay, our legacy will belong to someone else.',
    trigger: (state: GameState) => Object.values(state.legendaryWonderProjects ?? {}).some(
      project => project.ownerId === state.currentPlayer && project.phase === 'building' && project.investedProduction > 0,
    ),
  },
  {
    id: 'artisan_wonder_complete',
    advisor: 'artisan',
    icon: '🎨',
    message: 'Magnificent. Our wonder is complete, and our legacy now has a shape the world can see.',
    trigger: (state: GameState) => Object.values(state.legendaryWonderProjects ?? {}).some(
      project => project.ownerId === state.currentPlayer && project.phase === 'completed',
    ),
  },
  {
    id: 'artisan_wonder_lost',
    advisor: 'artisan',
    icon: '🎨',
    message: 'A rival has claimed the wonder we sought. We salvaged part of the effort, but the glory is theirs.',
    trigger: (state: GameState) => Object.values(state.legendaryWonderProjects ?? {}).some(
      project => project.ownerId === state.currentPlayer && project.phase === 'lost_race',
    ),
  },
  // Minor Civ — Chancellor
  {
    id: 'chancellor_ally_city_state',
    advisor: 'chancellor',
    icon: '🤝',
    message: 'A nearby city-state could be a valuable ally. Consider their quest.',
    trigger: (state: GameState) =>
      Object.values(state.minorCivs).some(mc =>
        hasDiscoveredMinorCiv(state, state.currentPlayer, mc.id)
        && mc.activeQuests[state.currentPlayer]?.status === 'active'
      ),
  },
  {
    id: 'chancellor_city_state_compact',
    advisor: 'chancellor',
    icon: '🤝',
    message: 'A known city-state belongs to a regional compact. Discovery reveals its charter, while each city-state keeps its own friendships and war decisions.',
    trigger: (state) => getMinorCivLeaguesForPlayer(state, state.currentPlayer).length > 0,
  },
  {
    id: 'chancellor_conquest_warning',
    advisor: 'chancellor',
    icon: '⚠️',
    message: 'Our aggression against city-states is making others wary.',
    trigger: (state: GameState) =>
      Object.values(state.minorCivs).some(mc =>
        hasDiscoveredMinorCiv(state, state.currentPlayer, mc.id) && (mc.diplomacy.relationships[state.currentPlayer] ?? 0) < -30
      ),
  },
  // Minor Civ — Warchief
  {
    id: 'warchief_undefended_city_state',
    advisor: 'warchief',
    icon: '⚔️',
    message: 'An undefended city-state could be easy pickings...',
    trigger: (state: GameState) =>
      Object.values(state.minorCivs).some(mc =>
        hasDiscoveredMinorCiv(state, state.currentPlayer, mc.id) && getOwnedUnitCount(state, mc.id) === 0
      ),
  },
  {
    id: 'warchief_guerrilla_harass',
    advisor: 'warchief',
    icon: '🏴',
    message: 'City-state guerrillas are harassing our borders!',
    trigger: (state: GameState) =>
      Object.values(state.minorCivs).some(mc =>
        !mc.isDestroyed && isMinorCivAtWar(state, state.currentPlayer, mc.id) && getOwnedUnitCount(state, mc.id) > 1
      ),
  },
  {
    id: 'warchief_domination_hint',
    advisor: 'warchief',
    icon: '⚔️',
    message: 'To win by Domination, be the last independent empire: defeat other empires or make them your vassals.',
    trigger: (state: GameState) =>
      state.turn <= 5 &&
      Object.values(state.civilizations).some(c => c.id !== state.currentPlayer),
  },
  // Minor Civ — Treasurer
  {
    id: 'treasurer_mercantile_ally',
    advisor: 'treasurer',
    icon: '💰',
    message: 'Our mercantile ally is boosting our income.',
    trigger: (state: GameState) => hasActiveAllyGiving(state, 'gold_per_turn'),
  },
  // Minor Civ — Scholar
  {
    id: 'scholar_cultural_ally',
    advisor: 'scholar',
    icon: '📚',
    message: 'Our cultural ally advances our knowledge.',
    trigger: (state: GameState) => hasActiveAllyGiving(state, 'science_per_turn'),
  },
  // --- Spymaster Advisor ---
  {
    id: 'spymaster_recruit_first_spy',
    advisor: 'spymaster',
    icon: '🕵️',
    message: 'My liege... I have eyes and ears throughout the realm, but none abroad. Recruit a spy — we must know what our neighbors are planning.',
    trigger: (state: GameState) => {
      if (!state.espionage) return false;
      const playerEsp = state.espionage[state.currentPlayer];
      if (!playerEsp) return false;
      const hasEspTech = state.civilizations[state.currentPlayer]?.techState.completed
        .some(t => t.startsWith('espionage-'));
      if (!hasEspTech) return false;
      const activeSpies = Object.values(playerEsp.spies).filter(s => s.status !== 'captured');
      return activeSpies.length === 0;
    },
  },
  {
    id: 'spymaster_hostile_no_coverage',
    advisor: 'spymaster',
    icon: '🕵️',
    message: 'A hostile civilization grows bold, and we have no eyes on them. I recommend placing a spy in their capital before it is too late.',
    trigger: (state: GameState) => {
      if (!state.espionage) return false;
      const playerDip = state.civilizations[state.currentPlayer]?.diplomacy;
      const playerEsp = state.espionage[state.currentPlayer];
      if (!playerDip || !playerEsp) return false;
      const hasEspTech = state.civilizations[state.currentPlayer]?.techState.completed
        .some(t => t.startsWith('espionage-'));
      if (!hasEspTech) return false;
      for (const [civId, score] of Object.entries(playerDip.relationships)) {
        if (score < -20) {
          const hasSpy = Object.values(playerEsp.spies).some(
            s => s.targetCivId === civId && s.status !== 'captured' && s.status !== 'idle' && s.status !== 'cooldown',
          );
          if (!hasSpy) return true;
        }
      }
      return false;
    },
  },
  {
    id: 'spymaster_no_counter_intel',
    advisor: 'spymaster',
    icon: '🕵️',
    message: 'Our cities lack counter-intelligence. Any foreign spy could walk through our gates unseen. Consider stationing a spy defensively.',
    trigger: (state: GameState) => {
      if (!state.espionage) return false;
      const playerEsp = state.espionage[state.currentPlayer];
      if (!playerEsp) return false;
      const playerCiv = state.civilizations[state.currentPlayer];
      if (!playerCiv || getOwnedCityCount(state, state.currentPlayer) === 0) return false;
      const hasEspTech = playerCiv.techState.completed.some(t => t.startsWith('espionage-'));
      if (!hasEspTech) return false;
      const hasAnyCi = getOwnedCities(state, state.currentPlayer).some(
        city => (playerEsp.counterIntelligence[city.id] ?? 0) > 0,
      );
      return !hasAnyCi && Object.values(playerEsp.spies).filter(s => s.status !== 'captured').length > 0;
    },
  },
  {
    id: 'spymaster_spy_captured_warning',
    advisor: 'spymaster',
    icon: '🕵️',
    message: 'One of our agents has been captured. Expect diplomatic fallout. Perhaps we should let tempers cool before sending another.',
    trigger: (state: GameState) => {
      if (!state.espionage) return false;
      const playerEsp = state.espionage[state.currentPlayer];
      if (!playerEsp) return false;
      return Object.values(playerEsp.spies).some(s => s.status === 'captured');
    },
  },
  {
    id: 'spymaster_spy_expelled_warning',
    advisor: 'spymaster',
    icon: '🕵️',
    message: 'Our spy was discovered and expelled. The mission failed, but the agent survived. They will need time to recover before redeployment.',
    trigger: (state: GameState) => {
      if (!state.espionage) return false;
      const playerEsp = state.espionage[state.currentPlayer];
      if (!playerEsp) return false;
      return Object.values(playerEsp.spies).some(s => s.status === 'cooldown');
    },
  },
  {
    id: 'spymaster_mission_available',
    advisor: 'spymaster',
    icon: '🕵️',
    message: 'Our spy is in position and awaiting orders. Select a mission to begin gathering intelligence.',
    trigger: (state: GameState) => {
      if (!state.espionage) return false;
      const playerEsp = state.espionage[state.currentPlayer];
      if (!playerEsp) return false;
      return Object.values(playerEsp.spies).some(
        s => s.status === 'stationed' && !s.currentMission,
      );
    },
  },
  {
    id: 'colonizer-new-world',
    advisor: 'explorer',
    icon: '⛵',
    message: 'Your civilization has established a colonial presence in the New World. Explore and expand to claim this untamed land.',
    trigger: (state: GameState) => {
      if (state.mapScript !== 'new-world') return false;
      const civ = state.civilizations[state.currentPlayer];
      if (!civ?.isHuman) return false;
      const civType = civ.civType;
      if (civType === 'aztec') return false;
      const size = state.settings.mapSize;
      return civType in NEW_WORLD_START_POSITIONS[size];
    },
  },
];

function viewerShownKey(viewerId: string, messageId: string): string {
  return `${viewerId}:${messageId}`;
}

export class AdvisorSystem {
  private bus: EventBus;
  private shownIds = new Set<string>();
  private lastCampaignKey: string | null = null;
  private recordBookkeeping: (next: GameState) => void;

  /**
   * `recordBookkeeping` installs the state with a delivered Council callback recorded. The state
   * `check` reads is the published one, frozen in development and tests (#1996), so the system never
   * writes it; the app wires this to the session's `presentation-bookkeeping` silent write.
   */
  constructor(bus: EventBus, recordBookkeeping: (next: GameState) => void) {
    this.bus = bus;
    this.recordBookkeeping = recordBookkeeping;
  }

  check(state: GameState): void {
    const campaignKey = state.playthroughId ?? state.gameId ?? null;
    if (this.lastCampaignKey !== null && campaignKey !== null && this.lastCampaignKey !== campaignKey) {
      // Clear per-seat empire advice while preserving session-wide tutorial steps (bare ids without ':').
      for (const key of [...this.shownIds]) {
        if (key.includes(':')) this.shownIds.delete(key);
      }
    }
    if (campaignKey !== null) this.lastCampaignKey = campaignKey;

    if (!state.settings.tutorialEnabled && !this.hasAdvisorsEnabled(state)) return;
    let emittedMessage = false;

    for (const msg of ADVISOR_MESSAGES) {
      // A tutorial step is a session-wide reminder (see supply_intro). Every other message is advice about the
      // viewing seat's own empire, so in hot seat each seat gets it once: a warning one seat saw must still reach
      // the next seat whose city revolts.
      const shownKey = msg.tutorialStep ? msg.id : viewerShownKey(state.currentPlayer, msg.id);
      if (this.shownIds.has(shownKey)) continue;

      // Skip tutorial messages if tutorial is completed or disabled
      if (msg.tutorialStep) {
        if (!state.tutorial.active) continue;
        if (state.tutorial.completedSteps.includes(msg.tutorialStep)) {
          this.shownIds.add(shownKey);
          continue;
        }
      }

      // Skip non-tutorial messages if that advisor is disabled
      if (!msg.tutorialStep && !state.settings.advisorsEnabled[msg.advisor]) continue;
      const disabledUntil = state.civilizations[state.currentPlayer]?.advisorDisabledUntil?.[msg.advisor];
      if (!msg.tutorialStep && disabledUntil !== undefined && disabledUntil >= state.turn) continue;

      if (msg.trigger(state)) {
        this.shownIds.add(shownKey);
        SESSION_SHOWN_TIPS.add(msg.id);
        const resolvedMessage = typeof msg.message === 'function' ? msg.message(state) : msg.message;

        if (msg.tutorialStep) {
          this.bus.emit('tutorial:step', {
            step: msg.tutorialStep,
            message: resolvedMessage,
            advisor: msg.advisor as 'builder' | 'explorer' | 'scholar',
          });
        }

        this.bus.emit('advisor:message', {
          advisor: msg.advisor,
          message: resolvedMessage,
          icon: msg.icon,
        });
        emittedMessage = true;
        break; // One message at a time
      }
    }

    if (emittedMessage) {
      return;
    }

    const callback = getNextCouncilCallback(state, state.currentPlayer);
    if (!callback) {
      return;
    }
    if (!state.settings.advisorsEnabled[callback.advisor]) {
      return;
    }
    const disabledUntil = state.civilizations[state.currentPlayer]?.advisorDisabledUntil?.[callback.advisor];
    if (disabledUntil !== undefined && disabledUntil >= state.turn) {
      return;
    }

    this.recordBookkeeping(markCouncilCallbackDelivered(state, state.currentPlayer, callback.key));
    this.bus.emit('advisor:message', {
      advisor: callback.advisor,
      message: callback.message,
      icon: '💭',
      tone: callback.tone,
      memoryKey: callback.key,
    });
  }

  /** Lets a message fire again, for every seat. */
  resetMessage(id: string): void {
    this.shownIds.delete(id);
    for (const key of [...this.shownIds]) {
      if (key.endsWith(`:${id}`)) this.shownIds.delete(key);
    }
  }

  private hasAdvisorsEnabled(state: GameState): boolean {
    return Object.values(state.settings.advisorsEnabled).some(v => v);
  }
}

/** Get the list of advisor message IDs (for testing) */
export function getAdvisorMessageIds(): string[] {
  return ADVISOR_MESSAGES.map(m => m.id);
}

/**
 * Fires an advisor tip when the fog lifts on a tile that has a resource.
 * Safe to call multiple times — SESSION_SHOWN_TIPS prevents duplicate messages
 * per resource type per session.
 *
 * @param resourceId  The resource ID on the newly-visible tile (e.g. 'iron').
 * @param state       Current game state (for tech check).
 * @param bus         EventBus to emit the advisor message on.
 */
/**
 * Returns true if a tip was actually emitted (tip was not suppressed by
 * SESSION_SHOWN_TIPS or a disabled advisor). Callers can use this to avoid
 * flooding the player with multiple tips in the same visibility update.
 */
export function fireResourceDiscoveredTip(
  resourceId: string,
  state: GameState,
  bus: EventBus,
): boolean {
  const tipId = `resource-discovered-${resourceId}`;
  if (SESSION_SHOWN_TIPS.has(tipId)) return false;

  const civ = state.civilizations[state.currentPlayer];
  if (!civ) return false;

  if (!state.settings?.advisorsEnabled?.explorer) return false;
  const explorerDisabledUntil = civ.advisorDisabledUntil?.explorer;
  if (explorerDisabledUntil !== undefined && explorerDisabledUntil >= state.turn) return false;

  SESSION_SHOWN_TIPS.add(tipId);

  const resourceDef = RESOURCE_DEFINITIONS.find(d => d.id === resourceId);
  const resourceName = resourceDef?.name ?? resourceId;
  const hasTech = resourceDef ? civ.techState.completed.includes(resourceDef.tech) : false;

  let message: string;
  if (hasTech) {
    const impMap: Record<string, string> = {
      mine: 'Mine', pasture: 'Pasture', camp: 'Camp',
      plantation: 'Plantation', quarry: 'Quarry', oil_well: 'Oil Well',
    };
    const reqImp = resourceDef?.requiredImprovement;
    const impName = reqImp ? (impMap[reqImp] ?? reqImp) : 'improvement';
    message = `We spotted ${resourceName} nearby! `
            + `Build a ${impName} there to claim it — or train an Expedition to plant a Resource Outpost!`;
  } else {
    const techId = resourceDef?.tech ?? 'unknown tech';
    message = `Scouts report an unknown deposit nearby. Our scholars say we need `
            + `${techId} to make use of it.`;
  }

  bus.emit('advisor:message', {
    advisor: 'explorer',
    message,
    icon: '🗺️',
  });
  return true;
}

/**
 * #974: the first time the player bombards a city, teach the loop the mechanic depends on.
 *
 * Bombarding is only ever a means to an end -- it can never capture -- and the payoff (a
 * wrecked city is easier to storm) is a number in a preview the player may never have opened.
 * Without this the first siege reads as "I hit it and nothing happened". Fires once per
 * session via SESSION_SHOWN_TIPS, and respects the Warchief advisor toggle like every other
 * tip here.
 */
export function fireFirstBombardmentTip(state: GameState, bus: EventBus): boolean {
  const tipId = 'first-city-bombardment';
  if (SESSION_SHOWN_TIPS.has(tipId)) return false;
  const civ = state.civilizations[state.currentPlayer];
  if (!civ) return false;
  if (!state.settings?.advisorsEnabled?.warchief) return false;
  const warchiefDisabledUntil = civ.advisorDisabledUntil?.warchief;
  if (warchiefDisabledUntil !== undefined && warchiefDisabledUntil >= state.turn) return false;

  SESSION_SHOWN_TIPS.add(tipId);
  bus.emit('advisor:message', {
    advisor: 'warchief',
    message: 'Bombarding wears a city down but never takes it. '
      + 'Keep shelling to weaken its defenses, then move a soldier in to capture it. '
      + 'Hold siege repeats the bombardment for you each turn.',
    icon: '🏹',
  });
  return true;
}
