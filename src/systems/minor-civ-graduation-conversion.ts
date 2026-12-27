import type { Result } from '@/kernel/result';
import { workingStateOf } from '@/core/working-state';
import { autonomyForCivilizations } from '@/core/autonomy-state';
import { updateMajorCiv } from '@/systems/civilization-liveness';
import { requireIndex } from '@/systems/record-entry';
import type { ChainTransition } from '@/systems/quest-chain-system';
import type { Civilization, GameState, HexTile } from '@/core/types';
import { replaceCity } from '@/systems/city-ownership';
import { createDiplomacyState } from '@/systems/diplomacy-state';
import { hasDiscoveredMinorCiv, withCivilizationContact } from '@/systems/discovery-system';
import { retireMinorCiv } from '@/systems/minor-civ-diplomacy';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { getMinorCivCompletedTechBand } from '@/systems/minor-civ-economy-system';
import { evaluateMinorCivGraduationEligibility, countGraduatedCivilizations } from '@/systems/minor-civ-graduation';
import {
  GRADUATION_MAX_PER_GAME,
  type MinorCivGraduationIneligibleReason,
} from '@/systems/minor-civ-graduation-rules';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { createTechState } from '@/systems/tech-system';
import { withNewOwner } from '@/systems/unit-trained-movement-bonus';
import { settleStrandedUnits } from '@/systems/unit-spawn-placement';
import { hasOwnKey, invariant } from '@/systems/invariant';

/**
 * City-state graduation (#497), the conversion. One city-state becomes a major civilization in a single
 * step: either every write below happens on a clone and the new state is returned, or nothing changes and a
 * typed denial is returned. Nothing here decides *whether* a city-state should graduate (that is the
 * planner's call) or announces it (the caller emits events from the returned transition). Its one caller is the
 * `minor-civ-graduation` round phase, pinned by `minor-civ-graduation-conversion-has-one-live-caller`.
 *
 * What moves: the city (and its tiles), every living garrison unit (re-owned, never removed or recreated, so
 * no tile's occupancy changes). What is dropped: quests, alliances, regional grievances, coalition membership,
 * league membership, the minor-civ economy record. What the new civilization starts with: exactly the
 * technology the city-state already built with (no windfall), no gold, no research, and a relationship entry
 * with every other civilization, and contact with exactly the majors that had discovered the city-state. A city-state
 * at war never graduates (the evaluator's `at-war` gate), so no war needs carrying over; every stale reference to the
 * old id in a war list is scrubbed anyway. Treaties (a city-state has none) and presentation are later PRs.
 */

export type MinorCivGraduationDenial =
  | MinorCivGraduationIneligibleReason
  | 'graduation-cap-reached'
  | 'civ-id-taken';

export interface MinorCivGraduationTransition {
  minorCivId: string;
  civId: string;
  definitionId: string;
  turn: number;
  /** Alliances the graduating city-state held; each ended with the city-state's independence. */
  allianceTransitions: ChainTransition[];
  /** The garrison and any other living units, by id, that changed owner. */
  transferredUnitIds: string[];
  /** Living majors that had discovered the city-state before it graduated: the only civilizations told its name. */
  discovererCivIds: string[];
}

export type MinorCivGraduationResult = Result<{ state: GameState; transition: MinorCivGraduationTransition }, MinorCivGraduationDenial>;

export const GRADUATION_DENIAL_MESSAGES: Readonly<Record<MinorCivGraduationDenial, string>> = {
  'missing-minor-civ': 'That city-state does not exist.',
  destroyed: 'That city-state has already been conquered or has already graduated.',
  'unknown-definition': 'That city-state has no known definition.',
  'city-missing': 'That city-state no longer has a city.',
  'city-not-owned': 'That city-state no longer owns its city.',
  'age-unknown': 'The founding date of that city-state is not recorded.',
  'too-young': 'That city-state is too young to graduate.',
  'population-below-threshold': 'That city-state has not grown enough to graduate.',
  'too-few-buildings': 'That city-state has not built enough to graduate.',
  'at-war': 'A city-state at war cannot graduate.',
  'coalition-member': 'A city-state in a coalition cannot graduate.',
  'under-threat': 'A city-state under threat cannot graduate.',
  'league-mobilized': 'A city-state whose compact is preparing for a threat cannot graduate.',
  'graduation-cap-reached': 'No more city-states can graduate in this campaign.',
  'civ-id-taken': 'The civilization that city-state would become already exists.',
};

/** The id a graduated city-state's civilization gets. Unprefixed, so it classifies as a major civilization. */
export function getGraduateCivId(definitionId: string): string {
  return `grad-${definitionId}`;
}

function relationshipFor(state: GameState, minorCivId: string, otherCivId: string): number {
  const value = state.minorCivs[minorCivId]?.diplomacy.relationships[otherCivId];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Convert one eligible city-state into a major civilization. Preconditions are re-checked here, before the
 * first write, from the same evaluator the planner uses, so a caller cannot graduate a city-state the planner
 * would refuse. The input state is never modified.
 */
export function graduateMinorCiv(state: GameState, minorCivId: string): MinorCivGraduationResult {
  const evaluation = evaluateMinorCivGraduationEligibility(state, minorCivId);
  if (!evaluation.eligible) return { ok: false, reason: evaluation.reason };
  if (countGraduatedCivilizations(state) >= GRADUATION_MAX_PER_GAME) return { ok: false, reason: 'graduation-cap-reached' };

  const minorCiv = requireIndex(state.minorCivs, minorCivId);
  const definition = MINOR_CIV_DEFINITIONS.find(candidate => candidate.id === minorCiv.definitionId)!;
  const civId = getGraduateCivId(definition.id);
  if (state.civilizations[civId] || state.minorCivs[minorCivId]?.graduation) return { ok: false, reason: 'civ-id-taken' };

  const next = workingStateOf(state);
  const mc = requireIndex(next.minorCivs, minorCivId);
  const city = requireIndex(next.cities, mc.cityId);

  const allianceTransitions: ChainTransition[] = [];
  for (const [majorCivId, status] of Object.entries(mc.chainStatusByCiv)) {
    if (status.status === 'allied') {
      allianceTransitions.push({ type: 'alliance-broken', majorCivId, minorCivId, chainId: status.chainId });
    }
  }

  const transferredUnitIds = mc.units.filter(unitId => next.units[unitId] !== undefined);
  replaceCity(next, mc.cityId, { owner: civId });
  const tiles: Record<string, HexTile> = { ...next.map.tiles };
  for (const coord of city.ownedTiles) {
    const key = `${coord.q},${coord.r}`;
    const tile = tiles[key];
    if (tile && tile.owner === minorCivId) tiles[key] = { ...tile, owner: civId };
  }
  next.map = { ...next.map, tiles };

  // The city-state's own bookkeeping becomes history: independent in name only, holding nothing.
  retireMinorCiv(next, minorCivId);
  const { economy: _economy, ...retired } = requireIndex(next.minorCivs, minorCivId);
  next.minorCivs[minorCivId] = {
    ...retired, graduation: { turn: state.turn, civId }, units: [], regionalGrievanceByCiv: {},
  };

  for (const [coalitionId, coalition] of Object.entries(next.minorCivCoalitions ?? {})) {
    if (!coalition.memberIds.includes(minorCivId)) continue;
    const memberIds = coalition.memberIds.filter(memberId => memberId !== minorCivId);
    if (memberIds.length === 0) delete next.minorCivCoalitions![coalitionId];
    else next.minorCivCoalitions![coalitionId] = { ...coalition, memberIds };
  }

  const otherCivIds = Object.keys(next.civilizations);
  const diplomacy = createDiplomacyState([...otherCivIds, civId], civId, 0);
  for (const otherId of otherCivIds) {
    const value = relationshipFor(state, minorCivId, otherId);
    diplomacy.relationships[otherId] = value;
    updateMajorCiv(next, otherId, other => ({
      ...other,
      diplomacy: {
        ...other.diplomacy,
        relationships: { ...other.diplomacy.relationships, [civId]: value },
        // A war with the city-state ends with its independence; carrying it over is a later PR (#497 PR 4).
        atWarWith: other.diplomacy.atWarWith.filter(id => id !== minorCivId),
      },
    }));
  }

  // Judged on the state BEFORE conversion (discovery is defined for a living city-state). The same list records
  // contact below, tells the discoverers (presentation) and gates the diplomacy panel's "formerly a city-state" row.
  const discovererCivIds = Object.entries(state.civilizations)
    .filter(([otherId, other]) => !other.isEliminated && hasDiscoveredMinorCiv(state, otherId, minorCivId))
    .map(([otherId]) => otherId);

  const techState = { ...createTechState(), completed: getMinorCivCompletedTechBand(state, minorCivId) };
  const civilization: Civilization = {
    id: civId,
    name: definition.name,
    color: definition.color,
    isHuman: false,
    civType: 'generic',
    cities: [mc.cityId],
    units: transferredUnitIds,
    techState,
    gold: 0,
    visibility: { tiles: {}, lastSeen: {} },
    score: 0,
    diplomacy,
    graduatedFrom: { minorCivId, definitionId: definition.id, turn: state.turn, knownBy: [...discovererCivIds] },
  };
  next.civilizations[civId] = civilization;
  next.autonomyByCiv = autonomyForCivilizations(next.civilizations, next.autonomyByCiv);
  // After the civilization exists, so each garrison unit gets the movement bonus its new owner would train it with.
  const garrison = transferredUnitIds.map(id => [id, withNewOwner(next, requireIndex(next.units, id), civId)] as const);
  next.units = { ...next.units, ...Object.fromEntries(garrison) };

  // First contact (#497 PR 4): a living major that had already discovered the city-state keeps knowing it under
  // its new identity, in both directions, and nobody else gains contact from the change. Judged on the state
  // BEFORE conversion, because discovery is defined for a living city-state; later contact comes from sight, as
  // for any civilization. Recorded without a first-contact event: those civilizations already knew the place, and
  // telling them who it became is the presentation PR's job.
  let introduced: GameState = next;
  for (const otherId of discovererCivIds) introduced = withCivilizationContact(introduced, civId, otherId).state;

  // The garrison changed hands where it stood; one left on a tile its new owner may not hold steps out (#1698).
  const finalState = reconcileMinorCivLeagues(settleStrandedUnits(introduced, transferredUnitIds));
  invariant(
    hasOwnKey(finalState.minorCivs, minorCivId) && requireIndex(finalState.minorCivs, minorCivId).isDestroyed,
    'graduateMinorCiv: graduated minor civ must be marked destroyed',
    { minorCivId, civId },
  );
  invariant(hasOwnKey(finalState.civilizations, civId), 'graduateMinorCiv: new major civ missing', {
    minorCivId,
    civId,
  });
  invariant(
    hasOwnKey(finalState.cities, mc.cityId) && requireIndex(finalState.cities, mc.cityId).owner === civId,
    'graduateMinorCiv: capital city owner mismatch',
    { minorCivId, civId, cityId: mc.cityId },
  );
  for (const unitId of transferredUnitIds) {
    invariant(
      hasOwnKey(finalState.units, unitId) && requireIndex(finalState.units, unitId).owner === civId,
      'graduateMinorCiv: transferred unit ownership mismatch',
      { minorCivId, civId, unitId },
    );
  }

  return {
    ok: true,
    state: finalState,
    transition: {
      minorCivId,
      civId,
      definitionId: definition.id,
      turn: state.turn,
      allianceTransitions,
      transferredUnitIds,
      discovererCivIds,
    },
  };
}
