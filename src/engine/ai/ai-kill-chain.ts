/**
 * #2308: the best joint attack on one tile. Weighed one blow at a time, six soldiers stood beside a city for four turns,
 * because none of them gained by striking first. A chain is worth all it brings: the units it kills, the city it opens,
 * and what its units risk once the enemy is dead or hurt, less what they would risk by staying out of it.
 *
 * The search keeps the few best chains of each length (a beam), so its cost has a bound whatever the size of the war.
 */
import type { BarbarianCamp, City, HexCoord, Unit } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { getAirStrikeDenial, predictAirStrikeCityDamage } from '@/systems/air-operations-system';
import { canAttackUnitDomain, getUnitAttackProfile } from '@/systems/attack-targeting';
import { canUnitBombardCity, previewUnitCityBombardment } from '@/systems/city-bombardment-system';
import { canStepIntoCity, canUnitOccupyCity } from '@/systems/city-capture-system';
import {
  calculateCityAssaultStrengths, canCounterFireDestroy, getCityOwnerBonus, getFailedAssaultHpLossRange, recordBombardment,
} from '@/systems/city-siege-system';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import { requireIndex } from '@/kernel/record-entry';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import type { BattleContext, Delay } from './ai-assault';
import type { Post } from './ai-city-watch';
import { afterBlow, deathChance, knownHealth, survivingHealth, type HealthOdds, type KillMatrix } from './ai-kill-matrix';
import type { AITacticalAction } from './ai-tactics-prediction';
import { actingOrder, exposureAt, threatsOf, valuationOf } from './ai-tactics-ranking';
import { cityWorth, exchangeValue, PTE, unitWorth } from './ai-value-model';
import type { AITerms } from './ai-decision-why';

/** Chains kept at each length. The gentlest opponent follows one, so it misses what only a combination brings. */
export const BEAM_WIDTH: Readonly<Record<OpponentChallenge, number>> = { explorer: 1, standard: 4, veteran: 4 };
/** Blows in one chain, and units weighed for it. */
const MAX_BLOWS = 8;
const MAX_STRIKERS = 8;
/** Tiles weighed for each unit, and those the search may use. */
const TILES_WEIGHED = 4;
const TILES_KEPT = 2;
/** A blow or an assault that will not be needed more often than this is left out. */
const UNLIKELY = 0.05;
/** Units this near a city can follow a bombardment up. */
const FOLLOW_UP_RADIUS = 3;
/** A chain that spends a unit too hurt to fight must be at least this likely to leave no enemy on the tile. */
const LAST_EFFORT = 0.5;

export interface ChainTarget {
  readonly position: HexCoord;
  /** The enemies on the tile, as this civilization sees them. */
  readonly foes: readonly Unit[];
  /** The enemy city there, if it is in view. */
  readonly city?: City;
  /** Somebody it cannot fight stands in that city, so nobody can walk in. */
  readonly barred?: boolean;
  readonly camp?: BarbarianCamp;
  /** What an empty tile is worth beyond what stood on it, in PTE: the way it opens for the rest of the army. */
  readonly opens: number;
}

export interface ChainContext extends BattleContext {
  readonly matrix: KillMatrix;
  readonly width: number;
  readonly delay: Delay;
  /** Units with less health than this fall back, unless their blow helps to finish the enemy. */
  readonly retreatHealth: number;
  /** What `unit` would risk and delay if it stayed out of the fight, in PTE. */
  readonly quiet: (unit: Unit) => number;
  /** Tiles `unit` can reach and still act from, its own included. */
  readonly stances: (unit: Unit) => readonly HexCoord[];
  /** The movement `unit` has left once it stands on `hex`, one of its stances. */
  readonly movementLeftAt: (unit: Unit, hex: HexCoord) => number;
  /** The city `unit` should be standing in when the turn ends, if it guards one. */
  readonly postOf: (unit: Unit) => Post | undefined;
}

export interface ChainStep {
  readonly action: AITacticalAction;
  readonly unitId: string;
  /** Where the unit acts from. */
  readonly from: HexCoord;
}

export interface KillChain {
  readonly target: HexCoord;
  readonly steps: readonly ChainStep[];
  /** What the chain brings over leaving these units out of it, in PTE, and what that is made of. */
  readonly worth: number;
  readonly terms: AITerms;
}

interface Striker { readonly unit: Unit; readonly tiles: readonly HexCoord[] }

/** A unit after its blow. */
interface Stand {
  readonly unit: Unit;
  /** Where it struck from. */
  readonly tile: HexCoord;
  readonly death: number;
  /** The chance that it now stands in the city. */
  readonly entered: number;
}

interface Node {
  readonly steps: readonly ChainStep[];
  /** `actingOrder` of the last step: guns and wings open, then the line closes, then somebody walks in. */
  readonly order: number;
  readonly foes: readonly HealthOdds[];
  readonly city: City | undefined;
  /** The chance that the city is taken. */
  readonly taken: number;
  readonly gain: number;
  /** What the damage to a city that still stands is worth to whoever attacks it next. */
  readonly shelled: number;
  readonly risk: number;
  readonly stands: readonly Stand[];
  readonly worth: number;
  /** Worth, with credit for a fight that is going well but is not won yet. */
  readonly promise: number;
}

/**
 * Health to the nearest five points, so that chains which leave a unit much the same share one forecast. Who answers for
 * a tile is decided on exact health, as the rules do it: they refuse a blow at anybody else.
 */
const roughly = (health: number): number => Math.max(1, 5 * Math.round(health / 5));
const cleared = (foes: readonly HealthOdds[]): number => foes.reduce((chance, health) => chance * deathChance(health), 1);
/** Aircraft strike from their base, and nothing on the ground answers them there. */
const flies = (unit: Unit): boolean => unit.airBase !== undefined;

/** The units that can strike the target this turn, each with its best tiles to do it from. */
function strikersOf(context: ChainContext, units: readonly Unit[], target: ChainTarget): Striker[] {
  const { map } = context.state;
  return units.flatMap(unit => {
    if (flies(unit)) return getAirStrikeDenial(context.state, unit.id, target.position) === null ? [{ unit, tiles: [unit.position] }] : [];
    const { range, targets } = getUnitAttackProfile(unit.type);
    const useful = target.foes.some(foe => canAttackUnitDomain(unit, foe))
      || (target.foes.length === 0 && (target.city ? targets.includes('city') : target.camp !== undefined));
    if (!useful) return [];
    const inRange = context.stances(unit).filter(tile => {
      const distance = mapDistance(map, tile, target.position);
      return distance >= 1 && distance <= range;
    });
    const tiles = inRange
      .map(tile => {
        const answered = target.foes.some(foe => getUnitAttackProfile(foe.type).range >= mapDistance(map, tile, target.position));
        return { tile, cost: context.delay(unit, tile) + (answered ? PTE.unanswered : 0) };
      })
      .sort((left, right) => left.cost - right.cost || hexKey(left.tile).localeCompare(hexKey(right.tile)))
      .slice(0, TILES_WEIGHED)
      .map(({ tile, cost }) => ({ tile, cost: cost + exposureAt(context, unit, tile) }))
      .sort((left, right) => left.cost - right.cost || hexKey(left.tile).localeCompare(hexKey(right.tile)))
      .slice(0, TILES_KEPT)
      .map(({ tile }) => tile);
    // #2570: a guard may always strike from its city, or the search would only know fights that leave the city open.
    const post = context.postOf(unit);
    const home = post && inRange.find(tile => hexKey(tile) === hexKey(post.city.position));
    if (home && !tiles.includes(home)) tiles.push(home);
    return tiles.length > 0 ? [{ unit, tiles }] : [];
  })
    .sort((left, right) => punch(right.unit) - punch(left.unit) || left.unit.id.localeCompare(right.unit.id))
    .slice(0, MAX_STRIKERS);
}

const punch = (unit: Unit): number => UNIT_DEFINITIONS[unit.type].strength * unit.health
  * (getUnitAttackProfile(unit.type).range > 1 ? 2 : 1);

/** The chain worth most against `target`, or `null` when leaving it alone is better. */
export function bestChain(context: ChainContext, units: readonly Unit[], target: ChainTarget): KillChain | null {
  const strikers = strikersOf(context, units, target);
  if (strikers.length === 0) return null;
  const search = createSearch(context, target, strikers);
  let best = search.start;
  let beam: Node[] = [search.start];
  for (let length = 0; length < MAX_BLOWS && beam.length > 0; length += 1) {
    // Two orders of the same blows are one chain: only the better one goes on.
    const grown = new Map<string, Node>();
    for (const node of beam) {
      for (const child of search.children(node)) {
        const key = child.steps.map(step => `${step.unitId}@${hexKey(step.from)}:${step.action.kind}`).sort().join(' ');
        const known = grown.get(key);
        if (!known || child.promise > known.promise) grown.set(key, child);
      }
    }
    beam = [...grown].sort(([leftKey, left], [rightKey, right]) => right.promise - left.promise || leftKey.localeCompare(rightKey))
      .slice(0, context.width)
      .map(([, node]) => node);
    for (const node of beam) if (node.worth > best.worth) best = node;
  }
  if (best.steps.length === 0) return null;
  return {
    target: target.position, steps: best.steps, worth: best.worth,
    terms: { 'what the attack kills and takes': best.gain, 'the city worn down': best.shelled, 'danger and delay': -best.risk },
  };
}

interface Search { readonly start: Node; children(node: Node): Node[] }

function createSearch(context: ChainContext, target: ChainTarget, strikers: readonly Striker[]): Search {
  const { state, actorId, matrix } = context;
  const { map } = state;
  const { era, modulation } = valuationOf(context);
  const owner = target.city ? state.civilizations[target.city.owner] : undefined;
  const besideTarget = new Set(mapNeighbors(map, target.position).map(hexKey));
  const beside = Object.values(state.units).filter(unit => unit.owner === actorId && !unit.transportId && !unit.airBase
    && Number.isFinite(unit.health) && unit.health > 0
    && UNIT_DEFINITIONS[unit.type].strength > 0 && besideTarget.has(hexKey(unit.position)));
  const followers = Object.values(state.units).filter(unit => unit.owner === actorId && !unit.transportId && !unit.airBase
    && Number.isFinite(unit.health) && unit.health > 0
    && canUnitOccupyCity(unit) && mapDistance(map, unit.position, target.position) <= FOLLOW_UP_RADIUS);

  /** Tiles beside the target that this side holds once the chain so far has moved, other than by `unit`. */
  const flanksFor = (node: Node, unit: Unit): number => {
    const moved = new Set(node.stands.map(stand => stand.unit.id));
    return new Set([
      ...beside.filter(other => other.id !== unit.id && !moved.has(other.id)).map(other => hexKey(other.position)),
      ...node.stands.filter(stand => !flies(stand.unit)).map(stand => hexKey(stand.tile)).filter(key => besideTarget.has(key)),
    ]).size;
  };

  /** The odds and the worth of `unit` walking into the open city. */
  const assaultBy = (unit: Unit, city: City): { odds: number; gain: number } => {
    if (!owner) return { odds: 0, gain: 0 };
    const strengths = calculateCityAssaultStrengths(unit, city, owner.techState.completed, map, { defenderBonus: getCityOwnerBonus(state, city) });
    if (canCounterFireDestroy(city, owner, unit, strengths.attackerStrength)) return { odds: 0, gain: 0 };
    const odds = strengths.winProbability;
    const loss = getFailedAssaultHpLossRange(city, owner, unit, strengths.attackerStrength);
    const hurt = loss ? (1 - odds) * (loss.min + loss.max) / 200 : 0;
    return { odds, gain: odds * cityWorth(city) - modulation.caution * unitWorth(unit, era) * hurt };
  };

  const aftermaths = new Map<string, ChainContext>();
  const risks = new Map<string, number>();
  /** The board once the fight has left the enemies on the tile with `healths`, 0 for a dead one. */
  const aftermathOf = (healths: readonly number[]): ChainContext => {
    const left = healths.join(',');
    let after = aftermaths.get(left);
    if (!after) {
      after = { ...context, threats: context.threats.after(new Map(target.foes.map(({ id }, index) => [id, healths[index] ?? 0]))) };
      aftermaths.set(left, after);
    }
    return after;
  };
  /** What `unit` risks on `hex` then. */
  const riskAt = (unit: Unit, hex: HexCoord, healths: readonly number[]): number => {
    const key = `${unit.id}|${unit.health}|${hexKey(hex)}|${healths.join(',')}`;
    let risk = risks.get(key);
    if (risk === undefined) risks.set(key, risk = exposureAt(aftermathOf(healths), unit, hex));
    return risk;
  };
  /** The chance that `unit` falls on `hex` in the enemy's next turn then. */
  const fallsAt = (unit: Unit, hex: HexCoord, healths: readonly number[]): number =>
    threatsOf(aftermathOf(healths)).danger(hex, unit).killRisk;

  const futureOdds = new Map<number, number>();
  /** The best odds of somebody near taking the city next, at the health it has left. */
  const followUp = (city: City): number => {
    const hp = city.hp ?? 100;
    let odds = futureOdds.get(hp);
    if (odds === undefined) futureOdds.set(hp, odds = Math.max(0, ...followers.map(unit => assaultBy(unit, city).odds)));
    return odds;
  };

  /**
   * What it costs that a guard is not in its city when the turn ends, because it struck from elsewhere or fell: nothing
   * if the fight, won with chance `open`, kills everybody who could walk in. One that is there in case somebody comes has
   * nobody to kill. A guard that strikes from the city still holds it, but not for long with the health that is left.
   */
  const leftOpen = ({ unit, tile, death }: Stand, open: number, hurt: readonly number[]): number => {
    const post = context.postOf(unit);
    if (!post) return 0;
    const inside = hexKey(tile) === hexKey(post.city.position);
    const absent = inside ? death : 1;
    if (inside && post.raiders.size > 0) {
      const falls = open * fallsAt(unit, tile, dead) + (1 - open) * fallsAt(unit, tile, hurt);
      return Math.max(0, post.worth - post.atStake * (1 - death) * (1 - falls));
    }
    if (post.raiders.size === 0) return post.worth * absent;
    const raidersHere = target.foes.filter(foe => post.raiders.has(foe.id)).length;
    return post.worth * absent * (raidersHere === post.raiders.size ? 1 - open : 1);
  };

  const dead = target.foes.map(() => 0);
  const rated = (node: Omit<Node, 'worth' | 'promise' | 'shelled' | 'risk'>): Node => {
    const open = cleared(node.foes);
    const hurt = node.foes.map(health => 10 * Math.ceil(survivingHealth(health) / 10));
    const risk = node.stands.reduce((sum, stand) => {
      const { unit, tile, death, entered } = stand;
      if (flies(unit)) return sum;
      const at = (hex: HexCoord) => open * riskAt(unit, hex, dead) + (1 - open) * riskAt(unit, hex, hurt);
      return sum + (1 - death) * ((1 - entered) * at(tile) + (entered > 0 ? entered * at(target.position) : 0))
        + context.delay(unit, tile) + leftOpen(stand, open, hurt) - context.quiet(requireIndex(state.units, unit.id));
    }, 0);
    const shelled = node.city && target.city ? (1 - node.taken) * (followUp(node.city) - followUp(target.city)) * cityWorth(node.city) : 0;
    const spent = open < LAST_EFFORT && node.stands.some(({ unit }) => requireIndex(state.units, unit.id).health < context.retreatHealth);
    const worth = spent ? -Infinity : node.gain + shelled - risk;
    const before = target.foes.reduce((sum, foe) => sum + foe.health, 0);
    const after = node.foes.reduce((sum, health) => sum + (1 - deathChance(health)) * survivingHealth(health), 0);
    const prize = (target.city && owner ? cityWorth(target.city) / 2 : 0) + target.opens;
    return { ...node, shelled, risk, worth, promise: node.gain + shelled - risk + (before > 0 ? prize * (1 - open) * (1 - after / before) : 0) };
  };

  const strike = (node: Node, unit: Unit, tile: HexCoord): Node | null => {
    // An air strike on a city hits the city.
    if (target.foes.length === 0 || (flies(unit) && target.city)) return null;
    const attacker = { ...unit, position: tile };
    const distance = mapDistance(map, tile, target.position);
    const units = { ...state.units, [unit.id]: attacker };
    for (const stand of node.stands) units[stand.unit.id] = { ...stand.unit, position: stand.tile };
    const flanks = flanksFor(node, unit);
    const foes = [...node.foes];
    const standing = target.foes.map((foe, index) => ({ ...foe, health: survivingHealth(requireIndex(foes, index)) }));
    let gain = 0;
    let taken = 0;
    let death = 0;
    // The strongest answers first, or the first one an aircraft finds; the next one only in case that one is dead by then.
    let faced = 1;
    let waiting = [...standing];
    let first: Unit | undefined;
    while (waiting.length > 0 && faced > UNLIKELY) {
      const answering = flies(unit) ? waiting[0] : selectDefenderForAttack(waiting, map);
      if (!answering) break;
      waiting = waiting.filter(foe => foe.id !== answering.id);
      const index = standing.findIndex(foe => foe.id === answering.id);
      const defender = { ...answering, health: roughly(answering.health) };
      const health = requireIndex(foes, index);
      const alreadyDead = deathChance(health);
      if (alreadyDead < 1 - UNLIKELY) {
        if (!canAttackUnitDomain(attacker, defender)) break;
        first ??= defender;
        const blow = matrix.blow({ ...state, units }, attacker, defender, flanks);
        const after = afterBlow(health, blow, faced);
        const struck = faced * (1 - alreadyDead);
        const damage = blow.dealt.reduce((sum, [points, chance]) => sum + chance * Math.min(points, defender.health), 0);
        gain += struck * (exchangeValue(attacker, defender, {
          defenderDamage: { expected: damage }, attackerDamage: { expected: blow.taken },
          defenderKillChance: (deathChance(after) - alreadyDead) / struck, attackerDeathChance: blow.death,
        }, era, modulation) + (distance > getUnitAttackProfile(defender.type).range ? PTE.unanswered : 0));
        taken += struck * blow.taken;
        death += struck * blow.death;
        foes[index] = after;
      }
      faced *= alreadyDead;
    }
    if (!first) return null;
    const survivor = { ...attacker, health: roughly(unit.health - taken) };
    const opened = (cleared(foes) - cleared(node.foes)) * (1 - death);
    // Whoever fells the last defender beside the city goes straight in.
    const assault = node.city && distance === 1 && canUnitOccupyCity(unit) ? assaultBy(survivor, node.city) : { odds: 0, gain: 0 };
    gain += opened * ((target.camp ? PTE.camp : 0) + target.opens + assault.gain);
    const action: AITacticalAction = flies(unit) ? { kind: 'air-strike', unitId: unit.id, target: { ...target.position } }
      : { kind: 'attack', unitId: unit.id, targetUnitId: first.id };
    return rated({
      steps: [...node.steps, { action, unitId: unit.id, from: tile }], order: actingOrder(action, unit), foes, city: node.city,
      taken: node.taken + opened * assault.odds, gain: node.gain + gain,
      stands: [...node.stands, { unit: survivor, tile, death, entered: opened * assault.odds }],
    });
  };

  const bombard = (node: Node, unit: Unit, tile: HexCoord): Node | null => {
    const attacker = { ...unit, position: tile };
    const { city } = node;
    if (!city || (!flies(unit) && !canUnitBombardCity(state, attacker, city, { requireVisibility: true }).ok)) return null;
    const { hpLoss, counterFire } = flies(unit) ? { hpLoss: predictAirStrikeCityDamage(state, unit, city).hpLost, counterFire: 0 }
      : previewUnitCityBombardment(state, attacker, city);
    if (hpLoss <= 0) return null;
    const action: AITacticalAction = flies(unit) ? { kind: 'air-strike', unitId: unit.id, target: { ...target.position } }
      : { kind: 'bombard-city', unitId: unit.id, cityId: city.id };
    const survivor = { ...attacker, health: Math.max(1, unit.health - counterFire) };
    return rated({
      ...node, steps: [...node.steps, { action, unitId: unit.id, from: tile }], order: actingOrder(action, unit),
      city: { ...city, hp: Math.max(1, (city.hp ?? 100) - hpLoss), bombardment: recordBombardment(city, state.turn, hpLoss) },
      gain: node.gain + PTE.bombard + hpLoss * PTE.bombardPerHp
        - modulation.caution * (unitWorth(unit, era) - unitWorth(survivor, era)),
      stands: [...node.stands, { unit: survivor, tile, death: 0, entered: 0 }],
    });
  };

  const walkIn = (node: Node, unit: Unit, tile: HexCoord): Node | null => {
    if (flies(unit) || mapDistance(map, tile, target.position) !== 1) return null;
    const attacker = { ...unit, position: tile };
    if (target.camp && target.foes.length === 0 && node.steps.length === 0) {
      const action: AITacticalAction = { kind: 'assault-camp', unitId: unit.id, campId: target.camp.id };
      return rated({ ...node, steps: [{ action, unitId: unit.id, from: tile }], order: actingOrder(action, unit),
        gain: node.gain + PTE.camp + target.opens, stands: [{ unit: attacker, tile, death: 0, entered: 0 }] });
    }
    const open = cleared(node.foes) - node.taken;
    if (!node.city || target.barred || open < UNLIKELY || !canUnitOccupyCity(unit)
      || !canStepIntoCity(state, attacker, node.city, context.movementLeftAt(unit, tile))) return null;
    const assault = assaultBy(attacker, node.city);
    if (assault.odds <= 0) return null;
    const action: AITacticalAction = { kind: 'capture-city', unitId: unit.id, cityId: node.city.id };
    return rated({
      ...node, steps: [...node.steps, { action, unitId: unit.id, from: tile }], order: actingOrder(action, unit),
      taken: node.taken + open * assault.odds, gain: node.gain + open * assault.gain,
      stands: [...node.stands, { unit: attacker, tile, death: 0, entered: open * assault.odds }],
    });
  };

  return {
    start: { steps: [], order: 0, foes: target.foes.map(foe => knownHealth(foe.health)), city: target.city, taken: 0, gain: 0, shelled: 0, risk: 0, stands: [], worth: 0, promise: 0 },
    children(node) {
      const used = new Set(node.stands.map(stand => stand.unit.id));
      return strikers.filter(striker => !used.has(striker.unit.id)).flatMap(({ unit, tiles }) => tiles.flatMap(tile =>
        [strike, bombard, walkIn].flatMap(blow => {
          const child = blow(node, unit, tile);
          return child && child.order >= node.order ? [child] : [];
        })));
    },
  };
}
