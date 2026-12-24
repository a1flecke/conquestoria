import type { GameState, HexCoord } from '@/core/types';
import { withMajorCiv } from '@/systems/civilization-liveness';
import { EventBus } from '@/kernel/event-bus';
import { getNetworkUnitVisionBonus } from '@/systems/network-infrastructure-plans';
import {
  applyReconReveals,
  getCivCityVisionBonus,
  updateVisibility,
  revealMinorCivCities,
  applySharedVision,
  applySatelliteSurveillance,
  applyMassSurveillanceReveal,
} from '@/systems/fog-of-war';
import { getActiveNationalProjectsForCiv } from '@/systems/national-project-system';
import { getVisionBonus } from '@/systems/unit-modifier-system';
import { withCivilizationContactsFromVisibility } from '@/systems/discovery-system';
import { refreshLastSeenPresentationsForCiv } from '@/systems/last-seen-presentation';
import type { CivTurn, CivRoster } from './types';

/**
 * Recomputes the civ's fog of war from its units and cities, then applies recon, mass and satellite surveillance.
 */
export function refreshCivVision(state: GameState, turn: CivTurn, roster: CivRoster): GameState {
  let newState = state;
  const { civId, currentCivState } = turn;
  const { civUnits, cityPositions } = roster;

  // Update visibility
  {
    const live = newState.civilizations[civId];
    if (!live) return newState;
    const visionCompletedTechs = live.techState.completed;
    const visionActiveNPs = getActiveNationalProjectsForCiv(newState, civId);
    const { visibility: visionAfterUpdate } = updateVisibility(
      live.visibility,
      civUnits,
      newState.map,
      cityPositions,
      unit => getVisionBonus(unit.type, visionCompletedTechs, visionActiveNPs) + getNetworkUnitVisionBonus(newState, unit.id),
      getCivCityVisionBonus(newState, civId),
    );
    newState = withMajorCiv(newState, civId, current => ({ ...current, visibility: visionAfterUpdate }));
    newState = applyReconReveals(newState, civId);
  }

  // Read live: a tech finished earlier in this visit counts.
  if (newState.civilizations[civId]?.techState.completed.includes('mass-surveillance')) {
    newState = applyMassSurveillanceReveal(newState, civId);
  }

  for (const [targetCivId, turnsRemaining] of Object.entries(currentCivState.satelliteSurveillanceTargets ?? {})) {
    if (turnsRemaining > 0) {
      newState = applySatelliteSurveillance(newState, civId, targetCivId);
    }
  }
  return newState;
}

/**
 * Vision the civ is granted by others: minor-civ cities, friendly city-states, and allies under electric telegraph.
 */
export function shareMinorAndAlliedVision(state: GameState, turn: CivTurn): GameState {
  const { civId } = turn;
  const live = state.civilizations[civId];
  if (!live) return state;

  // Reveal minor civ cities near explored tiles
  const mcCityPositions = Object.values(state.minorCivs)
    .filter(mc => !mc.isDestroyed)
    .map(mc => state.cities[mc.cityId]?.position)
    .filter(Boolean) as HexCoord[];
  const beforeSharing = revealMinorCivCities(live.visibility, mcCityPositions, state.map);

  // Shared vision for friendly minor civs
  const sharedPositions: HexCoord[] = [];
  for (const mc of Object.values(state.minorCivs)) {
    if (mc.isDestroyed) continue;
    const rel = mc.diplomacy.relationships[civId] ?? 0;
    if (rel >= 30) {
      const mcPositions = [
        state.cities[mc.cityId]?.position,
        ...mc.units.map(uid => state.units[uid]?.position),
      ].filter(Boolean) as HexCoord[];
      sharedPositions.push(...mcPositions);
    }
  }

  // #524 MR1: electric-telegraph — allied major civs share vision around their cities.
  // One-directional per tech holder: your telegraph, your intel; the ally needs their own
  // tech to see yours.
  if (live.techState.completed.includes('electric-telegraph')) {
    const allies = live.diplomacy.treaties
      .filter(t => t.type === 'alliance')
      .map(t => (t.civA === civId ? t.civB : t.civA));
    for (const allyId of allies) {
      const allyCityPositions = (state.civilizations[allyId]?.cities ?? [])
        .map(cid => state.cities[cid]?.position)
        .filter(Boolean) as HexCoord[];
      sharedPositions.push(...allyCityPositions);
    }
  }
  const visibility = applySharedVision(beforeSharing, sharedPositions, state.map);
  return withMajorCiv(state, civId, current => ({ ...current, visibility }));
}

/**
 * Contact discovery must run AFTER every vision-granting source for this civ's
 * round has applied -- mass surveillance / satellite surveillance / minor-civ
 * shared vision / ally telegraph vision all run above and can be the ONLY
 * reason a foreign civ becomes visible this round. Running the sync earlier
 * (as this used to, immediately after the base updateVisibility call) meant a
 * contact only ever revealed through one of those later sources could never be
 * caught live: the next round's updateVisibility recomputes fog-of-war from
 * scratch, degrading that tile back to 'fog' before this same sync point runs
 * again, and the later sources re-promote it to 'visible' only after sync has
 * already passed -- forever missing it, every round, regardless of how many
 * rounds pass. Found via tests/simulation/long-horizon/campaign-continuity.test.ts's
 * save/reload determinism check: `normalizeLoadedState`'s unconditional
 * `refreshKnownCivilizations` sweep on every load has no such ordering problem,
 * so a save/reload could "discover" a contact live play could never reach.
 */
export function syncCivContacts(state: GameState, turn: CivTurn, bus: EventBus): GameState {
  let newState = state;
  const { civId } = turn;

  const synced = withCivilizationContactsFromVisibility(newState, civId);
  newState = synced.state;
  for (const contact of synced.contacts) {
    bus.emit('civilization:first-contact', contact);
  }
  newState = refreshLastSeenPresentationsForCiv(newState, civId);
  return newState;
}
