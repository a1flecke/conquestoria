import type { ActiveCrisis, GameState, HexCoord, CrisisArchetype } from '@/core/types';
import { getVisibility } from '@/domain/visibility';
import { getCrisisFlavor, getCrisisDisplayName } from './crisis-flavor-definitions';
import { resolveCivilizationEra } from '@/domain/research';
import { resolvePressureSeverityForCiv, resolveWorldPressureFlags } from '@/domain/civs';
import { getStampedeStatusForViewer } from './stampede-system';
import { getRogueElephantHostStatusForViewer } from './rogue-elephant-host-system';

export interface WorldPressureCityBadge {
  cityId: string;
  coord: HexCoord;
  archetype: CrisisArchetype;
}

export interface WorldPressureStatusLine {
  civId: string;
  crisisId: string;
  archetype: CrisisArchetype;
  text: string; // e.g. "Suffering: Red Tide outbreak — 3 cities, 4 turns"
  // #526 MR7 exploit_weakness: severity + infected-city-name intel, present only when
  // the viewer has completed diplomatic-networks (spec §Interactions "Full crisis
  // intel on known civs"). Base text above is always visible once aiPressureVisibility
  // is on -- this is the additional gated detail.
  detail?: string;
}

export interface WorldPressurePresentation {
  cityBadges: WorldPressureCityBadge[];
  statusLinesByCivId: Record<string, WorldPressureStatusLine>;
  /** The current viewer's own Stampede only; never opponent pressure intel. */
  ownStampedeStatus?: string;
  /** The current viewer's own Rogue Elephant Host only. */
  ownRogueElephantHostStatus?: string;
}

const EMPTY_PRESENTATION: WorldPressurePresentation = { cityBadges: [], statusLinesByCivId: {} };

const SEVERITY_LABEL: Record<'explorer' | 'standard' | 'veteran', string> = {
  explorer: 'Mild', standard: 'Standard', veteran: 'Severe',
};

// #526 MR7 exploit_weakness: severity tier (as experienced by the target civ) + the
// actual infected/devastated city names -- both are new information beyond the always-
// visible base status line, which only shows a bare city COUNT.
function buildExploitWeaknessDetail(state: GameState, crisis: ActiveCrisis): string {
  const severity = SEVERITY_LABEL[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
  const cityNames = crisis.cityIds
    .map(id => state.cities[id]?.name)
    .filter((name): name is string => Boolean(name));
  const cityList = cityNames.length > 0 ? cityNames.join(', ') : 'unknown cities';
  return `${severity}-level crisis. Affected cities: ${cityList}.`;
}

// Single viewer-safe read path for all AI-pressure UI (spec §Visibility). Every
// panel/renderer surface must go through this — never read state.activeCrises directly.
export function getWorldPressurePresentationForViewer(
  state: GameState,
  viewerCivId: string,
): WorldPressurePresentation {
  const flags = resolveWorldPressureFlags(state.settings);
  const viewer = state.civilizations[viewerCivId];
  if (!viewer || viewer.isEliminated) return EMPTY_PRESENTATION;
  const ownStampedeStatus = getStampedeStatusForViewer(state, viewerCivId)?.text;
  const ownRogueElephantHostStatus = getRogueElephantHostStatusForViewer(state, viewerCivId)?.text;
  if (!flags.aiPressureVisibility) {
    return ownStampedeStatus || ownRogueElephantHostStatus
      ? { ...EMPTY_PRESENTATION, ...(ownStampedeStatus ? { ownStampedeStatus } : {}), ...(ownRogueElephantHostStatus ? { ownRogueElephantHostStatus } : {}) }
      : EMPTY_PRESENTATION;
  }
  const known = new Set(viewer.knownCivilizations ?? []);

  const cityBadges: WorldPressureCityBadge[] = [];
  const statusLinesByCivId: Record<string, WorldPressureStatusLine> = {};

  for (const crisis of Object.values(state.activeCrises ?? {})) {
    const targetCivId = crisis.targetCivId;
    // The viewer's own crises are covered by their existing crisis UI (city panel).
    if (targetCivId === viewerCivId) continue;
    if (!known.has(targetCivId)) continue;
    const targetCiv = state.civilizations[targetCivId];
    if (!targetCiv || targetCiv.isEliminated) continue;

    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) continue;

    const displayName = getCrisisDisplayName(flavor, resolveCivilizationEra(targetCiv.techState.completed));
    const cityCount = crisis.cityIds.length;
    const turns = Number.isFinite(crisis.turnsInStage) ? Math.max(0, crisis.turnsInStage) : 0;
    statusLinesByCivId[targetCivId] = {
      civId: targetCivId,
      crisisId: crisis.id,
      archetype: crisis.archetype,
      text: `Suffering: ${displayName} — ${cityCount} ${cityCount === 1 ? 'city' : 'cities'}, ${turns} ${turns === 1 ? 'turn' : 'turns'}`,
      ...(viewer.techState.completed.includes('diplomatic-networks')
        ? { detail: buildExploitWeaknessDetail(state, crisis) }
        : {}),
    };

    for (const cityId of crisis.cityIds) {
      const city = state.cities[cityId];
      if (!city) continue;
      if (getVisibility(viewer.visibility, city.position) !== 'visible') continue;
      cityBadges.push({ cityId, coord: city.position, archetype: crisis.archetype });
    }
  }

  return { cityBadges, statusLinesByCivId, ...(ownStampedeStatus ? { ownStampedeStatus } : {}), ...(ownRogueElephantHostStatus ? { ownRogueElephantHostStatus } : {}) };
}
