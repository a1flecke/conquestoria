/**
 * #2308: how a fight between two forces goes when both stay in it. Every unit strikes once a turn and the blows are
 * spread evenly, so the answer is how long each side lasts. A force that outlasts what it faces should close; one that
 * does not should wait for the rest of it. Only what the civilization knows of the enemy goes in.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { forecastCombat, type CombatForecast } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';

export interface BattleOdds {
  /** Turns until the enemy is dead: 0 with no enemy to kill. */
  readonly killTurns: number;
  /** Turns until the force is. */
  readonly deathTurns: number;
}

/** Foes weighed one by one. A larger garrison counts as more of the same. */
const MAX_WEIGHED_FOES = 8;

const total = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);
const mean = (values: readonly number[]): number => (values.length === 0 ? 0 : total(values) / values.length);

/** Somewhere `unit` could strike `target` from. */
function strikingPlace(state: GameState, unit: Unit, target: HexCoord): HexCoord {
  const range = Math.min(getUnitAttackProfile(unit.type).range, 2);
  return mapHexesInRange(state.map, target, range)
    .find(hex => mapDistance(state.map, hex, target) === range && state.map.tiles[hexKey(hex)]) ?? unit.position;
}

function exchange(state: GameState, actorId: string, attacker: Unit, defender: Unit): CombatForecast {
  const standing = { ...attacker, position: strikingPlace(state, attacker, defender.position) };
  const enemy = attacker.owner === actorId ? defender : attacker;
  return forecastCombat(standing, defender, state.map, buildObservedCombatContext(state, actorId, standing, defender),
    estimateCombatEraForViewer(state, actorId, enemy.owner), state);
}

/**
 * The odds of the first one, two, three … of `force` against all of `foes`: entry `n - 1` is for the first `n`. Joining
 * one more unit costs no second forecast of the units already weighed.
 */
export function battleOdds(state: GameState, actorId: string, force: readonly Unit[], foes: readonly Unit[]): BattleOdds[] {
  if (foes.length === 0) return force.map(() => ({ killTurns: 0, deathTurns: Infinity }));
  const weighed = foes.slice(0, MAX_WEIGHED_FOES);
  const scale = foes.length / weighed.length;
  const foeHealth = total(foes.map(foe => foe.health));
  let ownHealth = 0;
  let dealt = 0;
  let returned = 0;
  // What each foe deals to each unit it could pick, unit by unit.
  const struck = weighed.map((): number[] => []);
  return force.map(unit => {
    const attacks = weighed.map(foe => exchange(state, actorId, unit, foe));
    ownHealth += unit.health;
    dealt += mean(attacks.map(attack => attack.defenderDamage.expected));
    returned += mean(attacks.map(attack => attack.attackerDamage.expected));
    weighed.forEach((foe, index) => struck[index]?.push(exchange(state, actorId, foe, unit).defenderDamage.expected));
    const taken = returned + scale * total(struck.map(mean));
    return { killTurns: foeHealth / Math.max(1, dealt), deathTurns: ownHealth / Math.max(1, taken) };
  });
}
