import type { UnitType } from '@/core/types/unit-type';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { BEAST_HABITATS, type BeastHabitat, type BeastUnitType } from './beast-habitats.catalog';
import { UNIT_DEFINITIONS } from './unit-definitions.catalog';
import type { BeastId } from '@/core/types/world';

export interface BeastDefinition extends BeastHabitat {
  id: BeastId;
  unitType: BeastUnitType;
  name: string;
  awakenEra: number;                // dormant until state.era reaches this
  tier: 1 | 2 | 3 | 4;              // reward scale; 4 = apex
  leashRadius: number;              // beasts never move beyond this distance from the lair
  packSize: number;                 // units spawned on awakening
  hoardGoldBase: number;            // base hoard gold; scaled by era at slay time
  navalOnly?: boolean;              // only naval-domain or ranged units may attack this beast
  flying?: boolean;                 // passable on any land terrain (including mountains)
  regenPerTurn?: number;            // HP restored each beast turn
  dangerHint: string;               // bestiary riddle shown before first sighting (MR2)
  awakeningFlavor: string;          // map-wide notification on awakening
  sightingFlavor: string;           // first-sighting notification/ceremony text (MR2)
}

export const BEAST_DEFINITIONS: Record<BeastId, BeastDefinition> = {
  giant_boar: {
    id: 'giant_boar',
    ...BEAST_HABITATS.beast_boar,
    unitType: 'beast_boar',
    name: 'Giant Boar',
    awakenEra: 1,
    tier: 1,
    leashRadius: 3,
    packSize: 1,
    hoardGoldBase: 40,
    dangerHint: 'Trees splinter and the ground is churned in the deep woods. Something heavy lives there.',
    awakeningFlavor: 'A thunder of hooves shakes the forest. The Giant Boar has awoken!',
    sightingFlavor: 'Your scouts lay eyes on the Giant Boar — a beast of legend!',
  },
  dire_wolf: {
    id: 'dire_wolf',
    ...BEAST_HABITATS.beast_wolf,
    unitType: 'beast_wolf',
    name: 'Dire Wolf Pack',
    awakenEra: 1,
    tier: 1,
    leashRadius: 4,
    packSize: 3,
    hoardGoldBase: 50,
    dangerHint: 'Howls echo across the frozen wastes at night. They hunt as one.',
    awakeningFlavor: 'Howls rise from the frozen north. The Dire Wolves are hunting!',
    sightingFlavor: 'Your scouts spot the Dire Wolf Pack prowling the snows!',
  },
  emerald_basilisk: {
    id: 'emerald_basilisk',
    ...BEAST_HABITATS.beast_basilisk,
    unitType: 'beast_basilisk',
    name: 'Emerald Basilisk',
    awakenEra: 2,
    tier: 2,
    leashRadius: 3,
    packSize: 1,
    hoardGoldBase: 80,
    dangerHint: 'Expeditions vanish in the green depths. Survivors speak of unblinking emerald eyes.',
    awakeningFlavor: 'Something ancient stirs beneath the canopy. Travelers, beware the green depths.',
    sightingFlavor: 'The Emerald Basilisk reveals itself — eyes like cold gems in the gloom!',
  },
  sea_serpent: {
    id: 'sea_serpent',
    ...BEAST_HABITATS.beast_sea_serpent,
    unitType: 'beast_sea_serpent',
    name: 'Sea Serpent',
    awakenEra: 3,
    tier: 3,
    leashRadius: 5,
    packSize: 1,
    hoardGoldBase: 150,
    navalOnly: true,
    dangerHint: 'Ships vanish on the deep crossing. Sailors whisper of coils vast as harbor walls.',
    awakeningFlavor: 'The deep water churns. Captains report a vast shadow beneath the waves.',
    sightingFlavor: 'The Sea Serpent breaches — coils glinting above the waves!',
  },
  dune_wurm: {
    id: 'dune_wurm',
    ...BEAST_HABITATS.beast_wurm,
    unitType: 'beast_wurm',
    name: 'Dune Wurm',
    awakenEra: 2,
    tier: 2,
    leashRadius: 3,
    packSize: 1,
    hoardGoldBase: 80,
    dangerHint: 'Caravans tell of dunes that ripple and shift where no wind blows.',
    awakeningFlavor: 'The sands tremble. Something colossal moves beneath the dunes.',
    sightingFlavor: 'The Dune Wurm erupts from the sand in a storm of grit and teeth!',
  },
  storm_roc: {
    id: 'storm_roc',
    ...BEAST_HABITATS.beast_roc,
    unitType: 'beast_roc',
    name: 'Storm Roc',
    awakenEra: 3,
    tier: 3,
    leashRadius: 4,
    packSize: 1,
    hoardGoldBase: 150,
    flying: true,
    dangerHint: 'Herdsmen swear a shadow the size of a cloud sweeps the high peaks before a storm.',
    awakeningFlavor: 'A scream splits the thunder. Wings vast as sails circle the high peaks.',
    sightingFlavor: 'The Storm Roc wheels overhead — lightning dancing along its wings!',
  },
  swamp_hydra: {
    id: 'swamp_hydra',
    ...BEAST_HABITATS.beast_hydra,
    unitType: 'beast_hydra',
    name: 'Swamp Hydra',
    awakenEra: 3,
    tier: 3,
    leashRadius: 3,
    packSize: 1,
    hoardGoldBase: 150,
    regenPerTurn: 10,
    dangerHint: 'The marsh-folk say wounds dealt to the thing in the bog are gone by morning.',
    awakeningFlavor: 'The bog exhales. Many heads rise where one fell long ago.',
    sightingFlavor: 'The Swamp Hydra rears from the mire — heads weaving, wounds closing as you watch!',
  },
  ancient_dragon: {
    id: 'ancient_dragon',
    ...BEAST_HABITATS.beast_dragon,
    unitType: 'beast_dragon',
    name: 'Ancient Dragon',
    awakenEra: 4,
    tier: 4,
    leashRadius: 4,
    packSize: 1,
    hoardGoldBase: 300,
    flying: true,
    dangerHint: 'The mountain that burns has a heartbeat. The oldest maps mark it with a single word: NO.',
    awakeningFlavor: 'The burning mountain splits open. The Ancient Dragon has awoken — and the world holds its breath.',
    sightingFlavor: 'The Ancient Dragon — wings of ember, eyes of molten gold. May fortune favor the bold.',
  },
};

const BY_UNIT_TYPE = new Map<UnitType, BeastDefinition>(
  Object.values(BEAST_DEFINITIONS).map(def => [def.unitType, def]),
);

export function getBeastDefinitionByUnitType(type: UnitType): BeastDefinition | undefined {
  return BY_UNIT_TYPE.get(type);
}

const TROPHY_GOLD_PER_TURN: Record<number, number> = { 2: 3, 3: 5, 4: 8 };
export function getBeastTrophyGoldPerTurn(tier: number, era = 1): number {
  const base = TROPHY_GOLD_PER_TURN[tier] ?? 0;
  if (base <= 0) return 0;
  const safeEra = Number.isFinite(era) ? Math.max(1, Math.floor(era)) : 1;
  const extraEras = Math.max(0, safeEra - 4);
  return Math.round(base * (1 + 0.25 * extraEras));
}

/** Each lair-growth step (1..5) directly hardens awake beasts by +5% combat strength (#2333 F7). */
const LAIR_GROWTH_STRENGTH_STEP_PCT = 0.05;

/**
 * Local-era combat strength curves for Tier 2–4 beasts (indexed by era 1..13, 0 unused).
 * Tier 1 beasts (Giant Boar, Dire Wolf Pack) intentionally do NOT rubber-band with era.
 * Tier 2–3 target 25–45% 1v1 and >=85% 3v1 against contemporary mainline units;
 * Tier 4 (Ancient Dragon) targets <=15% 1v1 and 40–85% 5v1 as an explicit group boss.
 */
const TIER2_LAND_ERA_STRENGTH = [0, 30, 32, 42, 49, 49, 55, 55, 55, 65, 65, 76, 76, 76] as const;
const TIER3_LAND_ERA_STRENGTH = [0, 34, 34, 43, 50, 50, 56, 56, 56, 67, 67, 78, 78, 78] as const;
const SEA_SERPENT_ERA_STRENGTH = [0, 27, 27, 27, 27, 27, 41, 45, 54, 71, 75, 75, 75, 75] as const;
const DRAGON_ERA_STRENGTH = [0, 120, 120, 120, 132, 132, 160, 160, 160, 190, 190, 222, 222, 222] as const;

export function computeBeastCombatStrength(
  beastId: BeastId,
  localEra: number,
  lairStrength = 0,
): number {
  const def = BEAST_DEFINITIONS[beastId];
  const clampedEra = Number.isFinite(localEra) ? Math.max(1, Math.min(13, Math.floor(localEra))) : 1;
  const clampedGrowth = Number.isFinite(lairStrength) ? Math.max(0, Math.min(5, Math.floor(lairStrength))) : 0;
  let eraBase: number;
  if (def.tier === 1) {
    // Tier 1 stays an early-era wilderness beast (no rubber-banding against modern armies).
    eraBase = def.id === 'giant_boar' ? 18 : 12;
  } else if (def.tier === 4) {
    eraBase = DRAGON_ERA_STRENGTH[clampedEra] ?? 132;
  } else if (def.navalOnly) {
    eraBase = SEA_SERPENT_ERA_STRENGTH[clampedEra] ?? 27;
  } else if (def.tier === 2) {
    eraBase = TIER2_LAND_ERA_STRENGTH[clampedEra] ?? 32;
  } else {
    eraBase = TIER3_LAND_ERA_STRENGTH[clampedEra] ?? 43;
  }
  return Math.round(eraBase * (1 + clampedGrowth * LAIR_GROWTH_STRENGTH_STEP_PCT));
}

/**
 * Ignored awake beasts widen their hunting territory as their lair grows (#2333 F8).
 * - Standard and higher: +1 hex per 2 growth steps (cap +2 at growth 4–5).
 * - Explorer: gentler cap of +1 hex (only widens at growth >= 3).
 */
export function getEffectiveBeastLeashRadius(
  beastId: BeastId,
  lairStrength = 0,
  challenge?: string,
): number {
  const base = BEAST_DEFINITIONS[beastId].leashRadius;
  const clampedGrowth = Number.isFinite(lairStrength) ? Math.max(0, Math.min(5, Math.floor(lairStrength))) : 0;
  const expansion = challenge === 'explorer'
    ? (clampedGrowth >= 3 ? 1 : 0)
    : Math.floor(clampedGrowth / 2);
  return base + expansion;
}

export interface BeastAttackEligibility { allowed: boolean; reason?: string }

export function canUnitAttackBeast(
  attacker: { readonly type: UnitType },
  target: { readonly type: UnitType; readonly owner: string },
): BeastAttackEligibility {
  const def = getBeastDefinitionByUnitType(target.type);
  if (!def?.navalOnly || target.owner !== BEAST_OWNER) return { allowed: true };
  const attackerDef = UNIT_DEFINITIONS[attacker.type];
  const isNaval = attackerDef.domain === 'naval';
  const isRanged = attackerDef.attackProfile?.kind === 'ranged'
    || attackerDef.attackProfile?.kind === 'siege'
    || attackerDef.attackProfile?.kind === 'bombard';
  if (isNaval || isRanged) return { allowed: true };
  return { allowed: false, reason: `Only ships and ranged units can fight the ${def.name}.` };
}
