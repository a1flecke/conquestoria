import { requireIndex } from '@/kernel/record-entry';
import { fnv1a32Raw } from '@/kernel/deterministic-hash';
import {
  canPirateHullSail,
  PIRATE_HULL_DEFINITIONS,
  type PirateHullDefinition,
  type PirateHullType,
  type PirateSfxFamily,
} from '@/domain/roster';
import type { PirateBehavior, PirateMaritimeStage } from '@/core/pirate-state';

export interface PirateStageDefinition {
  stage: PirateMaritimeStage;
  triggerTechId: string;
  anchorHull: PirateHullType;
  allowedHulls: readonly PirateHullType[];
  rosterWeights: readonly { hull: PirateHullType; weight: number }[];
  stats: Pick<PirateHullDefinition, 'strength' | 'movementPoints' | 'visionRange'>;
  mapIcon: string;
  spriteId: PirateHullType;
  sfxFamily: PirateSfxFamily;
}

function defineStage(
  stage: PirateMaritimeStage,
  triggerTechId: string,
  anchorHull: PirateHullType,
  rosterWeights: readonly { hull: PirateHullType; weight: number }[],
): PirateStageDefinition {
  const anchor = PIRATE_HULL_DEFINITIONS[anchorHull];
  return {
    stage,
    triggerTechId,
    anchorHull,
    allowedHulls: rosterWeights.map(entry => entry.hull),
    rosterWeights,
    stats: {
      strength: anchor.strength,
      movementPoints: anchor.movementPoints,
      visionRange: anchor.visionRange,
    },
    mapIcon: anchor.mapIcon,
    spriteId: anchor.spriteId,
    sfxFamily: anchor.sfxFamily,
  };
}

export const PIRATE_STAGE_DEFINITIONS = [
  defineStage(1, 'galleys', 'pirate_galley', [
    { hull: 'pirate_galley', weight: 1 },
  ]),
  defineStage(2, 'navigation', 'pirate_corsair', [
    { hull: 'pirate_corsair', weight: 5 },
    { hull: 'pirate_galley', weight: 3 },
  ]),
  defineStage(3, 'triremes', 'pirate_frigate', [
    { hull: 'pirate_frigate', weight: 5 },
    { hull: 'pirate_brig', weight: 4 },
    { hull: 'pirate_corsair', weight: 1 },
  ]),
  defineStage(4, 'frigate-construction', 'pirate_galleon', [
    { hull: 'pirate_galleon', weight: 5 },
    { hull: 'pirate_corvette', weight: 4 },
    { hull: 'pirate_frigate', weight: 1 },
  ]),
  defineStage(5, 'ironclad-warships', 'pirate_ironclad', [
    { hull: 'pirate_ironclad', weight: 5 },
    { hull: 'pirate_galleon', weight: 3 },
    { hull: 'pirate_corvette', weight: 2 },
  ]),
  defineStage(6, 'naval-armor', 'pirate_armored_raider', [
    { hull: 'pirate_armored_raider', weight: 5 },
    { hull: 'pirate_ironclad', weight: 3 },
    { hull: 'pirate_galleon', weight: 2 },
  ]),
  defineStage(7, 'dreadnought-construction', 'pirate_mothership', [
    { hull: 'pirate_mothership', weight: 2 },
    { hull: 'pirate_fast_attack_craft', weight: 5 },
    { hull: 'pirate_armored_raider', weight: 3 },
  ]),
  defineStage(8, 'carrier-warfare', 'pirate_missile_boat', [
    { hull: 'pirate_missile_boat', weight: 5 },
    { hull: 'pirate_mothership', weight: 3 },
    { hull: 'pirate_fast_attack_craft', weight: 2 },
  ]),
  defineStage(9, 'ocean-robotics', 'pirate_drone_carrier', [
    { hull: 'pirate_drone_carrier', weight: 2 },
    { hull: 'pirate_mothership', weight: 5 },
    { hull: 'pirate_missile_boat', weight: 3 },
  ]),
] as const satisfies readonly PirateStageDefinition[];

export const PIRATE_PRESSURE = {
  activationSeed: 4,
  checkInterval: 4,
  threshold: 6,
  cap: 18,
  baseGain: 2,
  tradeRouteGainCap: 2,
  wealthyCityGainCap: 2,
  wealthyGrossGold: 8,
} as const;

export const PIRATE_NOTORIETY = {
  raiding: 2,
  blockading: 5,
  besieging: 9,
  survivalInterval: 8,
} as const;

// Siege capability floor: stage 3 == the `triremes` tech (see getPirateMaritimeStage in
// pirate-ecology.ts). Below this stage, a besieging-eligible faction stays at blockading.
export const PIRATE_SIEGE_MIN_STAGE = 3;
// Naval siege HP damage per round, indexed by maritimeStage (0..9). 0 below the floor.
export const PIRATE_SIEGE_DAMAGE = [0, 0, 0, 8, 12, 16, 20, 24, 28, 32] as const;
// Consecutive rounds a city must be blockaded (including the current round) before a
// besieging faction can start damaging its HP. The telegraphed warning window (#522).
export const PIRATE_SIEGE_BLOCKADE_TURNS = 3;

export const PIRATE_FACTION_CAP_BY_MAP_SIZE = {
  small: 3,
  medium: 4,
  large: 5,
} as const satisfies Record<'small' | 'medium' | 'large', number>;

export const PIRATE_MAX_FLOTILLA_FACTIONS = 2;

export const PIRATE_FLEET_SIZE_BY_BEHAVIOR = {
  patrolling: { min: 1, max: 2 },
  raiding: { min: 2, max: 3 },
  blockading: { min: 3, max: 4 },
  besieging: { min: 3, max: 4 },
} as const satisfies Record<PirateBehavior, { min: number; max: number }>;

export const PIRATE_REBUILD = {
  threshold: 6,
  passiveGainPerRound: 1,
  raidBonus: 2,
  tributeBonus: 2,
  shipLossPenalty: 3,
  shipLossCooldownRounds: 2,
  enclaveAssaultPenalty: 2,
  enclaveAssaultCooldownRounds: 2,
  damagedEnclaveThreshold: 0.75,
  criticalEnclaveThreshold: 0.35,
} as const;

export const PIRATE_TRIBUTE_BASE = { patrolling: 15, raiding: 30, blockading: 50, besieging: 60 } as const;
export const PIRATE_STAGE_SURCHARGE = [0, 0, 5, 10, 15, 20, 25, 30, 35, 40] as const;
export const PIRATE_PLUNDER_CAP = [0, 5, 8, 12, 16, 20, 24, 28, 32, 36] as const;
export const PIRATE_BOUNTY_BASE = { patrolling: 10, raiding: 25, blockading: 45, besieging: 55 } as const;

export const PIRATE_ACTION_RULES = {
  tributeDurationRounds: 15,
  demandReminderRounds: 8,
  contractDurationRounds: 8,
  contractCostMultiplier: 2,
  contractExposureChance: 0.25,
  contractExposureRelationshipPenalty: -30,
  enclaveAssault: {
    baseDamage: 15,
    strengthDivisor: 5,
    maximumDamage: 35,
    // besieging escalates past blockading: assaulting a besieging faction's enclave is
    // the most dangerous option, discouraging players from ignoring an active siege.
    counterfireByBehavior: { patrolling: 0, raiding: 8, blockading: 14, besieging: 18 },
  },
} as const;

export const PIRATE_ECONOMY_SCALING = {
  tributeGrossTurns: { patrolling: 1.5, raiding: 2.5, blockading: 3.5, besieging: 4.5 },
  tributeMaxMultiplier: 6,
  plunderGrossShare: 0.45,
  plunderMaxMultiplier: 5,
  bountyGrossTurns: { patrolling: 1.5, raiding: 2.5, blockading: 3.5, besieging: 4.5 },
  bountyMaxMultiplier: 6,
} as const;

export function getPirateStageDefinition(stage: PirateMaritimeStage): PirateStageDefinition {
  return requireIndex(PIRATE_STAGE_DEFINITIONS, stage - 1);
}

export function getPirateTributeCost(
  behavior: PirateBehavior,
  stage: PirateMaritimeStage,
  grossGoldPerTurn = 0,
): number {
  const base = PIRATE_TRIBUTE_BASE[behavior] + PIRATE_STAGE_SURCHARGE[stage];
  if (!Number.isFinite(grossGoldPerTurn) || grossGoldPerTurn <= 0) return base;
  const scaled = Math.round(grossGoldPerTurn * PIRATE_ECONOMY_SCALING.tributeGrossTurns[behavior]);
  return Math.min(base * PIRATE_ECONOMY_SCALING.tributeMaxMultiplier, Math.max(base, scaled));
}

export function getPiratePlunderCap(
  stage: PirateMaritimeStage,
  grossGoldPerTurn = 0,
): number {
  const base = PIRATE_PLUNDER_CAP[stage];
  if (!Number.isFinite(grossGoldPerTurn) || grossGoldPerTurn <= 0) return base;
  const scaled = Math.round(grossGoldPerTurn * PIRATE_ECONOMY_SCALING.plunderGrossShare);
  return Math.min(base * PIRATE_ECONOMY_SCALING.plunderMaxMultiplier, Math.max(base, scaled));
}

export function getPirateBounty(
  behavior: PirateBehavior,
  stage: PirateMaritimeStage,
  grossGoldPerTurn = 0,
): number {
  const base = PIRATE_BOUNTY_BASE[behavior] + stage * 5;
  if (!Number.isFinite(grossGoldPerTurn) || grossGoldPerTurn <= 0) return base;
  const scaled = Math.round(grossGoldPerTurn * PIRATE_ECONOMY_SCALING.bountyGrossTurns[behavior]);
  return Math.min(base * PIRATE_ECONOMY_SCALING.bountyMaxMultiplier, Math.max(base, scaled));
}

function createPirateRng(seed: string): () => number {
  let state = fnv1a32Raw(seed);
  return () => {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

function drawWeightedHull(
  entries: PirateStageDefinition['rosterWeights'],
  rng: () => number,
): PirateHullType {
  const totalWeight = entries.reduce((sum, entry) => sum + entry.weight, 0);
  let draw = rng() * totalWeight;
  for (const entry of entries) {
    draw -= entry.weight;
    if (draw < 0) return entry.hull;
  }
  return requireIndex(entries, entries.length - 1).hull;
}

/**
 * The water a fleet must be able to sail. A coastal haven's fleet may mix hulls (each launches on
 * water it can sail); a deep-sea flotilla lives on open ocean, so it is crewed only by ocean-going
 * hulls and a stage with none (the galley and corsair eras) raises no flotilla at all.
 */
export type PirateFleetWaters = 'any' | 'ocean';

export function composePirateFleet(
  stage: PirateMaritimeStage,
  behavior: PirateBehavior,
  seed: string,
  waters: PirateFleetWaters = 'any',
): PirateHullType[] {
  const definition = getPirateStageDefinition(stage);
  const oceanOnly = waters === 'ocean';
  if (oceanOnly && !canPirateHullSail(definition.anchorHull, 'ocean')) return [];
  const roster = oceanOnly
    ? definition.rosterWeights.filter(entry => canPirateHullSail(entry.hull, 'ocean'))
    : definition.rosterWeights;
  const sizeRange = PIRATE_FLEET_SIZE_BY_BEHAVIOR[behavior];
  const rng = createPirateRng(`${stage}:${behavior}:${seed}`);
  const size = sizeRange.min + Math.floor(rng() * (sizeRange.max - sizeRange.min + 1));
  const fleet: PirateHullType[] = [definition.anchorHull];
  while (fleet.length < size) fleet.push(drawWeightedHull(roster, rng));
  return fleet;
}
