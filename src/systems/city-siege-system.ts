import type { WorkingState } from '@/core/working-state';
import { getPromotionCityDamageMultiplier } from '@/systems/unit-promotions';
import { requireIndex } from '@/systems/record-entry';
import type { City, CivBonusEffect, GameMap, GameState, HexCoord, Unit } from '@/core/types';
import { resolveCivDefinition } from '@/systems/civ-registry';
import type { OpponentChallenge } from '@/core/types/ai';
import { OPPONENT_CHALLENGE_PROFILES } from '@/systems/opponent-challenge';
import { getCityDefenseBreakdown } from '@/systems/combat-system';
import { getVeterancyCombatModifier } from '@/systems/veterancy-tiers';
import { mapDistance, hexKey } from '@/kernel/hex-utils';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';
import { isAtWar } from '@/systems/diplomacy-queries';
import { getRiverDefensePenalty, isRiverBetween } from '@/systems/river-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { CITY_BREACH_ASSAULT_MULTIPLIER, isCityBreachExpired, isCityBreachedBy } from '@/systems/city-breach';
import { resolveAirBaseLoss } from '@/systems/air-base-loss';
import { releaseRecordsOfRemovedCity } from '@/systems/city-removal-records';
import { findLegalSpawnTile, spawnNeighbours } from '@/systems/unit-spawn-placement';
import { syncTransportCargoPositions } from '@/systems/transport-system';
import { lehmerRng } from '@/kernel/deterministic-rng';
import { computeRatioDamage, limitHit } from './combat-damage';
import { clamp } from '@/kernel/compare';
import { withUnit } from '@/systems/unit-record';
import { withCity } from '@/systems/city-record';
// Retuned from the design doc's original 5/3 (#522 pre-merge review): a population-1
// unwalled outpost at 5+1*3=8 put a warrior (strength 10, the cheapest and most common
// early-capture unit) at only a ~55-57% win rate against the "trivially weak" reference
// case the design explicitly called out -- a near coin-flip for the single most common
// early-expansion action, not the "reliably favors an era-appropriate attacker" the
// spec required. 2/2 keeps a population-1 outpost's warrior win rate around ~70%
// (strongly favorable, matching intent) while a fully walled/teched/high-population
// city still meaningfully contests even a late-game tank (~48% win rate) via the
// multiplier chain, not the linear base.
export const CITY_BASE_STRENGTH = 2;
export const CITY_STRENGTH_PER_POPULATION = 2;

// A city's intrinsic combat strength — used both for a player's single-exchange assault
// (#522, city-capture-system.ts) and for naval/land counter-fire (below). Population
// always contributes a baseline (an unwalled city is not defenseless, just weak); walls
// and defensive techs multiply on top via the SAME getCityDefenseBreakdown a garrisoned
// defender already uses, so a city's own defense and its garrison's defense never
// diverge in formula.
// #966: takes the defender's completed techs rather than a whole `Civilization`. That list
// was the only thing this ever read off the record, and minor civs (city-states) have no
// `techState` at all -- `MinorCivState` carries none -- so the old signature made it
// structurally impossible to compute a city-state's defense. Callers pass
// `state.civilizations[city.owner]?.techState.completed ?? []`, which yields `[]` for a
// minor civ automatically.
export function getCityIntrinsicStrength(
  city: City,
  defenderCompletedTechs: readonly string[],
  attackerDomain: 'land' | 'naval' | 'air',
): number {
  const population = Number.isFinite(city.population) ? Math.max(0, city.population) : 0;
  const base = CITY_BASE_STRENGTH + population * CITY_STRENGTH_PER_POPULATION;
  const breakdown = getCityDefenseBreakdown({
    cityBuildings: city.buildings,
    defenderCompletedTechs,
    attackerDomain,
  });
  return base * breakdown.multiplier + breakdown.flatBonus;
}

// #966: a bombarded city is easier to storm. Without this, reducing a city's HP buys the
// attacker nothing toward taking it, and the whole bombardment loop is hollow -- city.hp
// and the capture roll were two systems that never touched.
//
// Deliberately floored: a city pounded to rubble keeps CITY_HP_DEFENSE_FLOOR of its
// defense, so bombarding is decisive help rather than a free capture. Against a pop-15
// Walls + Star Fort + Fortification-Engineering city (intrinsic 54) this moves a Tank from
// ~55% to ~75% while an Archer only reaches ~65%.
//
// At full HP the scale is exactly 1, which is the prime directive of this change: every
// number tuned before #966 -- the ~70% warrior-vs-outpost and ~48% tank-vs-metropolis
// reference points in the comment above -- is untouched.
export const CITY_HP_DEFENSE_FLOOR = 0.4;

export function cityHpDefenseScale(city: City): number {
  const hp = city.hp !== undefined && Number.isFinite(city.hp) ? city.hp : CITY_HP_MAX;
  const clamped = clamp(hp, 0, CITY_HP_MAX);
  return CITY_HP_DEFENSE_FLOOR + (1 - CITY_HP_DEFENSE_FLOOR) * (clamped / CITY_HP_MAX);
}

/**
 * The defense a LAND ASSAULT actually fights through, i.e. intrinsic strength scaled by
 * how wrecked the city is.
 *
 * Surgical by design: only `calculateCityAssaultStrengths` consumes this.
 * `getCityIntrinsicStrength` stays HP-blind, so counter-fire
 * (`getCityCounterFireDamage`) and the city panel's displayed Defense rating keep their
 * exact pre-#966 behaviour, and bombardment DAMAGE mitigation stays HP-blind too -- were
 * damage to scale with HP as well, each hit would land harder than the last and a siege
 * would run away with itself.
 */
export function getEffectiveCityAssaultDefense(
  city: City,
  defenderCompletedTechs: readonly string[],
): number {
  return getCityIntrinsicStrength(city, defenderCompletedTechs, 'land') * cityHpDefenseScale(city);
}

export interface CityAssaultStrengthBreakdown {
  attackerStrength: number;
  intrinsicStrength: number;
  winProbability: number;
}

export interface CityAssaultOptions {
  /** Applied after normal health, veterancy, and river calculations. */
  attackerMultiplier?: number;
  /**
   * The city owner's civilization bonus (#1692 A12). REQUIRED, written as `undefined` when there is none: an
   * optional key is one a caller simply never writes, and the preview, the executor and the AI would then disagree
   * about a Gondor city's odds. Build it with `getCityOwnerBonus(state, city)`.
   */
  defenderBonus: CivBonusEffect | undefined;
}

/** The civilization bonus of whoever owns the city (city-states and unknown owners have none). */
export function getCityOwnerBonus(state: GameState, city: Pick<City, 'owner'>): CivBonusEffect | undefined {
  return resolveCivDefinition(state, state.civilizations[city.owner]?.civType ?? '')?.bonusEffect;
}

/** Gondor "White City": a walled city is harder to storm. Bombardment and counter-fire are unchanged. */
export function getFortifiedCityDefenseMultiplier(city: City, defenderBonus: CivBonusEffect | undefined): number {
  if (defenderBonus?.type !== 'fortified_defense') return 1;
  return (city.buildings).includes('walls') ? 1 + defenderBonus.defenseBonus : 1;
}

// Mirrors calculateCombatStrengths' attacker-side formula exactly (combat-system.ts) --
// health-scaled, veterancy-modified, river-penalized -- so the odds shown to the player
// (and used by resolveCityAssault below) are computed the same way real combat odds are.
export function calculateCityAssaultStrengths(
  attacker: Unit,
  city: City,
  defenderCompletedTechs: readonly string[],
  map: GameMap,
  options: CityAssaultOptions,
): CityAssaultStrengthBreakdown {
  const attackerDefinition = UNIT_DEFINITIONS[attacker.type];
  const riverAttackPenalty = getRiverDefensePenalty(
    isRiverBetween(map, attacker.position, city.position),
  );
  const attackerStrength = attackerDefinition.strength
    * (attacker.health / 100)
    * (1 + getVeterancyCombatModifier(attacker))
    * (1 + riverAttackPenalty)
    * (attackerDefinition.cityAssaultMultiplier ?? 1)
    * getPromotionCityDamageMultiplier(attacker)
    * (options.attackerMultiplier ?? 1)
    // #939: open walls (a Siegemaster's Breach) help only the breaching civ's own assault. Applied here so every
    // preview, executor and AI evaluation that goes through this function agrees.
    * (isCityBreachedBy(city, attacker.owner) ? CITY_BREACH_ASSAULT_MULTIPLIER : 1);
  // #966: HP-scaled. Identical to the raw intrinsic strength at full HP.
  const intrinsicStrength = getEffectiveCityAssaultDefense(city, defenderCompletedTechs)
    * getFortifiedCityDefenseMultiplier(city, options.defenderBonus);
  const winProbability = attackerStrength / (attackerStrength + intrinsicStrength);
  return { attackerStrength, intrinsicStrength, winProbability };
}

// Win/lose only -- deliberately does not compute damage. Damage is
// getCityCounterFireDamage's responsibility (unconditional on win/lose, applied by the
// caller) so the same formula serves the player, barbarian, and pirate paths uniformly.
export function resolveCityAssault(
  attackerStrength: number,
  intrinsicStrength: number,
  seed: number,
): { attackerWins: boolean } {
  const totalStrength = attackerStrength + intrinsicStrength;
  if (totalStrength === 0) return { attackerWins: true };
  const atkRatio = attackerStrength / totalStrength;
  const rng = lehmerRng(seed);
  const randomFactor = 0.8 + rng() * 0.4;
  const adjustedRatio = clamp(atkRatio * randomFactor, 0.05, 0.95);
  return { attackerWins: rng() < adjustedRatio };
}

// Counter-fire damage to a hostile unit attacking a walled, ungarrisoned city (#522) --
// applies uniformly to player, barbarian, and pirate attackers (three call sites: this
// helper, city-capture-system.ts, turn-manager.ts, pirate-system.ts). Scales INVERSELY
// with attacker strength through the same formula as a unit's counter-attack
// (combat-damage.ts) -- a flat fraction of intrinsic strength would have ignored that
// convention (caught in design review).
export function getCityCounterFireDamage(
  city: City,
  ownerCiv: CitySiegeOwner,
  attackerDomain: 'land' | 'naval' | 'air',
  attackerStrength: number,
  hasGarrison: boolean,
  seed: number,
): number {
  if (hasGarrison) return 0;
  if (!(city.buildings).includes('walls')) return 0;

  return rollCityReturnDamage(city, ownerCiv, attackerDomain, attackerStrength, seed);
}

/** A city's hit on one assaulting unit never exceeds this, so walls cannot kill a full-health unit outright. */
export const CITY_RETURN_DAMAGE_MAX = 60;

/** What the attacker takes from the shared exchange formula (#2342), on the unscaled (Iron onward) base. */
function cityReturnHit(attackerStrength: number, intrinsicStrength: number, ratioRoll: number, baseRoll: number): number {
  const { taken } = computeRatioDamage({
    atkStrength: attackerStrength, defStrength: intrinsicStrength, ratioRoll, baseRoll, eraScale: 1,
  });
  return limitHit(taken, CITY_RETURN_DAMAGE_MAX);
}

/**
 * The one damage roll a city deals an attacking unit. Walled cities apply it as return fire before an assault
 * (`getCityCounterFireDamage`); an open city applies it only to an assault that fails (#2341).
 */
export function rollCityReturnDamage(
  city: City,
  ownerCiv: CitySiegeOwner,
  attackerDomain: 'land' | 'naval' | 'air',
  attackerStrength: number,
  seed: number,
): number {
  const intrinsicStrength = getCityIntrinsicStrength(city, ownerCiv.techState.completed, attackerDomain);
  if (attackerStrength + intrinsicStrength === 0) return 0;
  const rng = lehmerRng(seed);
  const ratioRoll = rng();
  return cityReturnHit(attackerStrength, intrinsicStrength, ratioRoll, rng());
}

/** The lowest and highest `rollCityReturnDamage` can return, for previews and AI estimates. */
export function getCityReturnDamageRange(
  city: City,
  ownerCiv: CitySiegeOwner,
  attackerDomain: 'land' | 'naval' | 'air',
  attackerStrength: number,
): { min: number; max: number } {
  const intrinsicStrength = getCityIntrinsicStrength(city, ownerCiv.techState.completed, attackerDomain);
  if (attackerStrength + intrinsicStrength === 0) return { min: 0, max: 0 };
  return {
    min: cityReturnHit(attackerStrength, intrinsicStrength, 1, 0),
    max: cityReturnHit(attackerStrength, intrinsicStrength, 0, 1),
  };
}

/**
 * True when a walled city's return fire alone could destroy this unit before its assault is rolled (#2342: one hit
 * can now take up to `CITY_RETURN_DAMAGE_MAX`). For an ungarrisoned city.
 */
export function canCounterFireDestroy(city: City, ownerCiv: CitySiegeOwner, attacker: Unit, attackerStrength: number): boolean {
  if (!city.buildings.includes('walls') || isCityBreachedBy(city, attacker.owner)) return false;
  return getCityReturnDamageRange(city, ownerCiv, 'land', attackerStrength).max >= attacker.health;
}

/**
 * #2341: the health a unit stands to lose if its assault on an ungarrisoned city fails, or undefined when the city
 * has intact walls for this attacker (they answer before the assault instead). Never takes the unit's last HP.
 */
export function getFailedAssaultHpLossRange(
  city: City,
  ownerCiv: CitySiegeOwner,
  attacker: Pick<Unit, 'owner' | 'health'>,
  attackerStrength: number,
): { min: number; max: number } | undefined {
  if (city.buildings.includes('walls') && !isCityBreachedBy(city, attacker.owner)) return undefined;
  const range = getCityReturnDamageRange(city, ownerCiv, 'land', attackerStrength);
  const spare = Math.max(0, attacker.health - 1);
  return { min: Math.min(range.min, spare), max: Math.min(range.max, spare) };
}

export interface CitySiegeOwner {
  techState: { completed: readonly string[] };
  gold: number;
}

export const MINOR_CIV_SIEGE_OWNER: CitySiegeOwner = {
  techState: { completed: [] },
  gold: 0,
};

/**
 * Resolves the siege-relevant owner record for any city (major civilization or minor civ /
 * city-state). Returns undefined only when `ownerId` belongs to neither table.
 */
export function resolveCitySiegeOwner(state: GameState, ownerId: string): CitySiegeOwner | undefined {
  const major = state.civilizations[ownerId];
  if (major) return major;
  if (state.minorCivs[ownerId]) return MINOR_CIV_SIEGE_OWNER;
  return undefined;
}

export interface CitySiegeInput {
  city: City;
  ownerCiv: CitySiegeOwner;
  rawDamage: number;
  attackerDomain: 'land' | 'naval' | 'air';
  hasGarrison: boolean;
  // A siege never eliminates a civilization — the last city sacks, never destroys (#522).
  // A civ is only ever ended by another civ's conquest. Optional/defaults false so
  // existing direct-construction call sites keep their current destroy behavior.
  isOwnersLastCity?: boolean;
  /** Offshore bombardment reduces a city to one HP; only land capture can change ownership. */
  preventDestruction?: boolean;
  /**
   * #974: a unit deliberately spending its action to bombard fires THROUGH a garrison;
   * only the ambient barbarian/pirate siege tick keeps the hard block. Defaults false so
   * every existing caller behaves exactly as before.
   */
  ignoreGarrison?: boolean;
  /**
   * Damage multiplier applied only when `ignoreGarrison` is set AND the city is garrisoned.
   * Keeps "station a defender" meaningful counterplay even though it no longer makes the
   * city's HP untouchable. Defaults to 1 (no mitigation).
   */
  garrisonMitigation?: number;
  /**
   * Upper bound on HP lost in this one resolution. This is how the per-city per-turn
   * bombardment cap is enforced -- friendly stacking is uncapped in this codebase, so
   * without a cap a stack of cheap units would floor any city in a single turn.
   */
  maxHpLoss?: number;
  era: number;
  challenge: OpponentChallenge;
}

export type CitySiegeOutcome = 'blocked' | 'damaged' | 'sacked' | 'destroyed';

export interface CitySiegeResult {
  hpLost: number;
  newHp: number;
  outcome: CitySiegeOutcome;
  goldLost: number;
}

export const SACK_GOLD_LOSS_FRACTION = 0.15;

// A garrisoned defender fully blocks city-HP damage — the barbarian/pirate equivalent
// of beginMajorCityAssault's "city-defended" gate for player-vs-player capture. This
// also means HP can only ever reach 0 on an undefended city, so no separate
// "destroy only if ungarrisoned" check is needed below.
export function resolveCitySiegeDamage(input: CitySiegeInput): CitySiegeResult {
  const currentHp = input.city.hp ?? 100;

  if (input.hasGarrison && !input.ignoreGarrison) {
    return { hpLost: 0, newHp: currentHp, outcome: 'blocked', goldLost: 0 };
  }

  const breakdown = getCityDefenseBreakdown({
    cityBuildings: input.city.buildings,
    defenderCompletedTechs: input.ownerCiv.techState.completed,
    attackerDomain: input.attackerDomain,
  });
  let mitigatedDamage = Math.max(
    0,
    Math.round(
      (input.rawDamage * breakdown.bombardmentDamageMultiplier) / breakdown.multiplier,
    ) - breakdown.flatBonus,
  );
  // Garrison mitigation first, then the per-turn cap. Order matters: capping first and
  // halving second would let a garrison shrink an already-capped shot twice over.
  if (input.hasGarrison && input.ignoreGarrison) {
    mitigatedDamage = Math.floor(mitigatedDamage * (input.garrisonMitigation ?? 1));
  }
  if (input.maxHpLoss !== undefined) {
    mitigatedDamage = Math.min(mitigatedDamage, Math.max(0, input.maxHpLoss));
  }
  const newHp = Math.max(0, currentHp - mitigatedDamage);

  if (newHp > 0) {
    return { hpLost: currentHp - newHp, newHp, outcome: 'damaged', goldLost: 0 };
  }

  if (input.preventDestruction) {
    return { hpLost: currentHp - 1, newHp: 1, outcome: 'damaged', goldLost: 0 };
  }

  const destructionEra = OPPONENT_CHALLENGE_PROFILES[input.challenge].citySiegeDestructionEra;
  if (input.era > destructionEra && !input.isOwnersLastCity) {
    return { hpLost: currentHp, newHp: 0, outcome: 'destroyed', goldLost: 0 };
  }

  const goldLost = Math.round(input.ownerCiv.gold * SACK_GOLD_LOSS_FRACTION);
  return { hpLost: currentHp - 1, newHp: 1, outcome: 'sacked', goldLost };
}

// Immutable state transform for a resolveCitySiegeDamage result. 'blocked' never
// reaches here from a real caller (no HP change to apply) but is a documented no-op
// for callers that don't special-case it.
export function applyCitySiegeOutcome(state: GameState, cityId: string, result: CitySiegeResult): GameState {
  if (result.outcome === 'blocked') return state;

  const city = state.cities[cityId];
  if (!city) return state;

  if (result.outcome === 'destroyed') {
    // The city's airfield goes with it: its aircraft rebase or are lost (`facility-removed`), as
    // when a city is razed. Ships in its port are left on land once the city is gone, so each moves
    // to the nearest water it can sail (cargo with it); a ship with none stays.
    // Its own records go too (material commitment, national projects, faith, wonder project), as on a raze.
    let next = resolveAirBaseLoss(releaseRecordsOfRemovedCity(state, cityId), { kind: 'city', cityId }, { kind: 'facility-removed' }).state;
    const { [cityId]: _removed, ...remainingCities } = next.cities;
    const ownerCiv = next.civilizations[city.owner];
    next = {
      ...next,
      cities: remainingCities,
      civilizations: ownerCiv
        ? {
          ...next.civilizations,
          [city.owner]: { ...ownerCiv, cities: ownerCiv.cities.filter(id => id !== cityId) },
        }
        : next.civilizations,
    };
    const cityKey = hexKey(city.position);
    const shipsInPort = Object.values(next.units)
      .filter(unit => !unit.transportId && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'naval'
        && hexKey(unit.position) === cityKey)
      .map(unit => unit.id)
      .sort();
    for (const shipId of shipsInPort) {
      const ship = requireIndex(next.units, shipId);
      const water = findLegalSpawnTile(
        next,
        { ownerId: ship.owner, unitType: ship.type, stacking: 'same-owner' },
        spawnNeighbours(next, city.position),
      );
      if (!water) continue;
      next = withUnit(next, { ...ship, position: { ...water } });
      if (ship.cargoUnitIds?.length) next = syncTransportCargoPositions(next, shipId);
    }
    return next;
  }

  const ownerCiv = state.civilizations[city.owner];
  return {
    ...withCity(state, { ...city, hp: result.newHp }),
    civilizations: ownerCiv && result.goldLost > 0
      ? {
        ...state.civilizations,
        [city.owner]: { ...ownerCiv, gold: Math.max(0, (Number.isFinite(ownerCiv.gold) ? ownerCiv.gold : 0) - result.goldLost) },
      }
      : state.civilizations,
  };
}

// A city tile is "garrisoned" if a map unit owned by the city's owner occupies it. Aircraft based at
// its airfield and cargo aboard a ship are not map units and never garrison it, exactly as they never
// defend it against a capture (`beginMajorCityAssault`). Counting a based aircraft made a city with
// planes at its airfield immune to barbarian and pirate sieges (the raider found nothing it could
// attack and simply stood beside the city) and halved every bombardment of it.
export function getCityGarrisonUnit(
  units: Record<string, Unit>,
  city: Pick<City, 'owner' | 'position'>,
  include?: (unit: Unit) => boolean,
): Unit | undefined {
  const cityKey = hexKey(city.position);
  return Object.values(units).find(unit =>
    unit.owner === city.owner && !unit.transportId && !unit.airBase
    && hexKey(unit.position) === cityKey && (!include || include(unit)));
}

export function hasCityGarrison(units: Record<string, Unit>, city: Pick<City, 'owner' | 'position'>): boolean {
  return getCityGarrisonUnit(units, city) !== undefined;
}

// Any unit hostile to the city's owner (barbarian, pirate, or a civ at war) within
// `range` hexes blocks passive HP regeneration — mirrors HEAL_PASSIVE's "idle" gate
// for units, applied to cities instead.
export function hasHostileUnitNearCity(
  units: Record<string, Unit>,
  city: Pick<City, 'owner' | 'position'>,
  isHostile: (unitOwner: string) => boolean,
  range: number,
  distanceFn: (a: HexCoord, b: HexCoord) => number,
): boolean {
  return Object.values(units).some(unit =>
    unit.owner !== city.owner
    && isHostile(unit.owner)
    && distanceFn(unit.position, city.position) <= range);
}

const CITY_HP_REGEN_PER_TURN = 5;
const CITY_HP_MAX = 100;
const CITY_HP_REGEN_HOSTILE_RANGE = 1;

/**
 * #974: ceiling on HP a single city can lose to unit-initiated bombardment in one turn.
 * Friendly stacking is uncapped in this codebase, so without this a stack of cheap units
 * would floor any city in one turn. 99 HP / 20 means a siege takes at least 5 turns
 * regardless of era or stack size, which also normalises siege duration that a flat
 * 100 max HP would otherwise leave wildly era-dependent.
 */
export const CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN = 20;

/** A garrison halves incoming bombardment rather than nullifying it (#974). */
export const CITY_BOMBARDMENT_GARRISON_MITIGATION = 0.5;

/** A garrison halves a deliberate bombardment or air strike (#974, #2340) -- unless the walls are breached for that civ (#939). */
export function getBombardmentGarrisonMitigation(city: Parameters<typeof isCityBreachedBy>[0], attackerOwner: string): number {
  return isCityBreachedBy(city, attackerOwner) ? 1 : CITY_BOMBARDMENT_GARRISON_MITIGATION;
}

/** Turns of suppressed repair after the last bombardment hit (#974). */
export const CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS = 1;

/** Player copy for a shot or strike refused because the per-turn cap is used up. */
export const CITY_BOMBARDMENT_CAP_SPENT_MESSAGE = 'This city has taken all the bombardment it can this turn.';

/** HP a city may still lose to bombardment this turn. */
export function getRemainingBombardmentCap(city: City, turn: number): number {
  const spent = city.bombardment?.turn === turn ? city.bombardment.hpLostThisTurn : 0;
  return Math.max(0, CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN - spent);
}

/** The `City.bombardment` value after taking `hpLost` on `turn`. Accumulates within a turn. */
export function recordBombardment(city: City, turn: number, hpLost: number): { turn: number; hpLostThisTurn: number } {
  const spent = city.bombardment?.turn === turn ? city.bombardment.hpLostThisTurn : 0;
  return { turn, hpLostThisTurn: spent + hpLost };
}

/** True while bombardment is still suppressing this city's repair. */
export function isBombardmentSuppressingRegen(city: City, turn: number): boolean {
  const last = city.bombardment?.turn;
  return last !== undefined && turn - last <= CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS;
}

// True when a city below max HP has no hostile unit within regen range — shared by
// applyCityHpRegeneration (turn processing) and the city panel (UI status label) so
// the two never drift apart on what counts as "under siege" vs "recovering".
export function isCityHpRegenerating(state: GameState, city: City): boolean {
  const hp = city.hp ?? CITY_HP_MAX;
  if (hp >= CITY_HP_MAX || hp <= 0) return false;
  // #974: a city under active bombardment does not repair. Without this a unit shelling
  // from range 2 -- outside CITY_HP_REGEN_HOSTILE_RANGE -- would chip less per turn than
  // the city healed, so a ranged siege could never make progress.
  if (isBombardmentSuppressingRegen(city, state.turn)) return false;

  const ownerDiplomacy = state.civilizations[city.owner]?.diplomacy
    ?? state.minorCivs[city.owner]?.diplomacy;
  const distanceFn = (a: HexCoord, b: HexCoord) => mapDistance(state.map, a, b);
  return !hasHostileUnitNearCity(
    state.units,
    city,
    unitOwner => isAlwaysHostilePair(unitOwner, city.owner) || (ownerDiplomacy ? isAtWar(ownerDiplomacy, unitOwner) : false),
    CITY_HP_REGEN_HOSTILE_RANGE,
    distanceFn,
  );
}

// +5 HP/turn (same rate as unit HEAL_PASSIVE) for any city below max HP, as long as
// no hostile unit is within 1 hex. A city at 0 HP does not regenerate on its own —
// it only reaches 0 via the 'sacked' outcome, which already floors it at 1.
/**
 * #939: removes every Siegemaster breach whose last turn has been played. Runs once per round beside the HP
 * regeneration below; returns the same state when nothing expired. Presence of `city.breach` therefore means active.
 */
export function expireCityBreaches(state: GameState): GameState {
  let next: WorkingState['cities'] | null = null;
  for (const city of Object.values(state.cities)) {
    if (!city.breach || !isCityBreachExpired(city.breach, state.turn)) continue;
    if (!next) next = { ...state.cities };
    const { breach: _expired, ...rest } = city;
    next[city.id] = rest;
  }
  return next ? { ...state, cities: next } : state;
}

export function applyCityHpRegeneration(state: GameState): GameState {
  let nextCities: WorkingState['cities'] | null = null;

  for (const city of Object.values(state.cities)) {
    const hp = city.hp ?? CITY_HP_MAX;
    if (hp >= CITY_HP_MAX || hp <= 0) continue;
    if (!isCityHpRegenerating(state, city)) continue;

    if (!nextCities) nextCities = { ...state.cities };
    nextCities[city.id] = { ...city, hp: Math.min(CITY_HP_MAX, hp + CITY_HP_REGEN_PER_TURN) };
  }

  return nextCities ? { ...state, cities: nextCities } : state;
}
