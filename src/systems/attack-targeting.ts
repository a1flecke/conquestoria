import type { Refused, Result } from '@/kernel/result';
import type { GameMap, GameState, HexCoord, Unit, UnitAttackProfile, UnitType } from '@/core/types';
import { getVisibility, isUnitConcealedFrom } from '@/domain/visibility';
import { canonicalMapCoord, hexKey, mapHexesInRange, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { canUnitAttackBeast } from '@/systems/beast-system';
import { isPirateOwner } from '@/kernel/owner-kind';
import { isBasedAirUnit } from './air-base-state';
import { isHostileOwnerTo } from '@/domain/civs';
import { isCoastalLandDestination, isNavalTransportUnit } from './transport-system';
import { canSpendUnitAction } from './unit-order-state';

export type AttackTargetFailure =
  | 'missing-attacker'
  | 'no-action-points'
  | 'no-combat-strength'
  | 'out-of-range'
  | 'not-visible'
  | 'no-target'
  | 'friendly-target'
  | 'not-hostile'
  | 'unsupported-target';

export type AttackTargetResult =
  | { ok: true; targetType: 'unit'; targetUnitId: string; coord: HexCoord; range: number }
  | { ok: true; targetType: 'city'; cityId: string; coord: HexCoord; range: number }
  | Refused<AttackTargetFailure>;

export interface AttackTargetOptions {
  viewerId?: string;
  requireVisibility?: boolean;
}

export interface AttackTarget {
  coord: HexCoord;
  result: Extract<AttackTargetResult, { ok: true }>;
}

// Deliberately no `targetDomains` here (#845): it must stay `undefined` so
// `canAttackUnitDomain`'s per-attacker-domain fallback runs for every unit that falls back to
// this shared default -- a hardcoded `['land']` here previously made ANY unit lacking its own
// `attackProfile` (not just land melee units) silently land-only, including naval units like
// Galley/Trireme, which could then never attack another ship. Units that need a narrower,
// explicit restriction (e.g. land melee) declare their own `attackProfile.targetDomains`.
const DEFAULT_ATTACK_PROFILE: UnitAttackProfile = {
  kind: 'melee', range: 1, targets: ['unit', 'city'],
};

export function getUnitAttackProfile(type: UnitType): UnitAttackProfile {
  return UNIT_DEFINITIONS[type].attackProfile ?? DEFAULT_ATTACK_PROFILE;
}

export function canAttackUnitDomain(attacker: Unit, target: Unit): boolean {
  const profile = getUnitAttackProfile(attacker.type);
  const attackerDomain = UNIT_DEFINITIONS[attacker.type].domain ?? 'land';
  const targetDomain = UNIT_DEFINITIONS[target.type].domain ?? 'land';
  const targetDomains = profile.targetDomains
    ?? (attackerDomain === 'land' && profile.kind === 'melee'
      ? ['land']
      : ['land', 'naval', 'air']);
  return targetDomains.includes(targetDomain);
}

function isVisibleToViewer(state: GameState, viewerId: string | undefined, coord: HexCoord): boolean {
  if (!viewerId) return true;
  const visibility = state.civilizations[viewerId]?.visibility;
  if (!visibility) return false;
  return getVisibility(visibility, coord) === 'visible';
}

function canAttackOwner(state: GameState, attackerOwner: string, targetOwner: string): boolean {
  return isHostileOwnerTo(state, attackerOwner, targetOwner);
}

type CityTarget = [string, { owner: string; position: HexCoord }];

/** Where a tile's defending units and its city come from: a scan per question, or an index built once. */
interface AttackTileLookup {
  /** The tile's map units other than the attacker, in `state.units` order. */
  unitsAt(targetKey: string): readonly Unit[];
  /** The first city (in `state.cities` order) on the tile that the attacker does not own. */
  cityAt(targetKey: string): CityTarget | null;
}

// Cargo aboard a ship and aircraft based at a field are not map units: the hull or the host defends the
// tile. Counting a land rider made it the defender of a transport (a strength-0 hull never outranks it),
// so a land melee unit could attack a ship at sea, and a warship fought the troops instead of the hull.
function isTileDefenderCandidate(unit: Unit, attacker: Unit): boolean {
  return unit.id !== attacker.id
    && !isBasedAirUnit(unit)
    && !unit.transportId
    && !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0));
}

function scanningLookup(state: GameState, attacker: Unit): AttackTileLookup {
  return {
    unitsAt: targetKey => Object.values(state.units).filter(unit =>
      isTileDefenderCandidate(unit, attacker) && hexKey(unit.position) === targetKey,
    ),
    cityAt: targetKey => {
      const entry = Object.entries(state.cities).find(([, city]) =>
        city.owner !== attacker.owner && hexKey(city.position) === targetKey,
      );
      return entry ? [entry[0], entry[1]] : null;
    },
  };
}

/**
 * The same answers as `scanningLookup`, from one pass over the units and cities (#1934): a range scan asks
 * about every tile in range, and each question used to walk every unit and city in the game.
 */
function indexedLookup(state: GameState, attacker: Unit): AttackTileLookup {
  const unitsByKey = new Map<string, Unit[]>();
  for (const unit of Object.values(state.units)) {
    if (!isTileDefenderCandidate(unit, attacker)) continue;
    const key = hexKey(unit.position);
    const list = unitsByKey.get(key);
    if (list) list.push(unit);
    else unitsByKey.set(key, [unit]);
  }
  const cityByKey = new Map<string, CityTarget>();
  for (const [cityId, city] of Object.entries(state.cities)) {
    if (city.owner === attacker.owner) continue;
    const key = hexKey(city.position);
    if (!cityByKey.has(key)) cityByKey.set(key, [cityId, city]);
  }
  return {
    unitsAt: targetKey => unitsByKey.get(targetKey) ?? [],
    cityAt: targetKey => cityByKey.get(targetKey) ?? null,
  };
}

/**
 * The unit that answers an attack by `attackerOwner` on the tile: the strongest one that owner can see (#2602). A hidden
 * submarine used to answer for the ships above it, and the refusal shielded them and gave it away. It is still returned
 * when nothing else stands there, so the caller refuses the tile.
 */
function unitAt(state: GameState, lookup: AttackTileLookup, targetKey: string, attackerOwner: string): [string, Unit] | null {
  const units = lookup.unitsAt(targetKey);
  const strongest = selectDefenderForAttack(units, state.map);
  if (!strongest) return null;
  const defender = isUnitConcealedFrom(state, strongest, attackerOwner)
    ? selectDefenderForAttack(units.filter(unit => !isUnitConcealedFrom(state, unit, attackerOwner)), state.map) ?? strongest
    : strongest;
  return [defender.id, defender];
}

export function canAttackByProfileOnMap(attacker: Unit, target: Unit, map: GameMap): boolean {
  const profile = getUnitAttackProfile(attacker.type);
  const range = mapDistance(map, attacker.position, target.position);
  return UNIT_DEFINITIONS[attacker.type].strength > 0
    && profile.targets.includes('unit')
    && canAttackUnitDomain(attacker, target)
    && range > 0
    && range <= profile.range;
}

/**
 * Finds units that can currently fire at `target` from beyond adjacency. Callers
 * supply their own hostility and visibility policy; this layer owns combat range
 * and domain legality so every controller agrees on what constitutes a threat.
 */
export function getRangedAttackersThreateningUnit(
  state: GameState,
  target: Unit,
  candidates: readonly Unit[] = Object.values(state.units),
): Unit[] {
  return candidates.filter(candidate => {
    const profile = getUnitAttackProfile(candidate.type);
    return candidate.id !== target.id
      && profile.kind !== 'melee'
      && mapDistance(state.map, candidate.position, target.position) > 1
      && canAttackByProfileOnMap(candidate, target, state.map);
  });
}

export function canUnitAttackTarget(
  state: GameState,
  attacker: Unit | undefined,
  coord: HexCoord,
  options: AttackTargetOptions = {},
): AttackTargetResult {
  if (!attacker) return { ok: false, reason: 'missing-attacker' };
  return canUnitAttackTargetWith(state, attacker, coord, options, scanningLookup(state, attacker));
}

function canUnitAttackTargetWith(
  state: GameState,
  attacker: Unit,
  coord: HexCoord,
  options: AttackTargetOptions,
  lookup: AttackTileLookup,
): AttackTargetResult {
  if (attacker.transportId || isBasedAirUnit(attacker)) return { ok: false, reason: 'no-action-points' };
  if (!canSpendUnitAction(attacker, state.turn)) return { ok: false, reason: 'no-action-points' };
  if (UNIT_DEFINITIONS[attacker.type].strength <= 0) return { ok: false, reason: 'no-combat-strength' };

  const profile = getUnitAttackProfile(attacker.type);
  const range = mapDistance(state.map, attacker.position, coord);
  if (range > profile.range || range === 0) return { ok: false, reason: 'out-of-range' };

  const requireVisibility = options.requireVisibility ?? Boolean(options.viewerId);
  if (requireVisibility && !isVisibleToViewer(state, options.viewerId, coord)) {
    return { ok: false, reason: 'not-visible' };
  }

  const targetKey = hexKey(coord);
  const targetUnit = unitAt(state, lookup, targetKey, attacker.owner);
  if (targetUnit) {
    if (targetUnit[1].owner === attacker.owner) return { ok: false, reason: 'friendly-target' };
    if (isUnitConcealedFrom(state, targetUnit[1], attacker.owner)) return { ok: false, reason: 'not-visible' };
    if (!canUnitAttackBeast(attacker, targetUnit[1]).allowed) return { ok: false, reason: 'unsupported-target' };
    if (!canAttackOwner(state, attacker.owner, targetUnit[1].owner)) return { ok: false, reason: 'not-hostile' };
    if (!profile.targets.includes('unit')) return { ok: false, reason: 'unsupported-target' };
    if (!canAttackUnitDomain(attacker, targetUnit[1])) return { ok: false, reason: 'unsupported-target' };
    // Stealth bomber: cannot be targeted by ranged attacks unless an enemy signals_hub is within 2 hexes
    if (targetUnit[1].type === 'stealth_bomber' && profile.range > 1) {
      const hubNearby = Object.values(state.cities).some(city => {
        if (city.owner === targetUnit[1].owner) return false;
        if (!city.buildings.includes('signals_hub')) return false;
        return mapDistance(state.map, city.position, targetUnit[1].position) <= 2;
      });
      if (!hubNearby) return { ok: false, reason: 'unsupported-target' };
    }
    return { ok: true, targetType: 'unit', targetUnitId: targetUnit[0], coord, range };
  }

  const targetCity = lookup.cityAt(targetKey);
  if (targetCity) {
    if (isPirateOwner(attacker.owner)) return { ok: false, reason: 'unsupported-target' };
    if (!canAttackOwner(state, attacker.owner, targetCity[1].owner)) return { ok: false, reason: 'not-hostile' };
    if (!profile.targets.includes('city')) return { ok: false, reason: 'unsupported-target' };
    return { ok: true, targetType: 'city', cityId: targetCity[0], coord, range };
  }

  return { ok: false, reason: 'no-target' };
}

/** Why a specific unit-vs-unit exchange may not start: the canonical denial, or "that unit is not who an attack on its tile fights". */
export type UnitVsUnitAttackDenial = AttackTargetFailure | 'not-the-defender';

export type UnitVsUnitAttackResult = Result<{ targetUnitId: string; range: number }, UnitVsUnitAttackDenial>;

/**
 * The single "may `attacker` fight THIS unit right now" check (#1219). Every executor that resolves a
 * unit-vs-unit exchange runs it immediately before its first write, so a stale plan or a direct call cannot
 * start a fight the player could not have ordered.
 *
 * It is `canUnitAttackTarget` plus the identity half that callers used to hand-copy: an attack on a tile
 * fights that tile's defender (`selectDefenderForAttack`), so a unit that merely stands there but is not the
 * defender is not a legal target, and a city tile is never a unit-vs-unit target.
 * Favourability, scoring and "do I want to" stay with the caller: those are preference, not legality.
 */
export function resolveUnitVsUnitAttack(
  state: GameState,
  attacker: Unit | undefined,
  defender: Unit | undefined,
  options: AttackTargetOptions = {},
): UnitVsUnitAttackResult {
  if (!attacker) return { ok: false, reason: 'missing-attacker' };
  if (!defender) return { ok: false, reason: 'no-target' };
  const legality = canUnitAttackTarget(state, attacker, defender.position, options);
  if (!legality.ok) return { ok: false, reason: legality.reason };
  if (legality.targetType !== 'unit' || legality.targetUnitId !== defender.id) {
    return { ok: false, reason: 'not-the-defender' };
  }
  return { ok: true, targetUnitId: legality.targetUnitId, range: legality.range };
}

export function getAttackTargets(
  state: GameState,
  attacker: Unit,
  options: AttackTargetOptions = {},
): AttackTarget[] {
  // The gate is canUnitAttackTarget's own action-points check (canSpendUnitAction —
  // unused movement, or an unspent same-turn Seize grant, never a bare !hasActed),
  // so the highlight layer and the executor can never disagree on the grant (#1807).
  if (!canSpendUnitAction(attacker, state.turn)) return [];

  const profile = getUnitAttackProfile(attacker.type);
  const candidates = mapHexesInRange(state.map, attacker.position, profile.range);
  const lookup = indexedLookup(state, attacker);

  return candidates
    .filter(coord => hexKey(coord) !== hexKey(attacker.position))
    .map(coord => ({ coord, result: canUnitAttackTargetWith(state, attacker, coord, options, lookup) }))
    .filter((target): target is AttackTarget => target.result.ok);
}

export type EmbarkedAssaultTarget = Extract<AttackTargetResult, { ok: true }> & {
  transportId: string;
};

export function getEmbarkedAssaultTarget(
  state: GameState,
  cargoUnitId: string,
  coord: HexCoord,
  options: AttackTargetOptions = {},
): EmbarkedAssaultTarget | AttackTargetResult {
  const cargo = state.units[cargoUnitId];
  // #1807: the one action-points gate — an unspent same-turn Seize grant funds the
  // attack from aboard like every other attack form. (Plain load/unload keeps its own
  // stricter !hasActed gate: cargo logistics never consume a grant.)
  if (
    !cargo
    || (typeof cargo.health === 'number' && (!Number.isFinite(cargo.health) || cargo.health <= 0))
    || !cargo.transportId
    || state.civilizations[cargo.owner]?.isEliminated
    || !canSpendUnitAction(cargo, state.turn)
  ) return { ok: false, reason: 'no-target' };
  const transport = state.units[cargo.transportId];
  if (
    !transport
    || (typeof transport.health === 'number' && (!Number.isFinite(transport.health) || transport.health <= 0))
    || !isNavalTransportUnit(transport)
    || transport.owner !== cargo.owner
    || !(transport.cargoUnitIds ?? []).includes(cargo.id)
  ) {
    return { ok: false, reason: 'no-target' };
  }
  const destination = canonicalMapCoord(state.map, coord);
  if (mapDistance(state.map, transport.position, destination) !== 1 || !isCoastalLandDestination(state, cargo, destination)) {
    return { ok: false, reason: 'no-target' };
  }
  const effectiveAttacker = { ...cargo, position: { ...transport.position }, transportId: undefined };
  const target = canUnitAttackTarget(state, effectiveAttacker, destination, options);
  return target.ok ? { ...target, transportId: transport.id } : target;
}

/**
 * Return every legal adjacent coastal target for cargo attacking directly from its
 * transport. Keeping enumeration beside validation prevents UI and AI callers from
 * accidentally applying different shoreline rules.
 */
export function getEmbarkedAssaultTargets(
  state: GameState,
  cargoUnitId: string,
  options: AttackTargetOptions = {},
): Array<{ coord: HexCoord; result: EmbarkedAssaultTarget }> {
  const cargo = state.units[cargoUnitId];
  const transport = cargo?.transportId ? state.units[cargo.transportId] : undefined;
  if (!cargo || !transport) return [];

  return mapNeighbors(state.map, transport.position)
    .map(coord => ({ coord: canonicalMapCoord(state.map, coord), result: getEmbarkedAssaultTarget(state, cargoUnitId, coord, options) }))
    .filter((target): target is { coord: HexCoord; result: EmbarkedAssaultTarget } => target.result.ok);
}
