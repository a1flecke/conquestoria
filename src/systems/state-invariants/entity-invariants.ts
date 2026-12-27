import { requireIndex } from '@/systems/record-entry';
import type { AirBaseRef, GameState } from '@/core/types';
import { classifyOwner } from '@/kernel/owner-kind';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getTransportCapacity, getUnitCargoSize, isNavalTransportUnit } from '@/systems/transport-system';
import { getAirBaseCapacity, getAirBaseRoster } from '@/systems/air-operations-system';
import { invariantViolated, majorCivIds, ownerKind } from './invariant-support';
import { requireMajorCiv } from '@/systems/civilization-liveness';

/**
 * #1006 — shared cross-system structural invariants asserted by the
 * save-compatibility matrix after every `migrate → process a turn → save →
 * reload`. A migration can produce a JSON-valid object that the turn pipeline
 * then chokes on or silently corrupts; these catch the concrete shapes.
 *
 * Scope is deliberately narrow — structural reciprocity that a migration or
 * one turn of processing could plausibly break, not full gameplay validation.
 * The dedicated invariant issues expand each into an exhaustive / property
 * suite: #995 (bilateral war), #997 (city + unit rosters), #1000 (cargo
 * reciprocity AND carrier/city air-base integrity — two separate representations,
 * see each function), #1001 (eliminated-civ entities). Keep those issues the
 * source of truth for the *rules*; this file is the shared assertion the matrix
 * runs.
 *
 * Every function throws an `Error` whose message names the civ / entity ids
 * involved so a matrix failure points straight at the offending version.
 */

/**
 * The MAJOR-civ war invariant (#995): for every ordered pair of major civs,
 * `A.atWarWith ∋ B ⟺ B.atWarWith ∋ A`; no `atWarWith` array carries a
 * duplicate or a self-reference; a `classifyOwner === 'major'` id in an
 * `atWarWith` list is a live civ in the roster.
 *
 * A NON-major id (`mc-…` city-state, `barbarian`, …) is deliberately out of
 * scope — minor-civ war state legitimately rides the same array (see
 * `.claude/rules/game-systems.md#bilateral-diplomacy`), so it is only checked
 * for dedup / self-reference here, not reciprocity or roster membership.
 */
export function assertBilateralWar(state: GameState): void {
  const civIds = new Set(majorCivIds(state));
  const problems: string[] = [];

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const list = civ.diplomacy?.atWarWith ?? [];
    const seen = new Set<string>();
    for (const otherId of list) {
      if (seen.has(otherId)) {
        problems.push(`${civId}.diplomacy.atWarWith has duplicate entry "${otherId}"`);
        continue;
      }
      seen.add(otherId);

      if (otherId === civId) {
        problems.push(`${civId} is at war with itself ("${otherId}")`);
        continue;
      }
      if (classifyOwner(otherId) !== 'major') continue; // minor-civ / barbarian war — not this invariant
      if (!civIds.has(otherId)) {
        problems.push(`${civId} is at war with unknown major civ "${otherId}"`);
        continue;
      }
      const reciprocal = requireMajorCiv(state.civilizations, otherId, 'assertBilateralWar').diplomacy?.atWarWith ?? [];
      if (!reciprocal.includes(civId)) {
        problems.push(`one-sided war: ${civId} lists "${otherId}" but ${otherId} does not list "${civId}"`);
      }
    }
  }

  if (problems.length > 0) throw invariantViolated('bilateral-war', problems);
}

/**
 * `city.owner` lists `city.id` in its roster, and every rostered city id
 * exists and is owned by that civ. Applies to both major civs (`civ.cities`)
 * and minor civs (`minorCiv.cityId`, the single city a city-state holds).
 * A major roster holds each city id exactly once — duplicates inflate every
 * roster-length consumer the same way a ghost entry does. (#997)
 */
export function assertCityRosters(state: GameState): void {
  const problems: string[] = [];

  for (const [cityId, city] of Object.entries(state.cities)) {
    const kind = ownerKind(state, city.owner);
    if (kind === 'other') {
      problems.push(`city "${cityId}" owner "${city.owner}" is neither a civilization nor a minor civ`);
    } else if (kind === 'civ') {
      if (!requireMajorCiv(state.civilizations, city.owner, 'assertCityRosters').cities.includes(cityId)) {
        problems.push(`city "${cityId}" is owned by ${city.owner} but not in that civ's roster`);
      }
    } else if (requireIndex(state.minorCivs, city.owner).cityId !== cityId) {
      problems.push(`city "${cityId}" is owned by minor civ ${city.owner} but that minor civ's cityId is "${requireIndex(state.minorCivs, city.owner).cityId}"`);
    }
  }

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const seen = new Set<string>();
    for (const cityId of civ.cities) {
      if (seen.has(cityId)) {
        problems.push(`${civId}'s roster lists city "${cityId}" more than once`);
        continue;
      }
      seen.add(cityId);
      const city = state.cities[cityId];
      if (!city) {
        problems.push(`${civId}'s roster names city "${cityId}" which does not exist`);
        continue;
      }
      if (city.owner !== civId) {
        problems.push(`${civId}'s roster names city "${cityId}" but its owner is "${city.owner}"`);
      }
    }
  }

  for (const [mcId, mc] of Object.entries(state.minorCivs ?? {})) {
    const city = state.cities[mc.cityId];
    if (!city) {
      // A destroyed city-state can legitimately have lost its city.
      if (!mc.isDestroyed) problems.push(`minor civ "${mcId}" names city "${mc.cityId}" which does not exist`);
      continue;
    }
    if (city.owner !== mcId && !mc.isDestroyed) {
      problems.push(`minor civ "${mcId}" names city "${mc.cityId}" but its owner is "${city.owner}"`);
    }
  }

  if (problems.length > 0) throw invariantViolated('city-rosters', problems);
}

/**
 * Same contract as cities, for units, across major and minor civ rosters.
 * Units owned by non-roster actors (`barbarian` / `pirate` / `beasts` /
 * crisis owners) are skipped. A roster holds each unit id exactly once —
 * duplicates inflate every roster-length consumer the same way a ghost entry
 * does, and a duplicate id is never a legitimate shape. (#996)
 */
export function assertUnitRosters(state: GameState): void {
  const problems: string[] = [];

  for (const [unitId, unit] of Object.entries(state.units)) {
    const kind = ownerKind(state, unit.owner);
    if (kind === 'other') continue;
    const roster = kind === 'civ' ? requireMajorCiv(state.civilizations, unit.owner, 'assertUnitRosters').units : requireIndex(state.minorCivs, unit.owner).units;
    if (!roster.includes(unitId)) {
      problems.push(`unit "${unitId}" is owned by ${unit.owner} but not in that owner's roster`);
    }
  }

  const rosters: Array<[string, string[]]> = [
    ...Object.entries(state.civilizations).map(([id, civ]) => [id, civ.units] as [string, string[]]),
    ...Object.entries(state.minorCivs ?? {}).map(([id, mc]) => [id, mc.units] as [string, string[]]),
  ];
  for (const [ownerId, roster] of rosters) {
    const seen = new Set<string>();
    for (const unitId of roster) {
      if (seen.has(unitId)) {
        problems.push(`${ownerId}'s roster lists unit "${unitId}" more than once`);
        continue;
      }
      seen.add(unitId);
      const unit = state.units[unitId];
      if (!unit) {
        problems.push(`${ownerId}'s roster names unit "${unitId}" which does not exist`);
        continue;
      }
      if (unit.owner !== ownerId) {
        problems.push(`${ownerId}'s roster names unit "${unitId}" but its owner is "${unit.owner}"`);
      }
    }
  }

  if (problems.length > 0) throw invariantViolated('unit-rosters', problems);
}

/**
 * Naval transport ↔ land-unit cargo is a **dual reference**: the transport's
 * `cargoUnitIds[]` manifest and each carried unit's `transportId` back-pointer
 * must agree, and every real path (`loadUnitOntoTransport` /
 * `unloadUnitFromTransport` / the combat & lifecycle cascades) keeps them in
 * lock-step. This asserts the full contract those helpers enforce (#1000):
 *
 *  - both directions of the link resolve and point back at each other;
 *  - only a naval transport hull (`isNavalTransportUnit`) carries a manifest;
 *  - a manifest entry is unique within its transport AND across all transports
 *    (one unit is never aboard two ships);
 *  - cargo is a land-domain unit owned by the same civ as the transport, and is
 *    not itself a transport (no cargo-carrying-cargo);
 *  - total `getUnitCargoSize` aboard never exceeds `getTransportCapacity`;
 *  - cargo sits on its transport's tile (cargo is not an occupying map unit — it
 *    tracks the hull).
 */
export function assertCargoReciprocity(state: GameState): void {
  const problems: string[] = [];
  const claimedBy = new Map<string, string>(); // cargoId -> first transport that listed it

  for (const [unitId, unit] of Object.entries(state.units)) {
    const manifest = unit.cargoUnitIds ?? [];
    if (manifest.length > 0 && !isNavalTransportUnit(unit)) {
      problems.push(`unit "${unitId}" (${unit.type}) carries a cargo manifest but is not a naval transport`);
    }

    const seen = new Set<string>();
    let loadUsed = 0;
    for (const cargoId of manifest) {
      if (seen.has(cargoId)) {
        problems.push(`transport "${unitId}" lists cargo "${cargoId}" more than once`);
        continue;
      }
      seen.add(cargoId);

      const firstClaim = claimedBy.get(cargoId);
      if (firstClaim && firstClaim !== unitId) {
        problems.push(`cargo "${cargoId}" is listed by two transports: "${firstClaim}" and "${unitId}"`);
      } else if (!firstClaim) {
        claimedBy.set(cargoId, unitId);
      }

      const cargo = state.units[cargoId];
      if (!cargo) {
        problems.push(`transport "${unitId}" lists cargo "${cargoId}" which does not exist`);
        continue;
      }
      if (cargo.transportId !== unitId) {
        problems.push(`transport "${unitId}" lists cargo "${cargoId}" but that unit's transportId is "${cargo.transportId ?? 'unset'}" — does not point back`);
      }
      if (cargo.owner !== unit.owner) {
        problems.push(`transport "${unitId}" (owner ${unit.owner}) carries cargo "${cargoId}" owned by ${cargo.owner}`);
      }
      if (!UNIT_DEFINITIONS[cargo.type]) {
        problems.push(`transport "${unitId}" carries cargo "${cargoId}" of unknown type "${cargo.type}"`);
        continue; // an unknown type has no domain or cargo size to check
      }
      if ((UNIT_DEFINITIONS[cargo.type].domain ?? 'land') !== 'land') {
        problems.push(`transport "${unitId}" carries non-land cargo "${cargoId}" (${cargo.type})`);
      }
      if (isNavalTransportUnit(cargo)) {
        problems.push(`transport "${unitId}" carries another transport "${cargoId}" as cargo`);
      }
      if (cargo.position.q !== unit.position.q || cargo.position.r !== unit.position.r) {
        problems.push(`cargo "${cargoId}" is at (${cargo.position.q},${cargo.position.r}) but its transport "${unitId}" is at (${unit.position.q},${unit.position.r})`);
      }
      loadUsed += getUnitCargoSize(cargo);
    }

    if (isNavalTransportUnit(unit)) {
      const capacity = getTransportCapacity(unit);
      if (loadUsed > capacity) {
        problems.push(`transport "${unitId}" carries ${loadUsed} cargo size over its capacity of ${capacity}`);
      }
    }

    if (unit.transportId !== undefined) {
      const transport = state.units[unit.transportId];
      if (!transport) {
        problems.push(`unit "${unitId}" rides transport "${unit.transportId}" which does not exist`);
        continue;
      }
      if (!(transport.cargoUnitIds ?? []).includes(unitId)) {
        problems.push(`unit "${unitId}" rides transport "${unit.transportId}" but that transport's cargoUnitIds does not list it`);
      }
    }
  }

  if (problems.length > 0) throw invariantViolated('cargo-reciprocity', problems);
}

/**
 * Carrier- and city-based aircraft use a **single representation**: a based
 * aircraft carries an `airBase` ref and the roster is *derived* by
 * `getAirBaseRoster` scanning for it — there is no reciprocal list to keep in
 * sync, which is why this is a separate model from naval cargo above and #1000
 * deliberately does not unify them. What must still hold (#1000):
 *
 *  - the `airBase` host resolves — a live city, or a live unit whose definition
 *    declares `carrierDeckCapacity` (a carrier-family hull);
 *  - the aircraft and its base share an owner;
 *  - the aircraft sits on its base's tile (it tracks the host, same as cargo);
 *  - no base's derived roster exceeds `getAirBaseCapacity` for that base.
 *
 * The game removes an aircraft that loses its base (`resolveAirBaseLoss`), so a
 * dangling `airBase` is structurally impossible, not merely stale.
 */
export function assertAirBaseIntegrity(state: GameState): void {
  const problems: string[] = [];
  const seenBases = new Map<string, AirBaseRef>();
  const baseKey = (base: AirBaseRef): string => (base.kind === 'city' ? `city:${base.cityId}` : `carrier:${base.unitId}`);

  for (const [unitId, unit] of Object.entries(state.units)) {
    // Widened to admit hand-edited junk (`null`, a bare string, `{kind:'x'}`)
    // that the field type forbids but a corrupt save can still carry.
    const base = unit.airBase as AirBaseRef | null | undefined;
    if (base === undefined) continue; // not a based aircraft
    if (base === null || typeof base !== 'object' || (base.kind !== 'carrier' && base.kind !== 'city')) {
      problems.push(`aircraft "${unitId}" has a malformed air base value (${JSON.stringify(base)})`);
      continue;
    }

    if (base.kind === 'carrier') {
      const host = state.units[base.unitId];
      if (!host) {
        problems.push(`aircraft "${unitId}" is based on carrier "${base.unitId}" which does not exist`);
        continue;
      }
      if (UNIT_DEFINITIONS[host.type]?.carrierDeckCapacity == null) {
        problems.push(`aircraft "${unitId}" is based on unit "${base.unitId}" (${host.type}) which is not a carrier-capable hull`);
        continue; // not a valid base — skip capacity aggregation (getAirBaseCapacity would deref a maybe-missing def)
      }
      if (host.owner !== unit.owner) {
        problems.push(`aircraft "${unitId}" (owner ${unit.owner}) is based on carrier "${base.unitId}" owned by ${host.owner}`);
      }
      if (unit.position.q !== host.position.q || unit.position.r !== host.position.r) {
        problems.push(`aircraft "${unitId}" is at (${unit.position.q},${unit.position.r}) but its carrier "${base.unitId}" is at (${host.position.q},${host.position.r})`);
      }
    } else {
      // base.kind === 'city' (the guard above rejected every other shape)
      const city = state.cities[base.cityId];
      if (!city) {
        problems.push(`aircraft "${unitId}" is based at city "${base.cityId}" which does not exist`);
        continue;
      }
      if (city.owner !== unit.owner) {
        problems.push(`aircraft "${unitId}" (owner ${unit.owner}) is based at city "${base.cityId}" owned by ${city.owner}`);
      }
      if (unit.position.q !== city.position.q || unit.position.r !== city.position.r) {
        problems.push(`aircraft "${unitId}" is at (${unit.position.q},${unit.position.r}) but its base city "${base.cityId}" is at (${city.position.q},${city.position.r})`);
      }
    }

    seenBases.set(baseKey(base), base);
  }

  for (const base of seenBases.values()) {
    const roster = getAirBaseRoster(state, base).length;
    const capacity = getAirBaseCapacity(state, base);
    if (roster > capacity) {
      problems.push(`air base ${baseKey(base)} hosts ${roster} aircraft over its capacity of ${capacity}`);
    }
  }

  if (problems.length > 0) throw invariantViolated('air-base-integrity', problems);
}

/**
 * Beast lair integrity (#1014): a lair only names beasts that exist, and a lair that has been
 * slain or claimed names none.
 *
 * The slay consequence used to live in a function every combat executor had to remember to call
 * ("MUST be called from every path that kills a beast"). Only two of a dozen did, so a beast killed
 * by any other executor left its lair `awake` and pointing at a unit that no longer existed --
 * with no hoard paid. The consequence now lives in `applyCombatOutcomeToState`; this is the
 * relational assert that fails if any future path deletes a beast without going through it.
 *
 * Also checked: a pending hoard choice always names a real, slain lair (a choice for a lair that
 * is not slain could never be resolved and would block the required-choices flow).
 *
 * Deliberately NOT checked: that every live beast unit is listed by some lair. Ephemeral crisis
 * hunt lairs (`crisis-progression.ts`) register their beast on purpose and legacy saves carry
 * unlisted beasts; neither is this bug.
 */
export function assertBeastLairIntegrity(state: GameState): void {
  const beasts = state.beasts;
  if (!beasts) return;
  const problems: string[] = [];

  for (const [lairId, lair] of Object.entries(beasts.lairs ?? {})) {
    for (const unitId of lair.unitIds ?? []) {
      const unit = state.units[unitId];
      if (!unit) {
        problems.push(`lair "${lairId}" (${lair.status}) lists beast "${unitId}" which does not exist`);
      } else if (unit.owner !== 'beasts') {
        problems.push(`lair "${lairId}" lists unit "${unitId}" owned by "${unit.owner}", not by the beasts`);
      }
    }
    if ((lair.status === 'slain' || lair.status === 'claimed') && (lair.unitIds?.length ?? 0) > 0) {
      problems.push(`lair "${lairId}" is ${lair.status} but still lists ${lair.unitIds.length} beast(s)`);
    }
  }

  for (const choice of beasts.pendingHoardChoices ?? []) {
    const lair = beasts.lairs?.[choice.lairId];
    if (!lair) {
      problems.push(`pending hoard choice for "${choice.civId}" names lair "${choice.lairId}" which does not exist`);
    } else if (lair.status !== 'slain') {
      problems.push(`pending hoard choice for "${choice.civId}" names lair "${choice.lairId}" whose status is ${lair.status}, not slain`);
    }
  }

  if (problems.length > 0) throw invariantViolated('beast-lair-integrity', problems);
}
