/**
 * #2308: what each blow would do to each enemy, as odds and not as an average. Laying one blow over another gives the
 * chance that three hits together kill, which is what a joint attack is weighed on. One matrix serves a civ's whole
 * turn: a pair is forecast once for each place, health and flank it meets.
 */
import type { GameState, Unit } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { sampleCombat } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';

/** The chance of each number of health points left. Entry 0 is the chance that the unit is dead. */
export type HealthOdds = readonly number[];

export interface Blow {
  /** Each loss of health the target may take, and its chance. */
  readonly dealt: ReadonlyArray<readonly [damage: number, chance: number]>;
  /** Health the attacker is expected to lose to the answer. */
  readonly taken: number;
  /** The chance that the answer kills it. */
  readonly death: number;
}

export interface KillMatrix {
  /**
   * `attacker` striking `defender` from where it stands in `state`. `flanks` is how many tiles beside the defender the
   * attacker's side holds there, which is all of `state` that changes between the blows of one chain.
   */
  blow(state: GameState, attacker: Unit, defender: Unit, flanks: number): Blow;
}

export function createKillMatrix(actorId: string): KillMatrix {
  const blows = new Map<string, Blow>();
  return {
    blow(state, attacker, defender, flanks) {
      const key = [attacker.id, attacker.health, hexKey(attacker.position), defender.id, defender.health, hexKey(defender.position), flanks].join('|');
      let blow = blows.get(key);
      if (!blow) blows.set(key, blow = forecastBlow(state, actorId, attacker, defender));
      return blow;
    },
  };
}

function forecastBlow(state: GameState, actorId: string, attacker: Unit, defender: Unit): Blow {
  const outcomes = sampleCombat(attacker, defender, state.map, buildObservedCombatContext(state, actorId, attacker, defender),
    estimateCombatEraForViewer(state, actorId, defender.owner), state);
  const chance = 1 / outcomes.length;
  const dealt = new Map<number, number>();
  let taken = 0;
  let death = 0;
  for (const { attackerDamage, defenderDamage } of outcomes) {
    dealt.set(defenderDamage, (dealt.get(defenderDamage) ?? 0) + chance);
    taken += chance * Math.min(attacker.health, attackerDamage);
    if (attackerDamage >= attacker.health) death += chance;
  }
  return { dealt: [...dealt], taken, death };
}

/** A unit whose health is known. */
export function knownHealth(health: number): HealthOdds {
  const known = Math.max(1, Math.round(health));
  return Array.from({ length: known + 1 }, (_, points) => Number(points === known));
}

/** The odds once `blow` has landed, or not, with chance `lands`. The dead stay dead. */
export function afterBlow(health: HealthOdds, blow: Blow, lands: number): HealthOdds {
  const left = health.map(chance => chance * (1 - lands));
  health.forEach((chance, points) => {
    if (chance <= 0) return;
    for (const [damage, share] of blow.dealt) {
      const at = Math.max(0, points - damage);
      left[at] = (left[at] ?? 0) + chance * lands * share;
    }
  });
  return left;
}

export const deathChance = (health: HealthOdds): number => health[0] ?? 0;

/** The health the unit is expected to have if it lives. */
export function survivingHealth(health: HealthOdds): number {
  const alive = 1 - deathChance(health);
  return alive <= 0 ? 0 : health.reduce((sum, chance, points) => sum + chance * points, 0) / alive;
}
