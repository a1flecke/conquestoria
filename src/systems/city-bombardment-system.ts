import type { Result } from '@/kernel/result';
import type { GameState, Unit } from '@/core/types';
import { getPromotionCityDamageMultiplier } from '@/systems/unit-promotions';
import { getOwnedCityCount, isHostileOwnerTo, resolveChallengeForCiv, withCity, withUnit } from '@/domain/civs';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { getVisibility, isUnitConcealedFrom } from '@/domain/visibility';
import { isPirateOwner } from '@/kernel/owner-kind';
import { resolveCoastalBatteryCounterfire, type CoastalBatteryCounterfireEvent } from '@/systems/coastal-defense-system';
import {
  applyCitySiegeOutcome,
  getBombardmentGarrisonMitigation,
  getCityCounterFireDamage,
  getCityGarrisonUnit,
  getRemainingBombardmentCap,
  MINOR_CIV_SIEGE_OWNER,
  recordBombardment,
  resolveCitySiegeDamage,
  resolveCitySiegeOwner,
} from '@/systems/city-siege-system';
import { mapDistance } from '@/kernel/hex-utils';
import { estimateCombatEraForViewer, resolveCivilizationEra } from '@/domain/research';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { getCitySiegeRoleMultiplier, UNIT_DEFINITIONS } from '@/domain/roster';
import { removeUnits } from '@/systems/unit-removal-system';
import { isCityBreachedBy } from '@/systems/city-breach';
import { surviveLethalHitWithGeneTherapy } from '@/systems/gene-therapy-system';
import { canSpendUnitAction } from '@/systems/unit-order-state';
import { isBasedAirUnit } from '@/systems/air-base-state';

export type CityBombardmentSource = 'player' | 'ai';

/**
 * #974: damage coefficient shared by every domain. Inherited unchanged from the naval-only
 * predecessor so naval bombardment damage stays bit-identical to pre-#974 behaviour.
 */
export const CITY_BOMBARDMENT_COEFFICIENT = 0.4;

/**
 * A walled city returns fire on a bombardier standing right next to it. Beyond this the
 * attacker is safe -- which is precisely what makes a slow, expensive, longer-ranged siege
 * unit worth its cost over a cheap adjacent one.
 */
export const CITY_COUNTERFIRE_RANGE = 1;

export interface CityBombardmentInput {
  attackerUnitId: string;
  cityId: string;
  source: CityBombardmentSource;
  /** Enforce attacker tile visibility when true (command dispatch always enforces visibility). */
  requireVisibility?: boolean;
}

export interface CityBombardmentEvent {
  cityId: string;
  recipientCivId: string;
  source: CityBombardmentSource;
  hpLost: number;
  domain: 'land' | 'naval' | 'air';
}

export type CityBombardmentFailure =
  | 'missing-attacker-or-city'
  | 'missing-city-owner'
  | 'not-bombard-capable'
  | 'no-action-points'
  | 'out-of-range'
  | 'not-hostile'
  | 'not-visible'
  | 'no-damage';

export type CityBombardmentLegality = Result<{ distance: number }, Exclude<CityBombardmentFailure, 'missing-attacker-or-city' | 'missing-city-owner' | 'no-damage'>>;

/**
 * Whether `attacker` may bombard `city` right now.
 *
 * Deliberately NOT built on `canUnitAttackTarget`: that helper resolves a coordinate, and a
 * garrisoned city tile resolves to the garrison UNIT, never the city. Reusing it would have
 * made a defended city un-bombardable -- which defeats the whole "bombard through the
 * garrison" rule (#974). Bombarding a city and attacking the unit standing in it are two
 * different actions on the same tile, so they need two different legality checks.
 */
/**
 * Whether a unit of this type and owner can ever bombard a city, whatever the board says: the capability half of
 * `canUnitBombardCity`. #1876: the AI asks it to tell a city's real threats from a ship that can only hit units.
 */
export function isCityBombardmentCapable(attacker: Pick<Unit, 'type' | 'owner'>): boolean {
  const profile = getUnitAttackProfile(attacker.type);
  return UNIT_DEFINITIONS[attacker.type].strength > 0
    && (profile.kind === 'ranged' || profile.kind === 'bombard')
    && profile.targets.includes('city')
    // Pirates raid shipping and coastlines; they never attack cities (pirate-factions design).
    && !isPirateOwner(attacker.owner);
}

export function canUnitBombardCity(
  state: GameState,
  attacker: Unit,
  city: { owner: string; position: { q: number; r: number } },
  options: { requireVisibility?: boolean } = {},
): CityBombardmentLegality {
  if (!Number.isFinite(attacker.health) || attacker.health <= 0 || attacker.transportId || isBasedAirUnit(attacker) || !isCityBombardmentCapable(attacker)) {
    return { ok: false, reason: 'not-bombard-capable' };
  }
  if (!canSpendUnitAction(attacker, state.turn)) return { ok: false, reason: 'no-action-points' };
  if (!isHostileOwnerTo(state, attacker.owner, city.owner)) return { ok: false, reason: 'not-hostile' };

  const distance = mapDistance(state.map, attacker.position, city.position);
  if (distance <= 0 || distance > getUnitAttackProfile(attacker.type).range) return { ok: false, reason: 'out-of-range' };

  if (options.requireVisibility) {
    const visibility = state.civilizations[attacker.owner]?.visibility;
    if (!visibility || getVisibility(visibility, city.position) !== 'visible') {
      return { ok: false, reason: 'not-visible' };
    }
  }
  return { ok: true, distance };
}

export type CityBombardmentResult = Result<{ state: GameState; hpLost: number; counterFireDamage: number; attackerDied: boolean; cityEvent?: CityBombardmentEvent; batteryEvent?: CoastalBatteryCounterfireEvent }, CityBombardmentFailure, { state: GameState }>;

function consumeAttackAction(state: GameState, attackerId: string): GameState {
  const current = state.units[attackerId];
  if (!current) return state;
  return withUnit(state, { ...current, hasActed: true, movementPointsLeft: 0, lastCombatTurn: state.turn });
}

/** Raw damage before any city defense mitigation. */
export function getCityBombardmentRawDamage(attacker: Unit): number {
  const safeHealth = Number.isFinite(attacker.health) ? Math.max(0, attacker.health) : 0;
  return Math.max(
    1,
    Math.round(UNIT_DEFINITIONS[attacker.type].strength * (safeHealth / 100) * CITY_BOMBARDMENT_COEFFICIENT
      * getCitySiegeRoleMultiplier(attacker.type) * getPromotionCityDamageMultiplier(attacker)),
  );
}

export interface CityBombardmentPreview {
  /** HP the city would actually lose, after mitigation, garrison halving and the cap. */
  hpLoss: number;
  /** HP the city would lose ignoring this turn's cap -- used to tell the two causes apart. */
  hpLossBeforeCap: number;
  /** HP this city may still lose to bombardment this turn. */
  capRemaining: number;
  /** Damage the attacker would take in return (adjacent, walled cities only). */
  counterFire: number;
  hasGarrison: boolean;
}

export interface CityBombardmentPreviewOptions {
  /**
   * When provided and `city.owner !== viewerId`, redacts enemy-private state:
   * enemy completed technologies are neutralised (`[]`), combat era is estimated via
   * `estimateCombatEraForViewer`, and concealed units on the city hex are ignored.
   */
  readonly viewerId?: string;
}

/**
 * What a bombardment WOULD do, without mutating anything. The preview panel and the AI's
 * scoring both need the number before committing, and computing it here rather than in each
 * caller is what keeps the figure the player is shown identical to the one that lands.
 */
export function previewUnitCityBombardment(
  state: GameState,
  attacker: Unit,
  city: GameState['cities'][string],
  options: CityBombardmentPreviewOptions = {},
): CityBombardmentPreview {
  const viewerId = options.viewerId;
  const enemyViewerId = viewerId !== undefined && city.owner !== viewerId ? viewerId : undefined;
  const siegeOwner = enemyViewerId !== undefined
    ? MINOR_CIV_SIEGE_OWNER
    : (resolveCitySiegeOwner(state, city.owner) ?? MINOR_CIV_SIEGE_OWNER);
  const domain = UNIT_DEFINITIONS[attacker.type].domain ?? 'land';
  const hasGarrison = getCityGarrisonUnit(
    state.units,
    city,
    enemyViewerId !== undefined
      ? unit => !isUnitConcealedFrom(state, unit, enemyViewerId)
      : undefined,
  ) !== undefined;
  const capRemaining = getRemainingBombardmentCap(city, state.turn);
  const rawDamage = getCityBombardmentRawDamage(attacker);
  const era = enemyViewerId !== undefined
    ? estimateCombatEraForViewer(state, enemyViewerId, city.owner)
    : resolveCivilizationEra(siegeOwner.techState.completed);

  const shared = {
    city,
    ownerCiv: siegeOwner,
    rawDamage,
    attackerDomain: domain,
    hasGarrison,
    ignoreGarrison: true,
    garrisonMitigation: getBombardmentGarrisonMitigation(city, attacker.owner),
    isOwnersLastCity: getOwnedCityCount(state, city.owner) <= 1,
    preventDestruction: true,
    era,
    challenge: resolveChallengeForCiv(state, city.owner),
  } as const;

  const uncapped = resolveCitySiegeDamage({ ...shared });
  const capped = resolveCitySiegeDamage({ ...shared, maxHpLoss: capRemaining });

  const distance = mapDistance(state.map, attacker.position, city.position);
  // #982: same domain tag as resolveUnitCityBombardment's own counter-fire
  // roll below and pirate-system.ts's ship counter-fire, so the preview a
  // player sees matches what actually lands. Was `turn*7919` alone -- no
  // gameId, no attacker/city identity, shared by every bombardment in the
  // game on a given turn.
  const counterFire = distance <= CITY_COUNTERFIRE_RANGE && !isCityBreachedBy(city, attacker.owner)
    ? getCityCounterFireDamage(city, siegeOwner, domain, UNIT_DEFINITIONS[attacker.type].strength, false, Math.floor(createSimulationRng(state, { domain: 'city-counter-fire', actorId: attacker.id, targetId: city.id })() * 2147483647))
    : 0;

  return {
    hpLoss: capped.hpLost,
    hpLossBeforeCap: uncapped.hpLost,
    capRemaining,
    counterFire,
    hasGarrison,
  };
}

/**
 * Resolves a non-capturing bombardment against a hostile city, for land, naval, or air
 * attackers alike (#974).
 *
 * This is the single mutation seam shared by player input and AI tactics. Before #974 its
 * naval-only predecessor was fully built and unit-tested but **unreachable from the
 * player's seat** -- the one route to it required `targetType === 'unit'`, which a city
 * never is -- so only the AI could bombard a city.
 *
 * Never captures, razes, or destroys: `preventDestruction` floors the city at 1 HP, and
 * ownership changes only through the land capture flow.
 */
export function resolveUnitCityBombardment(
  state: GameState,
  input: CityBombardmentInput,
): CityBombardmentResult {
  const attacker = state.units[input.attackerUnitId];
  const city = state.cities[input.cityId];
  if (!attacker || !city) return { ok: false, state, reason: 'missing-attacker-or-city' };

  const legality = canUnitBombardCity(state, attacker, city, { requireVisibility: input.requireVisibility });
  if (!legality.ok) return { ok: false, state, reason: legality.reason };

  // A minor civ (city-state) has no Civilization record at all. Bombarding one is legal --
  // resolveCitySiegeOwner returns the empty-tech/zero-gold stand-in, since neither a tech defense
  // bonus nor a sack payout applies. Only CAPTURE is major-civ-only (see resolveCityInteraction).
  const ownerCiv = resolveCitySiegeOwner(state, city.owner) ?? MINOR_CIV_SIEGE_OWNER;

  const domain = UNIT_DEFINITIONS[attacker.type].domain ?? 'land';
  const hasGarrison = getCityGarrisonUnit(state.units, city) !== undefined;

  const siege = resolveCitySiegeDamage({
    city,
    ownerCiv,
    rawDamage: getCityBombardmentRawDamage(attacker),
    attackerDomain: domain,
    hasGarrison,
    // A unit deliberately spending its action fires through a garrison, at half effect.
    // Ambient barbarian/pirate siege ticks keep the hard block (#974).
    ignoreGarrison: true,
    garrisonMitigation: getBombardmentGarrisonMitigation(city, attacker.owner),
    maxHpLoss: getRemainingBombardmentCap(city, state.turn),
    isOwnersLastCity: getOwnedCityCount(state, city.owner) <= 1,
    preventDestruction: true,
    era: resolveCivilizationEra(ownerCiv.techState.completed),
    challenge: resolveChallengeForCiv(state, city.owner),
  });

  // A shot that cannot scratch the city (fortifications absorb it, a garrison halves it
  // below 1, or this city's per-turn cap is already spent) must never burn the unit's turn.
  // The caller surfaces the reason instead -- see resolveCityInteraction's `denied`.
  if (siege.hpLost <= 0) return { ok: false, state, reason: 'no-damage' };

  const battery = resolveCoastalBatteryCounterfire(state, {
    cityId: city.id,
    attackerUnitId: attacker.id,
    attackerDomain: domain,
    cityDamage: siege.hpLost,
    source: input.source,
  });

  let nextState = applyCitySiegeOutcome(battery.state, city.id, siege);
  const bombardedCity = nextState.cities[city.id];
  if (bombardedCity) {
    nextState = withCity(nextState, { ...bombardedCity, bombardment: recordBombardment(city, state.turn, siege.hpLost) });
  }

  // Walls answer an adjacent bombardier regardless of garrison: `hasGarrison: false` is
  // passed deliberately so standing next to a walled city is risky whether or not it is
  // defended, while standing off at range 2-3 stays safe.
  let counterFireDamage = 0;
  let attackerDied = Boolean(battery.event?.attackerDied);
  // #939: open walls (a Siegemaster's Breach) do not answer the breaching civ's guns.
  // Skip wall counter-fire if the Coastal Battery already destroyed the attacker.
  if (!attackerDied && legality.distance <= CITY_COUNTERFIRE_RANGE && !isCityBreachedBy(city, attacker.owner)) {
    // #982: same domain tag as the preview above -- what was previewed
    // matches what lands, given the same state.
    counterFireDamage = getCityCounterFireDamage(
      city,
      ownerCiv,
      domain,
      UNIT_DEFINITIONS[attacker.type].strength,
      false,
      Math.floor(createSimulationRng(state, { domain: 'city-counter-fire', actorId: attacker.id, targetId: city.id })() * 2147483647),
    );
  }
  if (counterFireDamage > 0) {
    const current = nextState.units[attacker.id];
    if (current) {
      const healthAfter = current.health - counterFireDamage;
      const geneTherapySurvivor = healthAfter <= 0 ? surviveLethalHitWithGeneTherapy(current) : null;
      if (geneTherapySurvivor) {
        nextState = withUnit(nextState, geneTherapySurvivor);
      } else if (healthAfter <= 0) {
        attackerDied = true;
        nextState = removeUnits(nextState, [attacker.id], { reason: 'destroyed' }).state;
      } else {
        nextState = withUnit(nextState, { ...current, health: healthAfter });
      }
    }
  }

  if (!attackerDied) nextState = consumeAttackAction(nextState, attacker.id);

  return {
    ok: true,
    state: nextState,
    hpLost: siege.hpLost,
    counterFireDamage,
    attackerDied,
    cityEvent: { cityId: city.id, recipientCivId: city.owner, source: input.source, hpLost: siege.hpLost, domain },
    batteryEvent: battery.event,
  };
}
