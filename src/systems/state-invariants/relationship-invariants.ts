import type { GameState } from '@/core/types';
import { classifyOwner } from '@/core/owner-kind';
import { BUILDINGS } from '@/systems/city-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getBlockingMapEntityAt } from '@/systems/unit-movement-legality';
import { isUnitOnEnterableTerrain } from '@/systems/unit-spawn-placement';
import { isPassableForParams, movementStepCostParamsForType } from '@/systems/unit-movement-cost';
import { hexKey } from '@/systems/hex-utils';
import { hexNeighbors } from '@/systems/deterministic-hex-plane';
import { isBasedAirUnit } from '@/systems/air-base-state';
import { buildUnitOccupancy } from '@/systems/unit-occupancy';
import { validateReserveLedger } from '@/systems/resource-reserve-system';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { assertEliminatedCivHasNoLiveEntities, scanOpponentAIPortfolioDanglingUnitRefs } from './eliminated-civ-areas';
import { invariantViolated, majorCivIds, ownerKind } from './invariant-support';

/** #1006 / #1003 — two-sided relationships and references between civs, minor civs and their records. */

/**
 * Vassalage reciprocity (#1054, #1003): a depth-1 star, both directions
 * agree, no self-vassalage. `normalizeVassalage` (a `CORRUPTION_REPAIRS`
 * entry, `src/storage/vassalage-normalization.ts`) repairs exactly these
 * shapes on every *load* — but that is a save-corruption backstop, not a
 * live-bug catcher. #1054's actual bug (an overlord's peace not freeing its
 * vassals from the same war) was a live, in-session defect a load-time
 * repair could never have caught; this assert is the missing test-time
 * counterpart, the same role `assertBilateralWar` plays for war state.
 *
 * Deliberately narrower than `normalizeVassalage`'s full repair scope: this
 * checks only the graph shape (reciprocity, depth-1 star, dedup, live ids),
 * not whether a live `vassalage`-type treaty backs the relationship or
 * whether `protectionTimers` entries are individually legal — those are
 * load-time corruption-repair concerns, a different layer, the same way
 * `assertBilateralWar` does not re-check `diplomacy.events`.
 */
export function assertVassalageReciprocity(state: GameState): void {
  const civIds = new Set(majorCivIds(state));
  const problems: string[] = [];

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const overlord = civ.diplomacy?.vassalage?.overlord;
    if (overlord == null) continue;

    if (overlord === civId) {
      problems.push(`"${civId}" is its own overlord`);
      continue;
    }
    if (!civIds.has(overlord)) {
      problems.push(`"${civId}" claims overlord "${overlord}" which is an unknown civ "${overlord}"`);
      continue;
    }
    const overlordVassals = state.civilizations[overlord].diplomacy?.vassalage?.vassals ?? [];
    if (!overlordVassals.includes(civId)) {
      problems.push(`"${civId}" claims overlord "${overlord}" but "${overlord}" does not list "${civId}" as a vassal`);
    }
  }

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const vassals = civ.diplomacy?.vassalage?.vassals ?? [];
    const seen = new Set<string>();
    for (const vassalId of vassals) {
      if (seen.has(vassalId)) {
        problems.push(`"${civId}" lists duplicate vassal entry "${vassalId}"`);
        continue;
      }
      seen.add(vassalId);

      if (!civIds.has(vassalId)) {
        problems.push(`"${civId}" lists vassal "${vassalId}" which is an unknown civ "${vassalId}"`);
        continue;
      }
      const vassalOverlord = state.civilizations[vassalId].diplomacy?.vassalage?.overlord;
      if (vassalOverlord !== civId) {
        problems.push(`"${civId}" lists "${vassalId}" as a vassal but "${vassalId}" does not have "${civId}" as its overlord`);
        continue;
      }
      // Depth-1 star: an overlord has no overlord of its own, and a vassal
      // has no vassals of its own (see `.claude/rules/diplomacy-war.md#an-overlord-controls-its-vassals-war-and-peace-1054`).
      const overlordOfOverlord = civ.diplomacy?.vassalage?.overlord;
      if (overlordOfOverlord != null) {
        problems.push(`"${civId}" is an overlord of "${vassalId}" but itself has an overlord ("${overlordOfOverlord}")`);
      }
      const vassalsOfVassal = state.civilizations[vassalId].diplomacy?.vassalage?.vassals ?? [];
      if (vassalsOfVassal.length > 0) {
        problems.push(`"${vassalId}" is a vassal of "${civId}" but itself has vassals: ${vassalsOfVassal.join(', ')}`);
      }
    }
  }

  if (problems.length > 0) throw invariantViolated('vassalage-reciprocity', problems);
}

/**
 * Treaty reciprocity (#1003): `signTreaty` (`diplomacy-system.ts`) writes a
 * `Treaty` record onto exactly ONE side's `diplomacy.treaties` array — its
 * own comment says "Both sides must be signed for a complete treaty," i.e. a
 * correct caller calls it twice. That is the identical single-side-write
 * shape `declareWar`/`makePeace` had before #995, and this is the same
 * test-time backstop `assertBilateralWar` provides for war state: every
 * treaty a civ records must have a matching record on the other side (same
 * type), and no civ holds a duplicate same-type treaty with the same
 * partner (mirrors the vassalage assert's duplicate-vassal-entry check
 * above). Deliberately does not compare `turnsRemaining` between the two
 * sides — in normal play they stay numerically identical (`tickTreaties`
 * runs once per living civ inside the same unconditional per-turn loop, so
 * both copies decrement together), but asserting exact equality here would
 * couple this structural-reciprocity check to turn-processing order/timing
 * rather than to the shape that actually matters: a treaty existing on only
 * one side, or disagreeing on `type`, is the dangerous bug class this exists
 * to catch.
 */
export function assertTreatyReciprocity(state: GameState): void {
  const civIds = new Set(majorCivIds(state));
  const problems: string[] = [];

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const seen = new Set<string>();
    for (const treaty of civ.diplomacy?.treaties ?? []) {
      if (treaty.civA !== civId) {
        problems.push(`"${civId}" holds a treaty record whose civA is "${treaty.civA}", not itself`);
        continue;
      }
      if (treaty.civB === civId) {
        problems.push(`"${civId}" holds a treaty with itself`);
        continue;
      }
      if (!civIds.has(treaty.civB)) {
        problems.push(`"${civId}" holds a treaty with unknown civ "${treaty.civB}"`);
        continue;
      }

      const pairKey = `${treaty.type}:${treaty.civB}`;
      if (seen.has(pairKey)) {
        problems.push(`"${civId}" holds a duplicate ${treaty.type} treaty with "${treaty.civB}"`);
        continue;
      }
      seen.add(pairKey);

      const otherTreaties = state.civilizations[treaty.civB].diplomacy?.treaties ?? [];
      const hasMirror = otherTreaties.some(t => t.civA === treaty.civB && t.civB === civId && t.type === treaty.type);
      if (!hasMirror) {
        problems.push(`"${treaty.civB}" has no matching ${treaty.type} treaty back to "${civId}"`);
      }
    }
  }

  if (problems.length > 0) throw invariantViolated('treaty-reciprocity', problems);
}

/**
 * National-project empire-uniqueness (#1080, follow-up from #1003): a
 * `uniquePerEmpire` national-project building must never be simultaneously
 * present — built or queued, in any combination — in more than one city
 * owned by the same civ. `builtNationalProjects` cannot itself expose a
 * "built in two cities" duplicate (it is keyed `${civId}:${buildingId}`, so a
 * second completion silently overwrites the first record) — this asserts
 * directly against each civ's owned cities' `buildings`/`productionQueue`
 * arrays, the only place a duplicate can actually be observed. Scoped to
 * major civs (`state.civilizations`) only, matching every national-project
 * helper (`getReservedNationalProjectKeys`, `getActiveNationalProjectsForCiv`,
 * …) which are all civId-keyed; national projects are not part of the
 * minor-civ production catalog.
 *
 * Deliberately does NOT flag the same item appearing twice within one city's
 * own `productionQueue` — that is a same-city duplicate-queue-entry shape,
 * not a cross-city empire-uniqueness violation, and is out of this
 * invariant's scope.
 */
export function assertNationalProjectUniqueness(state: GameState): void {
  const problems: string[] = [];

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const builtIn = new Map<string, Set<string>>();
    const queuedIn = new Map<string, Set<string>>();

    for (const cityId of civ.cities) {
      const city = state.cities[cityId];
      if (!city || city.owner !== civId) continue; // ownership drift is #997's invariant, not this one

      for (const buildingId of city.buildings) {
        const building = BUILDINGS[buildingId];
        if (!building?.nationalProject || !building.uniquePerEmpire) continue;
        const set = builtIn.get(buildingId) ?? new Set<string>();
        set.add(cityId);
        builtIn.set(buildingId, set);
      }
      for (const itemId of city.productionQueue) {
        const building = BUILDINGS[itemId];
        if (!building?.nationalProject || !building.uniquePerEmpire) continue;
        const set = queuedIn.get(itemId) ?? new Set<string>();
        set.add(cityId);
        queuedIn.set(itemId, set);
      }
    }

    for (const [buildingId, cityIds] of builtIn) {
      if (cityIds.size > 1) {
        problems.push(`civ "${civId}" has unique national project "${buildingId}" built in multiple cities: ${[...cityIds].join(', ')}`);
      }
    }
    for (const [buildingId, cityIds] of queuedIn) {
      if (cityIds.size > 1) {
        problems.push(`civ "${civId}" has unique national project "${buildingId}" queued in multiple cities: ${[...cityIds].join(', ')}`);
      }
    }
    for (const [buildingId, builtCityIds] of builtIn) {
      const queuedElsewhere = [...(queuedIn.get(buildingId) ?? [])].filter(cityId => !builtCityIds.has(cityId));
      if (queuedElsewhere.length > 0) {
        problems.push(`civ "${civId}" has unique national project "${buildingId}" already built in ${[...builtCityIds].join(', ')} but also queued in ${queuedElsewhere.join(', ')}`);
      }
    }
  }

  if (problems.length > 0) throw invariantViolated('national-project-uniqueness', problems);
}

/**
 * Marketplace civ references (#1083, follow-up from #1003):
 * `marketplace.tradeRoutes[].foreignCivId` and `marketplace.purchasedResources[].civId`
 * must each name a civ that actually exists — regardless of elimination status.
 * `ELIMINATED_CIV_AREAS.marketplace` already catches a reference to a civ that
 * WAS real but has since been eliminated (a teardown-only check, gated behind
 * "at least one civ is eliminated"); this is the distinct, general
 * counterpart it was missing: a reference that never named a real civ at all
 * (e.g. a copy/paste or key-collision bug) is invisible to that elimination
 * scan and had no live-state assert anywhere.
 *
 * `foreignCivId` is deliberately checked against BOTH `state.civilizations`
 * AND `state.minorCivs` (`ownerKind`, shared with `assertCityRosters` above)
 * — verified against `trade-system.ts`: `getRouteDiplomacy` explicitly reads
 * `state.minorCivs[foreignCivId]`, and a route's `foreignCivId` is set from
 * `toCity.owner`, which is legitimately a minor-civ id whenever the
 * destination city belongs to a city-state. The issue's own "fix direction"
 * text says "names a civ that exists in `state.civilizations`" — that is
 * wrong for trade routes specifically (see `.claude/rules/spec-fidelity.md`'s
 * "Specs Can Be Stale" note); verified against the actual code rather than
 * carried forward.
 *
 * `purchasedResources[].civId`, by contrast, IS major-civ-only: confirmed via
 * `performBuyResourceAccess` (`resource-acquisition-system.ts`), which reads
 * `state.civilizations[buyerCivId]` and returns the state unchanged if that
 * civ does not exist there — a minor civ can never be a purchase's `civId`.
 */
export function assertMarketplaceReferences(state: GameState): void {
  const problems: string[] = [];
  const marketplace = state.marketplace;
  if (!marketplace) return;

  for (const route of marketplace.tradeRoutes ?? []) {
    if (route.foreignCivId === undefined) continue;
    if (ownerKind(state, route.foreignCivId) === 'other') {
      problems.push(`trade route "${route.id}" names foreignCivId "${route.foreignCivId}" which is not a known civ or minor civ`);
    }
  }

  for (const entry of marketplace.purchasedResources ?? []) {
    if (!state.civilizations[entry.civId]) {
      problems.push(`purchasedResources has an entry for "${entry.civId}" which is not a known civ`);
    }
  }

  if (problems.length > 0) throw invariantViolated('marketplace-references', problems);
}

/**
 * `opponentAI` portfolio integrity for every LIVING civ (#1081, follow-up
 * from #1003): `ELIMINATED_CIV_AREAS.opponentAI` already catches a dangling
 * unit reference left behind by an eliminated civ's portfolio — but that
 * scan is a no-op unless at least one civ in the save is eliminated
 * (`assertEliminatedCivHasNoLiveEntities` returns early otherwise), so a
 * *living* civ whose plan still names a unit that died in ordinary combat
 * this round — or, more subtly, a unit that was captured and changed owner
 * without being destroyed (`combat-reward-system.ts`'s "prize crew"
 * mechanic) — had no assert covering it at all. This is the general
 * counterpart: it runs unconditionally, for every `opponentAI.majorCivs`
 * entry regardless of elimination status, via the same
 * `scanOpponentAIPortfolioDanglingUnitRefs` scan `ELIMINATED_CIV_AREAS.opponentAI`
 * uses — one scan, two callers, per #1081's explicit "don't duplicate the
 * logic" direction.
 *
 * Also covers `opponentAI.barbarianHomeCampByUnitId`: every key must resolve
 * to a live unit still owned by `'barbarian'` — a captured barbarian (turned
 * into a player/AI unit) or a dead one must not linger as a stale key.
 *
 * In normal play this invariant is expected to hold by the end of every
 * processed round: `processAIUpgrades` (`ai-upgrades.ts`) and the tactical
 * execution loop in `ai-major-turn.ts` both self-prune `assignedUnitIds` /
 * `upgradeRoutesByUnitId` for existence AND ownership every time a civ's own
 * AI turn runs, and `processPurposefulBarbarians` (`barbarian-system.ts`)
 * does the same for `barbarianHomeCampByUnitId` every round. A failure here
 * is therefore a genuine regression in one of those self-healing paths, not
 * an expected transient — see #1003's own catalog entry for why this had no
 * demonstrated break before now.
 */
export function assertOpponentAIPortfolioIntegrity(state: GameState): void {
  const problems: string[] = [];
  const ai = state.opponentAI;
  if (!ai) return;

  const liveUnitIds = new Set(Object.keys(state.units));
  for (const [ownerId, portfolio] of Object.entries(ai.majorCivs ?? {})) {
    problems.push(...scanOpponentAIPortfolioDanglingUnitRefs(state, ownerId, portfolio, liveUnitIds));
  }

  for (const [unitId, campId] of Object.entries(ai.barbarianHomeCampByUnitId ?? {})) {
    const unit = state.units[unitId];
    if (!unit) {
      problems.push(`opponentAI.barbarianHomeCampByUnitId references unit "${unitId}" (camp "${campId}") which does not exist`);
    } else if (unit.owner !== 'barbarian') {
      problems.push(`opponentAI.barbarianHomeCampByUnitId references unit "${unitId}" (camp "${campId}") which is now owned by "${unit.owner}"`);
    }
  }

  if (problems.length > 0) throw invariantViolated('opponentAI-portfolio-integrity', problems);
}

/**
 * Final-state blocking-occupancy invariant (#994): after any successful action, no unit may
 * sit on a tile a canonical movement-legality check would refuse to place it on. Reuses the
 * exact two primitives ordinary movement / transport unload / paradrop / air assault already
 * resolve legality through — `getBlockingMapEntityAt` (foreign city / barbarian camp / pirate
 * coastal-enclave, `.claude/rules/movement-actions.md`) and `buildUnitOccupancy`'s owner-based
 * stacking rule (`unit-occupancy.ts`) — rather than re-deriving either rule a third time here.
 *
 * Historical regressions this is the final-state net for: #843 (foreign city), #845 (barbarian
 * camp), #965 (pirate coastal-enclave), #970 (airborne landing / transport unload bypassing the
 * blocking-entity check entirely). All four are now caught at legality-check time by their own
 * executor (see `.claude/rules/movement-actions.md`'s sibling-action table); this assert exists
 * to catch a *fifth* executor that grows without consulting it, the same role `assertBilateralWar`
 * plays for a new diplomacy caller that forgets to update both sides.
 *
 * Transported cargo (`unit.transportId`) and based aircraft (`isBasedAirUnit`) are not occupying
 * map units (`.claude/rules/transport-cargo.md`'s two-carriage-model sections) —
 * skipped here exactly as `buildUnitOccupancy` already skips them for movement's own stacking
 * check, so a carrier's air wing or a transport's cargo manifest never double-reports the same
 * tile its hull already covers.
 *
 * A spy is no exception: it never stands on a city it does not own, allied or not. It works on a
 * city from the adjacent tile, and a successful infiltration takes it off the map (#1693).
 * `getBlockingMapEntityAt` already treats every such city as blocking a spy, so this check needs
 * no spy branch of its own.
 */
export function assertNoIllegalBlockingOccupancy(state: GameState): void {
  const problems: string[] = [];
  const occupancy = buildUnitOccupancy(state.units);

  for (const [unitId, unit] of Object.entries(state.units)) {
    if (unit.transportId || isBasedAirUnit(unit)) continue;
    const blocker = getBlockingMapEntityAt(state, unit, unit.position);
    if (blocker) {
      problems.push(
        `unit "${unitId}" (owner "${unit.owner}") sits on tile (${unit.position.q},${unit.position.r}) blocked by ${blocker.reason} "${blocker.entityId}"`,
      );
    }
  }

  for (const unitIds of Object.values(occupancy.unitIdsByHex)) {
    const owners = new Set(unitIds.map(id => occupancy.ownersByUnitId[id]));
    if (owners.size > 1) {
      const position = state.units[unitIds[0]].position;
      problems.push(
        `tile (${position.q},${position.r}) holds units from ${owners.size} different owners: ${unitIds.map(id => `"${id}" (${occupancy.ownersByUnitId[id]} ${state.units[id].type})`).join(', ')}`,
      );
    }
  }

  if (problems.length > 0) throw invariantViolated('no-illegal-blocking-occupancy', problems);
}

/**
 * Every unit on the map stands on terrain its type can enter (`isUnitOnEnterableTerrain`: the
 * movement step-cost model plus a ship in its own port): no ship on land, no coast-only hull on open
 * ocean, pirates included. Cargo aboard a ship and based aircraft are not map units and are skipped,
 * as for occupancy.
 *
 * One state is deliberately tolerated: a land unit on water **beside land**. The game has a
 * designed recovery for it (#447, `unit-water-recovery.ts`): the unit stays selectable and is
 * guided to an amber land tile, so an older save that holds one plays on. A land unit in open
 * water with no adjacent land is corruption and fails here; the spawn paths that used to produce
 * it are guarded where units are created (`unit-spawn-placement.ts` and the createUnit pin in
 * `architecture-boundaries.test.ts`), not here.
 */
export function assertUnitsOnEnterableTerrain(state: GameState): void {
  const problems: string[] = [];
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (unit.transportId || isBasedAirUnit(unit)) continue;
    if (isUnitOnEnterableTerrain(state, unit)) continue;
    const terrain = state.map.tiles[hexKey(unit.position)]?.terrain ?? 'no tile';
    // #1725: #447 only warrants a land unit on water while it can actually get ashore.
    // A land unit in open water with no adjacent land is corruption, not a recoverable state.
    const landOnWater = (UNIT_DEFINITIONS[unit.type]?.domain ?? 'land') === 'land'
      && (terrain === 'coast' || terrain === 'ocean');
    if (landOnWater) {
      const params = movementStepCostParamsForType(unit.type);
      const hasLandEscape = hexNeighbors(unit.position).some(coord => {
        const neighbourTerrain = state.map.tiles[hexKey(coord)]?.terrain;
        return neighbourTerrain !== undefined
          && neighbourTerrain !== 'coast'
          && neighbourTerrain !== 'ocean'
          && isPassableForParams(params, neighbourTerrain);
      });
      if (hasLandEscape) continue;
    }
    problems.push(`unit "${unitId}" (${unit.owner} ${unit.type}) stands on ${terrain} at (${unit.position.q},${unit.position.r}), which it cannot enter`);
  }
  if (problems.length > 0) throw invariantViolated('units-on-enterable-terrain', problems);
}

/**
 * An `isEliminated` civ holds no live entities and no active obligations
 * anywhere in `GameState` — not just no owned cities/units/wars, but nothing in
 * espionage, AI planning, crises, trade, the minor-civ layer, and so on. The
 * exhaustive rule and its declared per-area catalogue (`ELIMINATED_CIV_AREAS`,
 * a `Record<keyof GameState, …>` so a new field cannot dodge classification)
 * live in `./eliminated-civ-areas`; `eliminated-civ-invariant.test.ts` owns the
 * coverage meta-test and the allowed-historical-record classification. (#1001)
 */
export { assertEliminatedCivHasNoLiveEntities };
/** Back-compat alias — same check, older name used by existing tests + `SAVE_STATE_INVARIANTS`. */
export const assertNoEliminatedCivEntities = assertEliminatedCivHasNoLiveEntities;

/**
 * A graduated city-state (#497) is history, and the civilization it became is its only successor. The record
 * is destroyed and holds nothing; its city belongs to the new civilization and appears in that civ's roster;
 * the civilization points back at the record that points at it; and nothing live still names the old id as a
 * league member, coalition member or war opponent. Pairs the two directions so neither can drift alone.
 */
export function assertMinorCivGraduationIntegrity(state: GameState): void {
  const problems: string[] = [];
  for (const [minorCivId, mc] of Object.entries(state.minorCivs ?? {})) {
    if (!mc.graduation) continue;
    const civ = state.civilizations[mc.graduation.civId];
    if (!mc.isDestroyed) problems.push(`graduated ${minorCivId} is not marked destroyed`);
    if (mc.units.length > 0) problems.push(`graduated ${minorCivId} still lists units`);
    if (Object.keys(mc.activeQuests).length > 0) problems.push(`graduated ${minorCivId} still has active quests`);
    if (Object.keys(mc.chainStatusByCiv).length > 0) problems.push(`graduated ${minorCivId} still holds quest-chain status`);
    if (!civ) {
      problems.push(`graduated ${minorCivId} points at missing civilization ${mc.graduation.civId}`);
      continue;
    }
    if (civ.graduatedFrom?.minorCivId !== minorCivId) problems.push(`${civ.id} does not point back at ${minorCivId}`);
    if (classifyOwner(civ.id) !== 'major') problems.push(`${civ.id} does not classify as a major civilization`);
    const city = state.cities[mc.cityId];
    if (!city) problems.push(`graduated ${minorCivId} lost its city ${mc.cityId}`);
    else if (city.owner !== civ.id && civ.isEliminated !== true) {
      problems.push(`${mc.cityId} is owned by ${city.owner}, not by its graduate ${civ.id}`);
    }
    for (const league of Object.values(state.minorCivLeagues?.leagues ?? {})) {
      if (league.memberIds.includes(minorCivId)) problems.push(`league ${league.id} still lists graduated ${minorCivId}`);
    }
    for (const coalition of Object.values(state.minorCivCoalitions ?? {})) {
      if (coalition.memberIds.includes(minorCivId)) problems.push(`coalition ${coalition.id} still lists graduated ${minorCivId}`);
    }
    for (const other of Object.values(state.civilizations)) {
      if (other.diplomacy.atWarWith.includes(minorCivId)) problems.push(`${other.id} is still at war with graduated ${minorCivId}`);
    }
  }
  for (const civ of Object.values(state.civilizations)) {
    if (!civ.graduatedFrom) continue;
    const mc = state.minorCivs?.[civ.graduatedFrom.minorCivId];
    if (!mc) problems.push(`${civ.id} graduated from missing ${civ.graduatedFrom.minorCivId}`);
    else if (mc.graduation?.civId !== civ.id) problems.push(`${civ.graduatedFrom.minorCivId} does not point at its graduate ${civ.id}`);
  }
  if (problems.length > 0) throw invariantViolated('minor-civ-graduation-integrity', problems);
}

/**
 * #1693 Grand Contests: one contest at a time, and every row names a real civilization. A published standing exists
 * only for an entrant (standings are a once-per-round snapshot of the entrants), an entrant never has a negative gift,
 * and its wealth is at least 1 so its share is always defined. An award may name an eliminated civilization (it is
 * chronicle), but never one that does not exist.
 */
export function assertGrandContestIntegrity(state: GameState): void {
  const contests = state.grandContests;
  if (!contests) return;
  const problems: string[] = [];
  const active = Object.values(contests.active);
  if (active.length > 1) problems.push(`at most one active contest is allowed, found ${active.map(c => c.id).join(', ')}`);
  for (const contest of active) {
    for (const [civId, row] of Object.entries(contest.entrants)) {
      if (!state.civilizations[civId]) problems.push(`${contest.id} entrant names missing civilization "${civId}"`);
      if (row.civId !== civId) problems.push(`${contest.id} entrant keyed "${civId}" says it is "${row.civId}"`);
      if (!(row.donated >= 0)) problems.push(`${contest.id} entrant "${civId}" donated ${row.donated}`);
      if (!(row.wealth >= 1)) problems.push(`${contest.id} entrant "${civId}" has wealth ${row.wealth}`);
    }
    for (const civId of Object.keys(contest.published)) {
      if (!contest.entrants[civId]) problems.push(`${contest.id} published row "${civId}" has no entrant`);
    }
  }
  for (const award of contests.awards) {
    if (!state.civilizations[award.civId]) {
      problems.push(`award ${award.contestId}#${award.edition} names missing civilization "${award.civId}"`);
    }
  }
  if (problems.length > 0) throw invariantViolated('grand-contest-integrity', problems);
}

/** Historical facts may outlive their actors. Unconcluded records, however,
 * must still describe living combatants with actual opposing war edges.
 * Legacy wars without a historical record are intentionally not backfilled. */
export function assertActiveWarHistoryIntegrity(state: GameState): void {
  const problems: string[] = [];
  for (const record of Object.values(state.wars ?? {})) {
    if (record.endTurn !== undefined) continue;
    const active = record.participants.filter(p => p.leftTurn === undefined);
    for (const participant of active) {
      const civ = state.civilizations[participant.civId];
      if (!civ || !getCivilizationLiveness(state, participant.civId).living) {
        problems.push(`${record.id} has nonliving active participant ${participant.civId}`);
        continue;
      }
      if (!active.some(other => other.side !== participant.side
        && civ.diplomacy.atWarWith.includes(other.civId)
        && state.civilizations[other.civId]?.diplomacy.atWarWith.includes(participant.civId))) {
        problems.push(`${record.id} has active participant ${participant.civId} without an opposing war`);
      }
    }
    if (active.length === 0) problems.push(`${record.id} is active without combatants`);
  }
  if (problems.length) throw invariantViolated('active-war-history', problems);
}

/**
 * #1506 MR09 — a reserve ledger must stay structurally valid, and every city's active commitment must
 * point at reservations its own owner actually holds. This is what catches a migration that grants to
 * the wrong occurrence, leaves a dangling reservation id, or lets committed provenance exceed stock.
 */
export function assertMaterialReserveIntegrity(state: GameState): void {
  const problems: string[] = [];
  for (const [civId, ledger] of Object.entries(state.materialReservesByCiv ?? {})) {
    for (const error of validateReserveLedger(ledger)) problems.push(`civ "${civId}" ledger: ${error}`);
  }
  for (const city of Object.values(state.cities)) {
    const commitment = city.productionMaterials?.commitment;
    if (!commitment) continue;
    const ledger = state.materialReservesByCiv?.[city.owner];
    if (!ledger) {
      problems.push(`city "${city.id}" holds a material commitment but "${city.owner}" has no ledger`);
      continue;
    }
    if (commitment.ref.cityId !== city.id || commitment.ref.ownerCivId !== city.owner) {
      problems.push(`city "${city.id}" commitment names ${commitment.ref.cityId}/${commitment.ref.ownerCivId}`);
    }
    if (commitment.ref.occurrence !== city.productionMaterials?.activeOccurrence) {
      problems.push(`city "${city.id}" commitment occurrence ${commitment.ref.occurrence} != active ${city.productionMaterials?.activeOccurrence}`);
    }
    for (const reservationId of commitment.reservationIds) {
      const reservation = ledger.reservations.find(candidate => candidate.id === reservationId);
      if (!reservation) {
        problems.push(`city "${city.id}" commitment references missing reservation "${reservationId}"`);
        continue;
      }
      if (reservation.consumer?.cityId !== city.id || reservation.consumer?.occurrence !== commitment.ref.occurrence) {
        problems.push(`reservation "${reservationId}" does not belong to city "${city.id}" occurrence ${commitment.ref.occurrence}`);
      }
    }
  }
  if (problems.length > 0) throw invariantViolated('material-reserves', problems);
}
