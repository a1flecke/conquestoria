import type { UnitType } from '@/core/types/unit-type';
import type { UnitClass } from './unit-classes.catalog';

export interface ClassCounter {
  attackerTypes?: UnitType[];
  attackerClass?: UnitClass;
  defenderClass?: UnitClass;
  excludedDefenderClass?: UnitClass;
  multiplier: number;
  label: string;
  /** The counter unit's multiplier while it is the one being attacked; absent means attack-only (#2337). */
  defendingMultiplier?: number;
  // Grenadier's "anti-fortification" bonus only counts a defender standing on a city tile.
  requiresDefenderInFriendlyCity?: boolean;
  // Commerce raiders only counter naval civilians (transports), not land civilians.
  requiresDefenderDomain?: 'land' | 'naval' | 'air';
  // Destroyer's sub-hunter identity narrows the broad 'naval' defenderClass down to submarines only.
  defenderTypes?: UnitType[];
}

export const CLASS_COUNTERS: ClassCounter[] = [
  { attackerTypes: ['spearman', 'pikeman'], defenderClass: 'mounted', defenderTypes: ['war_elephant'], multiplier: 1.35, label: 'Elephant counter', defendingMultiplier: 1.35 },
  { attackerTypes: ['spearman', 'pikeman'], defenderClass: 'mounted', multiplier: 1.5, label: 'Anti-cavalry', defendingMultiplier: 1.5 },
  { attackerTypes: ['grenadier'], defenderClass: 'melee', multiplier: 1.25, label: 'Anti-fortification', requiresDefenderInFriendlyCity: true },
  { attackerTypes: ['attack_helicopter'], defenderClass: 'armor', multiplier: 1.5, label: 'Anti-armor' },
  { attackerTypes: ['anti_tank_gun'], defenderClass: 'armor', multiplier: 1.85, label: 'Anti-armor', defendingMultiplier: 1.7 },
  { attackerTypes: ['anti_tank_gun'], excludedDefenderClass: 'armor', multiplier: 0.85, label: 'Anti-Tank Gun non-armor penalty' },
  { attackerTypes: ['submarine', 'missile_submarine'], defenderClass: 'civilian', multiplier: 1.5, label: 'Commerce raider', requiresDefenderDomain: 'naval' },
  { attackerTypes: ['destroyer'], defenderClass: 'naval', defenderTypes: ['submarine', 'missile_submarine'], multiplier: 1.25, label: 'Anti-submarine' },
  { attackerTypes: ['jet_fighter', 'wwii_fighter', 'biplane'], defenderClass: 'air', defenderTypes: ['bomber'], multiplier: 1.5, label: 'Interceptor' },
  { attackerTypes: ['jet_fighter'], defenderClass: 'air', defenderTypes: ['combat_drone'], multiplier: 1.35, label: 'Drone interceptor' },
  { attackerTypes: ['submarine', 'missile_submarine'], defenderClass: 'naval', defenderTypes: ['autonomous_frigate'], multiplier: 1.25, label: 'Autonomous-hull ambush' },
  { attackerTypes: ['submarine', 'missile_submarine'], defenderClass: 'naval', defenderTypes: ['battleship', 'missile_cruiser'], multiplier: 1.25, label: 'Capital-ship ambush' },
  { attackerTypes: ['tank'], defenderClass: 'gunpowder', defenderTypes: ['exosuit_infantry'], multiplier: 1.25, label: 'Armor breakthrough' },
  { attackerTypes: ['naval_strike_aircraft'], defenderClass: 'naval', multiplier: 1.35, label: 'Naval strike' },
];

export type CombatExchangeRule =
  | {
    kind: 'air-interception';
    attackerDomain: 'air';
    attackerAttackProfile: 'ranged';
    defenderDomain: 'air';
    defenderAttackProfile: 'bombard';
  }
  | {
    kind: 'shock';
    attackerTypes: readonly UnitType[];
    excludedDefenderTypes: readonly UnitType[];
    defenderCounterDamageMultiplier: number;
    label: string;
  }
  | {
    kind: 'siege-anti-personnel';
    attackerTypes: readonly UnitType[];
    defenderIncomingDamageMultiplier: number;
    label: string;
  };

/** Shared public combat-exchange contracts; no AI or UI consumer infers these from IDs. */
export const COMBAT_EXCHANGE_RULES: readonly CombatExchangeRule[] = [
  { kind: 'air-interception', attackerDomain: 'air', attackerAttackProfile: 'ranged', defenderDomain: 'air', defenderAttackProfile: 'bombard' },
  { kind: 'shock', attackerTypes: ['war_elephant'], excludedDefenderTypes: ['spearman', 'pikeman'], defenderCounterDamageMultiplier: 0.85, label: 'War Elephant shock: −15% return damage' },
  { kind: 'siege-anti-personnel', attackerTypes: ['trebuchet'], defenderIncomingDamageMultiplier: 0.8, label: 'Trebuchet is weak against units: −20% damage' },
];
