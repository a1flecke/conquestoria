import type { Result } from '@/kernel/result';
import { requireIndex } from '@/kernel/record-entry';
import type { City, CityFaith, Civilization, GameState, Religion, ReligionBoon, Unit } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { createSimulationRng } from '@/kernel/simulation-rng';
import {
  NAME_CANDIDATES, NEUTRAL_NAME_CANDIDATES, CONVERSION_THRESHOLD,
  OWN_CITY_ACCRUAL, FOREIGN_ADJACENT_ACCRUAL, FOREIGN_ADJACENT_CAP,
  TRADE_ROUTE_ACCRUAL, FERVOR_MULTIPLIER, TITHES_CAP, OCCUPATION_ACCRUAL,
  CITY_CONVERSION_COOLDOWN_TURNS, PREACH_POINTS, PREACH_OCCUPIED_DOUBLE,
  MISSIONARY_ACTION_COOLDOWN_TURNS,
} from './religion-definitions';
import { getCapitalCityId, withUnit } from '@/domain/civs';
import { mapDistance } from '@/kernel/hex-utils';
import { hasDiscoveredCity } from '@/domain/visibility';
import { removeUnits } from '@/systems/unit-removal-system';

function pickReligionName(civType: string, rng: () => number): string {
  const pool = NAME_CANDIDATES[civType] ?? NEUTRAL_NAME_CANDIDATES;
  return requireIndex(pool, Math.floor(rng() * pool.length));
}

export function foundReligion(
  state: GameState,
  civId: string,
  buildingCityId: string,
  bus: EventBus,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated || !Number.isFinite(state.turn)) return state;
  const buildingCity = state.cities[buildingCityId];
  if (!buildingCity || buildingCity.owner !== civId) return state;
  const alreadyHasReligion = Object.values(state.religions ?? {}).some(r => r.ownerCivId === civId);
  if (alreadyHasReligion) return state;

  const religionId = `religion-${civId}`;
  // #982: founding happens at most once per civ ever, so (turn, civId) is a
  // sufficient tuple -- no ordinal needed.
  const rng = createSimulationRng(state, { domain: 'religion-founding', actorId: civId });
  const name = pickReligionName(civ.civType, rng);

  const religion: Religion = { id: religionId, name, ownerCivId: civId, foundedTurn: state.turn };
  const capitalId = getCapitalCityId(state, civId);

  const cityFaith = { ...(state.cityFaith ?? {}) };
  cityFaith[buildingCityId] = { religionId, isHolyCity: true };
  if (capitalId && capitalId !== buildingCityId) {
    cityFaith[capitalId] = { religionId };
  }

  const nextState: GameState = {
    ...state,
    religions: { ...(state.religions ?? {}), [religionId]: religion },
    cityFaith,
  };
  bus.emit('religion:founded', { religionId, civId, cityId: buildingCityId, name });
  return nextState;
}

export function chooseBoon(state: GameState, religionId: string, boon: ReligionBoon): GameState {
  const religion = state.religions?.[religionId];
  if (!religion || religion.boon) return state;
  const owner = state.civilizations[religion.ownerCivId];
  if (!owner || owner.isEliminated) return state;
  return { ...state, religions: { ...state.religions, [religionId]: { ...religion, boon } } };
}

// #591 MR4: Tithes boon — +1 gold per FOREIGN city following the owner's own faith,
// capped at TITHES_CAP. Own-civ follower cities never count (foreign-only, per boon
// wording).
export function getReligionTithesGold(state: GameState, civId: string): number {
  if (state.civilizations[civId]?.isEliminated) return 0;
  const religion = Object.values(state.religions ?? {}).find(r => r.ownerCivId === civId && r.boon === 'tithes');
  if (!religion) return 0;
  const foreignFollowerCount = Object.entries(state.cityFaith ?? {})
    .filter(([cityId, faith]) => {
      if (faith.religionId !== religion.id) return false;
      const city = state.cities[cityId];
      if (!city || city.owner === civId) return false;
      return !state.civilizations[city.owner]?.isEliminated && !state.minorCivs[city.owner]?.isDestroyed;
    })
    .length;
  return Math.min(TITHES_CAP, foreignFollowerCount);
}

// #591 MR4: deterministic AI boon choice — unhappy empire wants Serenity, an at-war
// empire wants Fervor (faster conversion pressure on captured/contested cities), else
// Tithes for the passive gold. Chosen immediately (no AI ever leaves its own religion
// pending).
export function chooseAiBoon(state: GameState, civId: string): ReligionBoon {
  const civ = state.civilizations[civId];
  const atWar = (civ?.diplomacy.atWarWith ?? []).some(
    enemyId => !state.civilizations[enemyId]?.isEliminated && !state.minorCivs[enemyId]?.isDestroyed,
  );
  const cities = (civ?.cities ?? [])
    .map(id => state.cities[id])
    .filter((c): c is City => Boolean(c && c.owner === civId));
  const avgUnrest = cities.length
    ? cities.reduce((sum, c) => sum + (Number.isFinite(c.unrestLevel) ? c.unrestLevel : 0), 0) / cities.length
    : 0;
  if (avgUnrest >= 1) return 'serenity';
  if (atWar) return 'fervor';
  return 'tithes';
}

export interface ReligionPressureSource {
  religionId: string;
  accrual: number;
}

// Highest-accrual religion currently pressuring a city, or null if none. No war-gate —
// spread and Tithes both key off geography/faith only (user decision, #591 MR4).
export function getStrongestPressure(state: GameState, cityId: string): ReligionPressureSource | null {
  const city = state.cities[cityId];
  if (!city) return null;
  const cityFaithMap = state.cityFaith ?? {};
  const sources = new Map<string, number>(); // religionId -> accrual

  for (const religion of Object.values(state.religions ?? {})) {
    const followerCityIds = Object.entries(cityFaithMap)
      .filter(([, faith]) => faith.religionId === religion.id)
      .map(([id]) => id);
    if (followerCityIds.length === 0) continue;

    const fervorMultiplier = religion.boon === 'fervor' ? FERVOR_MULTIPLIER : 1;
    let accrual = 0;

    if (city.owner === religion.ownerCivId) {
      // Own-civ city: +OWN_CITY_ACCRUAL if adjacent to a follower city (any number of
      // adjacent sources counts once — this is "does my faith already touch this city",
      // not a per-source stack, unlike the foreign case below).
      const hasOwnSource = followerCityIds.some(fid => {
        if (fid === cityId) return false;
        const followerCity = state.cities[fid];
        return !!followerCity && mapDistance(state.map, city.position, followerCity.position) === 1;
      });
      if (hasOwnSource) accrual += OWN_CITY_ACCRUAL;
    } else {
      const adjacentCount = Math.min(FOREIGN_ADJACENT_CAP, followerCityIds.filter(fid => {
        const followerCity = state.cities[fid];
        return !!followerCity && mapDistance(state.map, city.position, followerCity.position) === 1;
      }).length);
      accrual += adjacentCount * FOREIGN_ADJACENT_ACCRUAL;
    }

    const hasTradeRouteSource = (state.marketplace?.tradeRoutes ?? []).some(route => {
      if (route.paused || route.cancelPending || route.endpointLost) return false;
      const otherId = route.fromCityId === cityId ? route.toCityId : route.toCityId === cityId ? route.fromCityId : null;
      return !!otherId && followerCityIds.includes(otherId);
    });
    if (hasTradeRouteSource) accrual += TRADE_ROUTE_ACCRUAL;

    if (accrual > 0) sources.set(religion.id, Math.round(accrual * fervorMultiplier));
  }

  if (sources.size === 0) return null;
  const sorted = [...sources.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { religionId: requireIndex(sorted, 0)[0], accrual: requireIndex(sorted, 0)[1] };
}

// #592 MR5: reads one religion's bucket from the per-religion progress ledger (see
// CityFaith.conversionProgress doc comment in types.ts).
export function getCityConversionPoints(faith: CityFaith | undefined, religionId: string): number {
  const raw = faith?.conversionProgress?.[religionId];
  return raw !== undefined && Number.isFinite(raw) ? Math.max(0, raw) : 0;
}

// Adds `delta` points to religionId's own bucket in cityFaith.conversionProgress,
// independent of any other religion's bucket. Returns the updated CityFaith and whether
// this delta pushed that bucket to/over CONVERSION_THRESHOLD (caller decides whether/how
// to apply the actual flip — this helper never mutates religionId itself).
export function applyCityConversionPoints(
  faith: CityFaith | undefined,
  religionId: string,
  delta: number,
): { cityFaith: CityFaith; converted: boolean } {
  if (!Number.isFinite(delta) || delta <= 0) {
    return { cityFaith: faith ?? { religionId }, converted: false };
  }
  const currentPoints = getCityConversionPoints(faith, religionId);
  const nextPoints = currentPoints + delta;
  const converted = nextPoints >= CONVERSION_THRESHOLD;
  const nextProgress = { ...(faith?.conversionProgress ?? {}), [religionId]: nextPoints };
  return {
    cityFaith: { ...(faith ?? { religionId }), conversionProgress: nextProgress },
    converted,
  };
}

// Passive faith spread + conversion (#591 MR4, restructured #592 MR5 for independent
// per-religion progress buckets — see CityFaith.conversionProgress doc comment in
// types.ts). Holy cities never accrue. Cities under an active conversionCooldownUntilTurn
// only accrue toward conversionCooldownExemptCivId's religion (or their current religion,
// if that religion belongs to the exempt civ) — rival religions' passive pressure is
// paused, not reset, during the cooldown window.
export function processReligionTurn(state: GameState, bus: EventBus): GameState {
  const cityFaithMap = state.cityFaith ?? {};
  let cityFaith = { ...cityFaithMap };
  let changed = false;

  for (const cityId of Object.keys(state.cities).sort()) {
    const faith = cityFaith[cityId];
    if (faith?.isHolyCity) continue;

    const pressure = getStrongestPressure(state, cityId);
    if (!pressure) continue;
    // Skip only a SETTLED follower of the strongest religion (no progress toward it —
    // it already fully converted). A city mid-conversion toward this same religion has
    // religionId set to the pending target from its first accrual turn (see below) but
    // must NOT be skipped here, or it would freeze at turn-1's point total forever.
    if (faith?.religionId === pressure.religionId && !getCityConversionPoints(faith, pressure.religionId)) continue;

    const pressureReligionOwnerCivId = state.religions?.[pressure.religionId]?.ownerCivId;
    if (pressureReligionOwnerCivId && isCityConversionCooldownBlocking(faith, pressureReligionOwnerCivId, state.turn)) continue;

    const { cityFaith: updatedFaith, converted } = applyCityConversionPoints(faith, pressure.religionId, pressure.accrual);

    if (converted) {
      const fromReligionId = faith?.religionId;
      const cityOwner = state.cities[cityId]?.owner;
      cityFaith = {
        ...cityFaith,
        [cityId]: {
          religionId: pressure.religionId,
          ...(Number.isFinite(state.turn) ? { conversionCooldownUntilTurn: state.turn + CITY_CONVERSION_COOLDOWN_TURNS } : {}),
          conversionCooldownExemptCivId: cityOwner,
        },
      };
      changed = true;
      bus.emit('religion:city-converted', { cityId, toReligionId: pressure.religionId, fromReligionId });
    } else {
      cityFaith = {
        ...cityFaith,
        [cityId]: { ...updatedFaith, religionId: faith?.religionId ?? pressure.religionId },
      };
      changed = true;
    }
  }

  return processOccupationAccrual(changed ? { ...state, cityFaith } : state, bus);
}

// #592 MR5: cities under occupation accrue toward the OCCUPYING civ's faith every turn,
// independent of geography/trade pressure — this is what makes missionary-zeal's doubled
// preach on occupied cities land on top of a baseline that's already moving. Stops the
// moment occupation ends (city.occupation cleared elsewhere when turnsRemaining hits 0).
function processOccupationAccrual(state: GameState, bus: EventBus): GameState {
  let cityFaith = { ...(state.cityFaith ?? {}) };
  let changed = false;

  for (const [cityId, city] of Object.entries(state.cities)) {
    if (!city.occupation) continue;
    if (state.civilizations[city.owner]?.isEliminated) continue;
    const occupierReligion = Object.values(state.religions ?? {}).find(r => r.ownerCivId === city.owner);
    if (!occupierReligion) continue;
    const faith = cityFaith[cityId];
    if (faith?.isHolyCity) continue;
    if (faith?.religionId === occupierReligion.id && !getCityConversionPoints(faith, occupierReligion.id)) continue;
    // Same anti-flip-flop rule as passive spread and preach: a city that just converted
    // is protected from a DIFFERENT religion's pressure for the cooldown window, and
    // occupation accrual is no exception — otherwise conquering a city the instant it
    // finishes converting would be a loophole around the cooldown from the military side.
    if (isCityConversionCooldownBlocking(faith, city.owner, state.turn)) continue;

    const { cityFaith: updatedFaith, converted } = applyCityConversionPoints(faith, occupierReligion.id, OCCUPATION_ACCRUAL);
    if (converted) {
      const fromReligionId = faith?.religionId;
      cityFaith = {
        ...cityFaith,
        [cityId]: {
          religionId: occupierReligion.id,
          ...(Number.isFinite(state.turn) ? { conversionCooldownUntilTurn: state.turn + CITY_CONVERSION_COOLDOWN_TURNS } : {}),
          conversionCooldownExemptCivId: city.owner,
        },
      };
      bus.emit('religion:city-converted', { cityId, toReligionId: occupierReligion.id, fromReligionId });
    } else {
      cityFaith = { ...cityFaith, [cityId]: { ...updatedFaith, religionId: faith?.religionId ?? occupierReligion.id } };
    }
    changed = true;
  }

  return changed ? { ...state, cityFaith } : state;
}

export type PreachFailureReason = 'not-missionary' | 'no-charges' | 'on-cooldown' | 'holy-city' | 'at-war' | 'undiscovered' | 'no-religion' | 'out-of-range' | 'city-conversion-cooldown';

export type PreachResult = Result<{ state: GameState; converted: boolean; unitConsumed: boolean }, PreachFailureReason, { state: GameState }>;

export const PREACH_FAILURE_MESSAGES: Readonly<Record<PreachFailureReason, string>> = {
  'not-missionary': 'Only a living missionary can preach.',
  'no-charges': 'This missionary has no charges left.',
  'on-cooldown': 'This missionary is resting after its last preach. Try again in a few turns.',
  'holy-city': 'Missionaries cannot preach in holy cities.',
  'at-war': 'Missionaries cannot preach in a city held by an enemy at war with you.',
  'undiscovered': 'This missionary has no known city to preach in here.',
  'no-religion': 'Your civilization needs a founded religion to preach.',
  'out-of-range': 'Deploy the missionary on or next to the city to preach.',
  'city-conversion-cooldown': 'This city recently changed faith. Try again after its conversion cooldown.',
};

// Shared by preach() and isPreachTargetEligible: a city under its anti-flip-flop
// cooldown (see CityFaith.conversionCooldownUntilTurn) blocks conversion toward any
// religion OTHER than conversionCooldownExemptCivId's — including ACTIVE preach, not
// just passive spread (processReligionTurn/processOccupationAccrual already respect
// this; preach() must too, or a missionary trivially bypasses the whole cooldown and
// the anti-flip-flop protection the user asked for is a no-op against active play).
// preach() always targets the preaching civ's OWN religion, so the exemption check
// only needs to compare civ ids, not resolve religion ownership.
function isCityConversionCooldownBlocking(faith: CityFaith | undefined, preachingCivId: string, currentTurn: number): boolean {
  const cooldownActive = (faith?.conversionCooldownUntilTurn ?? 0) > currentTurn;
  if (!cooldownActive) return false;
  return faith?.conversionCooldownExemptCivId !== preachingCivId;
}

function isTargetOwnerAtWarWith(
  state: Partial<Pick<GameState, 'civilizations' | 'minorCivs'>>,
  targetOwnerId: string,
  actorId: string,
): boolean {
  const targetOwner = state.civilizations?.[targetOwnerId] ?? state.minorCivs?.[targetOwnerId];
  return targetOwner?.diplomacy.atWarWith.includes(actorId) ?? false;
}

type PreachTarget = { faith: CityFaith | undefined; owner: Civilization; religion: Religion };

function resolvePreachTarget(state: GameState, civId: string, city: City): Result<PreachTarget, PreachFailureReason> {
  const faith = state.cityFaith?.[city.id];
  if (faith?.isHolyCity) return { ok: false, reason: 'holy-city' };
  if (isCityConversionCooldownBlocking(faith, civId, state.turn)) return { ok: false, reason: 'city-conversion-cooldown' };

  const owner = state.civilizations[civId];
  if (!owner || owner.isEliminated) return { ok: false, reason: 'not-missionary' };
  if (owner.diplomacy.atWarWith.includes(city.owner) || isTargetOwnerAtWarWith(state, city.owner, civId)) {
    return { ok: false, reason: 'at-war' };
  }
  if (!hasDiscoveredCity(state, civId, city.id)) return { ok: false, reason: 'undiscovered' };

  const religion = Object.values(state.religions ?? {}).find(candidate => candidate.ownerCivId === civId);
  if (!religion) return { ok: false, reason: 'no-religion' };
  return { ok: true, faith, owner, religion };
}

/** Target legality for AI planning and training, before a missionary has reached the city. */
export function isPreachTargetEligible(state: GameState, civId: string, cityId: string): boolean {
  const city = state.cities[cityId];
  return !!city && resolvePreachTarget(state, civId, city).ok;
}

/** Read the missionary from the current roster before offering or planning an active Preach. */
export function getPreachReadiness(
  state: GameState,
  unitId: string,
): Result<{ unit: Unit; charges: number }, PreachFailureReason> {
  const unit = state.units[unitId];
  if (!unit || unit.type !== 'missionary' || !Number.isFinite(unit.health) || unit.health <= 0) {
    return { ok: false, reason: 'not-missionary' };
  }
  if (unit.transportId || unit.airBase) return { ok: false, reason: 'out-of-range' };
  const owner = state.civilizations[unit.owner];
  if (!owner || owner.isEliminated) return { ok: false, reason: 'not-missionary' };
  const charges = unit.chargesRemaining ?? 0;
  if (!Number.isFinite(charges) || charges <= 0) return { ok: false, reason: 'no-charges' };
  if ((unit.missionaryCooldownUntilTurn ?? 0) > state.turn) return { ok: false, reason: 'on-cooldown' };
  return { ok: true, unit, charges };
}

function resolvePreach(
  state: GameState,
  unitId: string,
  cityId: string,
): Result<PreachTarget & { unit: Unit; city: City; charges: number }, PreachFailureReason> {
  const city = state.cities[cityId];
  if (!city) return { ok: false, reason: 'not-missionary' };
  const ready = getPreachReadiness(state, unitId);
  if (!ready.ok) return ready;
  if (!(mapDistance(state.map, ready.unit.position, city.position) <= 1)) return { ok: false, reason: 'out-of-range' };
  const target = resolvePreachTarget(state, ready.unit.owner, city);
  if (!target.ok) return target;
  return { ...target, unit: ready.unit, city, charges: ready.charges };
}

/** Offer the same action that Preach would execute from the current state. */
export function canPreachTarget(state: GameState, unitId: string, cityId: string): boolean {
  return resolvePreach(state, unitId, cityId).ok;
}

// #592 MR5: active conversion via missionary preach. Grants PREACH_POINTS toward the
// owner's own religion (doubled to PREACH_OCCUPIED_DOUBLE if the owner has completed
// missionary-zeal AND the target city is currently under that owner's occupation),
// consumes one charge, and puts the missionary on a personal cooldown — or consumes the
// unit outright if that was its last charge. A successful conversion also starts the
// city's anti-flip-flop cooldown (see CityFaith.conversionCooldownUntilTurn), exempting
// the city's own owner so a future re-preach back to their own faith is never blocked.
export function preach(state: GameState, unitId: string, cityId: string, bus: EventBus): PreachResult {
  const eligibility = resolvePreach(state, unitId, cityId);
  if (!eligibility.ok) return { ...eligibility, state };

  const { city, faith, owner, religion, unit, charges } = eligibility;
  const hasZeal = owner.techState.completed.includes('missionary-zeal');
  // "a city the owner holds under occupation" — city.owner must be the missionary's own
  // civ. Without this check, a rival's occupied city (captured from some third civ) would
  // incorrectly grant the doubled bonus to any preaching civ with missionary-zeal, not
  // just the actual occupier.
  const isDoubled = hasZeal && !!city.occupation && city.owner === unit.owner;
  const pointsGranted = isDoubled ? PREACH_OCCUPIED_DOUBLE : PREACH_POINTS;

  const { cityFaith: updatedFaith, converted } = applyCityConversionPoints(faith, religion.id, pointsGranted);

  const safeTurn = Number.isFinite(state.turn) ? state.turn : 0;
  let cityFaith = { ...(state.cityFaith ?? {}) };
  if (converted) {
    cityFaith = {
      ...cityFaith,
      [cityId]: {
        religionId: religion.id,
        conversionCooldownUntilTurn: safeTurn + CITY_CONVERSION_COOLDOWN_TURNS,
        conversionCooldownExemptCivId: city.owner,
      },
    };
    bus.emit('religion:city-converted', { cityId, toReligionId: religion.id, fromReligionId: faith?.religionId });
  } else {
    cityFaith = { ...cityFaith, [cityId]: { ...updatedFaith, religionId: faith?.religionId ?? religion.id } };
  }

  const chargesRemaining = charges - 1;
  const unitConsumed = chargesRemaining <= 0;

  const afterAction: GameState = unitConsumed
    ? removeUnits(state, [unitId], { reason: 'consumed' }).state
    : withUnit(state, { ...unit, chargesRemaining, missionaryCooldownUntilTurn: safeTurn + MISSIONARY_ACTION_COOLDOWN_TURNS });

  bus.emit('religion:preached', { cityId, unitId, civId: unit.owner, points: pointsGranted, unitConsumed });

  return {
    ok: true,
    state: { ...afterAction, cityFaith },
    converted,
    unitConsumed,
  };
}
