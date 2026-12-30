import type { UnitType } from '@/core/types/unit-type';
import { BEAST_HABITATS, type BeastHabitat, type BeastUnitType } from './beast-habitats.catalog';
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
export function getBeastTrophyGoldPerTurn(tier: number): number {
  return TROPHY_GOLD_PER_TURN[tier] ?? 0;
}
