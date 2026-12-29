/**
 * #2307: what things are worth to an AI civilization, in one currency: the Production-Turn Equivalent (PTE), one turn
 * of an ordinary city's production in the civ's own era. A line unit costs a city about six turns, so it is worth
 * about 6 in every era; a city is worth the turns it will go on producing.
 *
 * Every score in the tactical ranker is a sum of these values. To weigh a new action, say what it gains and what it
 * risks in PTE; never pick a number because it sorts above another action's.
 *
 * Reads the civ's own era, the unit catalogs and facts the caller has already observed. It scans no state.
 */
import type { City } from '@/domain/cities';
import type { Unit } from '@/domain/units';
import type { UnitType } from '@/core/types/unit-type';
import type { OpponentChallenge } from '@/core/types/ai';
import { TRAINABLE_UNITS } from '@/domain/production';
import { TECH_TREE } from '@/domain/research';
import { UNIT_DEFINITIONS } from '@/domain/roster';

/** Turns an ordinary city works on a line unit of its era. Fixes the length of the unit. */
const LINE_UNIT_TURNS = 6;

/** Fixed values in PTE. Relative sizes are the design; change one only with the Micro-Arena beside it. */
export const PTE = {
  /** A city before its people: the turns of output, land and score that come with it. */
  city: 12,
  cityPerCitizen: 1.5,
  /** Citizens past this add no more to a captured city's worth. */
  cityCitizenCap: 12,
  /** A founded city starts small and pays back later, so it is worth a little less than one taken. */
  foundCity: 10,
  /** The step toward a founding site: the city, a turn away. */
  settlerStep: 9.5,
  outpost: 8,
  /** A barbarian camp: its bounty, and the raids it stops sending. */
  camp: 6,
  /** What one worked improvement returns over the turns it is planned for. */
  improvement: 3,
  /** A road or a fort does its good for the whole empire. */
  network: 3.3,
  /** Fighting now, rather than letting the enemy choose the moment. Paid only by an attacker that lives. */
  initiative: 3,
  /** Hitting an enemy that cannot answer. */
  unanswered: 0.5,
  /** Hitting the enemy a plan names; half as much for one standing beside the plan's target. */
  planTarget: 1,
  /** An attack that guards one of the civ's own cities. */
  cityDefence: 3,
  /** Bringing a plan a turn nearer, whatever the distance covered. */
  advance: 2,
  /** Each turn a unit runs ahead of the force it should arrive with: it would fight alone. */
  aheadOfForce: 4,
  /** A movement point of the way left, to tell apart tiles as many turns away. */
  approachPoint: 0.05,
  /** Ending a march near another unit of the force. Counted for two of them. */
  company: 0.1,
  /** Moving at all, so a unit rests where no other tile is better. */
  stir: 0.01,
  /** Each tile of the route covered. */
  tile: 0.5,
  /** Each turn the nearest support falls behind. */
  brokenCohesion: 0.25,
  /** A strike spent by the only unit able to occupy the target. */
  occupierSpent: 0.75,
  /** 100% of flanking bonus at the tile a move ends on. */
  flanking: 1.6,
  concealed: 0.5,
  blockadeStation: 2,
  /** Duties worth breaking off a full march for: each beats what a day's sailing earns a plan. */
  blockadeRelief: 4,
  /** Closing on an archer that shoots at the unit. */
  pursuit: 4.5,
  /** Boarding, for a unit that cannot walk to its target. */
  board: 4.5,
  /** Going ashore where the target can be walked to. */
  land: 5,
  /** A wing in the air over what enemy bombers can reach. More than any strike it gives up. */
  airCover: 14,
  /** A wing moving to where it can give that cover. Below giving it, so a wing that has arrived stays. */
  airCoverRebase: 13,
  intercept: 2.7,
  /** A rested wing's guard in a war, with no enemy in view: better than nothing, and than nothing else. */
  warGuard: 0.4,
  recoverWing: 2.8,
  recon: 2.5,
  defensiveRebase: 1.9,
  airStrike: 3.5,
  patrol: 2,
  submarineContact: 1.3,
  /** Dropping troops: a way to move, worth what a march is. */
  drop: 2.2,
  /** Drops within this many tiles of the target are worth more, a little per tile. */
  dropNearTiles: 8,
  dropPerTile: 0.08,
  flakPerPoint: 0.07,
  /** The only helicopter at a base that enemy armour can reach. */
  helicopterSpent: 2.5,
  airDefenceEscort: 4.2,
  submarineEscort: 4,
  escortScreen: 0.4,
  /** Shelling a city in range is the plan advancing, so it is worth at least a step toward it. */
  bombard: 3,
  bombardPerHp: 0.035,
} as const;

/** Share of a unit's worth lost with all of its health: health grows back, a dead unit does not. */
const HEALTH_SHARE = 0.5;

interface Era { line: number; strength: number }

let eraTable: ReadonlyMap<number, Era> | undefined;

const median = (values: number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/** The middle cost and strength of the land combat units each era unlocks, so no table has to follow the catalog. */
function lineUnits(): ReadonlyMap<number, Era> {
  if (eraTable) return eraTable;
  const eraOfTech = new Map<string, number>(TECH_TREE.map(tech => [tech.id, tech.era]));
  const byEra = new Map<number, { cost: number[]; strength: number[] }>();
  for (const { type, cost, techRequired } of TRAINABLE_UNITS) {
    const { strength, domain } = UNIT_DEFINITIONS[type];
    if ((domain ?? 'land') !== 'land' || strength < 10) continue;
    const era = (techRequired ? eraOfTech.get(techRequired) : undefined) ?? 1;
    const row = byEra.get(era) ?? { cost: [], strength: [] };
    row.cost.push(cost);
    row.strength.push(strength);
    byEra.set(era, row);
  }
  eraTable = new Map([...byEra].map(([era, row]) => [era, { line: median(row.cost), strength: median(row.strength) }]));
  return eraTable;
}

function lineUnitOf(era: number): Era {
  const table = lineUnits();
  for (let at = Math.max(1, Math.floor(era)); at >= 1; at -= 1) {
    const row = table.get(at);
    if (row) return row;
  }
  return { line: 30, strength: 15 };
}

/**
 * A healthy unit's worth in `era`: half what replacing it costs, half what it does in a fight. A unit with no strength
 * is worth its cost. A unit that cannot be trained (a pirate, a beast) is worth its strength.
 */
export function unitTypeWorth(type: UnitType, era: number): number {
  const reference = lineUnitOf(era);
  const { productionCost, strength } = UNIT_DEFINITIONS[type];
  const cost = LINE_UNIT_TURNS * productionCost / reference.line;
  const power = LINE_UNIT_TURNS * strength / reference.strength;
  if (strength <= 0) return Math.max(1, cost);
  return productionCost > 0 ? (cost + power) / 2 : power;
}

/** What a unit is worth as it stands: a badly hurt one has half its worth left. */
export function unitWorth(unit: Pick<Unit, 'type' | 'health'>, era: number): number {
  return unitTypeWorth(unit.type, era) * (1 - HEALTH_SHARE * (1 - Math.min(100, Math.max(0, unit.health)) / 100));
}

export function cityWorth(city: Pick<City, 'population'>): number {
  return PTE.city + PTE.cityPerCitizen * Math.min(PTE.cityCitizenCap, Math.max(1, city.population));
}

/**
 * How each challenge weighs the same facts. Explorer sees less in a fight and leaves more of them alone, so it harms a
 * player less; no level is blind to danger, and none has a value that could keep a unit from moving at all.
 */
export interface ValueModulation {
  /** Multiplies what a fight gains. */
  aggression: number;
  /** Multiplies what a fight or an exposed tile may cost. */
  caution: number;
}

export const VALUE_MODULATION: Readonly<Record<OpponentChallenge, ValueModulation>> = {
  explorer: { aggression: 0.6, caution: 1.4 },
  standard: { aggression: 1, caution: 1 },
  veteran: { aggression: 1.1, caution: 1 },
};

/** What the value of an exchange depends on: a whole forecast, or one blow of a chain. */
export interface ExchangeOdds {
  defenderDamage: { expected: number };
  attackerDamage: { expected: number };
  defenderKillChance: number;
  attackerDeathChance: number;
}

/** The expected gain and loss of one exchange, in PTE: what it takes from the enemy less what it takes from the unit. */
export function exchangeValue(
  attacker: Pick<Unit, 'type' | 'health'>,
  defender: Pick<Unit, 'type' | 'health'>,
  forecast: ExchangeOdds,
  era: number,
  modulation: ValueModulation,
): number {
  const share = (damage: number, health: number) => Math.min(1, damage / Math.max(1, health));
  const outcome = (worth: number, death: number, damage: number, health: number) =>
    worth * (death + (1 - death) * HEALTH_SHARE * share(damage, health));
  const { defenderKillChance: kill, attackerDeathChance: death } = forecast;
  const staked = unitWorth(attacker, era);
  // A kill earns the whole initiative. Short of one it is at most half of what is staked, or an obsolete unit would be
  // paid more for striking than it can lose, and throw its health away for a scratch.
  const initiative = PTE.initiative * kill + Math.min(PTE.initiative, staked / 2) * (1 - kill);
  return initiative * (1 - death)
    + modulation.aggression * outcome(unitWorth(defender, era), kill, forecast.defenderDamage.expected, defender.health)
    - modulation.caution * outcome(staked, death, forecast.attackerDamage.expected, attacker.health);
}

/** Own combat units this near share the enemy's attention: it cannot kill everyone at once. */
export const SUPPORT_RADIUS = 2;

/** Health lost standing in the open counts half of health lost in a fight: the enemy may well not strike. */
const EXPOSED_SHARE = HEALTH_SHARE / 2;

/** What standing where the enemy can strike next turn is expected to cost, in PTE. */
export function exposureCost(
  unit: Pick<Unit, 'type' | 'health'>,
  danger: { damage: number; killRisk: number; supporters: number },
  era: number,
  modulation: ValueModulation,
): number {
  const hurt = EXPOSED_SHARE * Math.min(1, danger.damage / Math.max(1, unit.health));
  const lost = danger.killRisk + (1 - danger.killRisk) * hurt;
  return modulation.caution * unitWorth(unit, era) * lost / (1 + danger.supporters * 0.5);
}
