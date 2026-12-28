import type { TerrainType, UnitType } from '@/core/types';
import type { UnitClass } from './unit-classes.catalog';

export type ModifierEffect = 'combatStrength' | 'healing' | 'vision';
export type ModifierMode = 'flat' | 'multiplier';
export type ModifierWhen = 'attacking' | 'defending' | 'always';

// inFriendlyTerritory / care-range conditions are only ever read by getHealingBonus;
// fullHP / inFriendlyCity / vsCoastalCity are only ever read by getCombatModifier.
export type ModifierCondition =
  | 'fullHP'
  | 'inFriendlyCity'
  | 'inFriendlyTerritory'
  | 'vsCoastalCity'
  | 'vsCityOrCoastalTarget'
  | 'amphibiousAssault'
  | 'withinRangeOfFriendlyCity3'
  | 'withinRangeOfNeuralRehabilitationCenter'
  | 'opponentBelow60HP'
  | 'onOpenGround'
  | 'onRoughGround';

export type ModifierSource =
  | { kind: 'tech'; id: string }
  | { kind: 'nationalProject'; id: string }
  | { kind: 'unit'; id: UnitType };

export interface UnitModifier {
  source: ModifierSource;
  effect: ModifierEffect;
  mode: ModifierMode;
  value: number;
  appliesTo?: UnitClass[];
  unitTypes?: UnitType[];
  // Restricts to a unit domain (land/naval/air) — used where the source text names a
  // domain ("all land combat") rather than a UnitClass.
  domain?: 'land' | 'naval' | 'air';
  when?: ModifierWhen;
  condition?: ModifierCondition;
  /** Exact target-terrain list for unit-specific combat contracts. */
  targetTerrains?: readonly TerrainType[];
  /** Stable per-row identity for player-visible applied/ignored combat facts. */
  factKey?: string;
  label: string;
}

const tech = (id: string): ModifierSource => ({ kind: 'tech', id });
const nationalProject = (id: string): ModifierSource => ({ kind: 'nationalProject', id });
const unit = (id: UnitType): ModifierSource => ({ kind: 'unit', id });

export const UNIT_MODIFIERS: UnitModifier[] = [
  // --- Combat: techs ---
  { source: tech('tactics'), effect: 'combatStrength', mode: 'multiplier', value: 1.10, when: 'always', condition: 'fullHP', label: 'Tactics' },
  { source: tech('naval-gunnery'), effect: 'combatStrength', mode: 'flat', value: 5, appliesTo: ['naval'], when: 'attacking', condition: 'vsCityOrCoastalTarget', label: 'Naval Gunnery' },
  { source: tech('naval-armor'), effect: 'combatStrength', mode: 'flat', value: 5, appliesTo: ['naval'], when: 'defending', label: 'Naval Armor' },
  { source: tech('precision-casting'), effect: 'combatStrength', mode: 'flat', value: 5, unitTypes: ['cannon'], when: 'always', label: 'Precision Casting' },
  { source: tech('steel-plate-armor'), effect: 'combatStrength', mode: 'flat', value: 3, appliesTo: ['melee'], when: 'defending', label: 'Steel Plate Armor' },
  { source: tech('tungsten-alloys'), effect: 'combatStrength', mode: 'flat', value: 2, appliesTo: ['armor', 'siege'], when: 'always', label: 'Tungsten Alloys' },
  { source: tech('carbon-fiber'), effect: 'combatStrength', mode: 'flat', value: 2, appliesTo: ['air', 'armor'], when: 'always', label: 'Carbon Fibre' },
  // Nanomaterials: text updated (effect-text-only rule) to drop newUnitsOnly — applies to
  // all units, all the time; simpler, save-safe, balance-equivalent within an era.
  { source: tech('nanomaterials'), effect: 'combatStrength', mode: 'flat', value: 3, when: 'always', label: 'Nanomaterials' },
  { source: tech('transhumanism'), effect: 'combatStrength', mode: 'multiplier', value: 1.05, when: 'always', condition: 'fullHP', label: 'Transhumanism' },
  { source: tech('amphibious-assault'), effect: 'combatStrength', mode: 'flat', value: 3, appliesTo: ['naval'], when: 'attacking', condition: 'vsCoastalCity', label: 'Amphibious Assault' },
  { source: tech('armored-tactics'), effect: 'combatStrength', mode: 'flat', value: 5, unitTypes: ['tank', 'main_battle_tank'], when: 'always', label: 'Armored Tactics' },
  // Naval ranged/bombard hulls only — encoded as an explicit unitTypes list (per-row
  // authoring) instead of a runtime attackProfile check, since unitTypes overrides appliesTo.
  { source: tech('torpedo-warfare'), effect: 'combatStrength', mode: 'flat', value: 8, unitTypes: ['ironclad', 'pre_dreadnought', 'submarine', 'missile_submarine', 'carrier'], when: 'always', label: 'Torpedo Warfare' },
  { source: tech('stone-weapons'), effect: 'combatStrength', mode: 'flat', value: 2, unitTypes: ['warrior'], when: 'attacking', label: 'Stone Weapons' },
  { source: unit('marine'), effect: 'combatStrength', mode: 'multiplier', value: 2, unitTypes: ['marine'], when: 'attacking', condition: 'amphibiousAssault', label: 'Marine landing training' },
  { source: unit('battleship'), effect: 'combatStrength', mode: 'multiplier', value: 1.2, unitTypes: ['battleship'], when: 'attacking', condition: 'vsCityOrCoastalTarget', factKey: 'unit:battleship:bombardment', label: 'Battleship bombardment' },
  { source: unit('chariot'), effect: 'combatStrength', mode: 'multiplier', value: 1.2, unitTypes: ['chariot'], when: 'attacking', condition: 'onOpenGround', factKey: 'unit:chariot:open-ground', label: 'Chariot open-ground charge' },
  { source: unit('chariot'), effect: 'combatStrength', mode: 'multiplier', value: 0.85, unitTypes: ['chariot'], when: 'attacking', condition: 'onRoughGround', factKey: 'unit:chariot:rough-ground', label: 'Chariot rough-ground penalty' },
  { source: unit('war_elephant'), effect: 'combatStrength', mode: 'multiplier', value: 1.2, unitTypes: ['war_elephant'], when: 'attacking', targetTerrains: ['grassland', 'plains', 'desert', 'tundra', 'snow'], factKey: 'unit:war-elephant:open-ground', label: 'War Elephant open-ground charge' },
  { source: unit('war_elephant'), effect: 'combatStrength', mode: 'multiplier', value: 0.85, unitTypes: ['war_elephant'], when: 'attacking', targetTerrains: ['forest', 'jungle', 'swamp', 'hills'], factKey: 'unit:war-elephant:rough-ground', label: 'War Elephant rough-ground penalty' },
  { source: unit('cavalry'), effect: 'combatStrength', mode: 'multiplier', value: 1.15, unitTypes: ['cavalry'], when: 'attacking', condition: 'opponentBelow60HP', label: 'Cavalry pursuit' },
  { source: unit('armored_car'), effect: 'combatStrength', mode: 'multiplier', value: 1.15, unitTypes: ['armored_car'], when: 'attacking', condition: 'opponentBelow60HP', factKey: 'unit:armored-car:pursuit', label: 'Armored Car pursuit' },
  { source: unit('cuirassier'), effect: 'combatStrength', mode: 'multiplier', value: 1.15, unitTypes: ['cuirassier'], when: 'attacking', condition: 'onOpenGround', factKey: 'unit:cuirassier:open-ground', label: 'Cuirassier open-ground charge' },

  // --- Combat: national projects ---
  { source: nationalProject('foundry_guild'), effect: 'combatStrength', mode: 'flat', value: 2, appliesTo: ['melee'], when: 'always', label: 'Foundry Guild' },
  { source: nationalProject('iron_legion'), effect: 'combatStrength', mode: 'flat', value: 2, domain: 'land', when: 'always', label: 'Iron Legion' },
  { source: nationalProject('praetorian_legion'), effect: 'combatStrength', mode: 'flat', value: 3, when: 'defending', condition: 'inFriendlyCity', label: 'Praetorian Legion' },
  // Migrated from the ad-hoc attackerHasAirForceCommand branch in combat-system.ts.
  { source: nationalProject('air_force_command'), effect: 'combatStrength', mode: 'flat', value: 4, domain: 'air', when: 'attacking', label: 'Air Force Command' },

  // --- Healing: techs ---
  { source: tech('advanced-anatomy'), effect: 'healing', mode: 'flat', value: 1, condition: 'inFriendlyTerritory', label: 'Advanced Anatomy' },
  { source: tech('surgical-school'), effect: 'healing', mode: 'flat', value: 2, condition: 'inFriendlyCity', label: 'Surgical School' },
  { source: tech('germ-theory'), effect: 'healing', mode: 'flat', value: 2, condition: 'inFriendlyTerritory', label: 'Germ Theory' },
  { source: tech('antiseptic-surgery'), effect: 'healing', mode: 'flat', value: 3, condition: 'inFriendlyCity', label: 'Antiseptic Surgery' },
  { source: tech('blood-transfusion'), effect: 'healing', mode: 'flat', value: 4, condition: 'inFriendlyCity', label: 'Blood Transfusion' },
  { source: tech('penicillin'), effect: 'healing', mode: 'flat', value: 3, condition: 'inFriendlyTerritory', label: 'Penicillin' },
  { source: tech('organ-transplantation'), effect: 'healing', mode: 'flat', value: 3, condition: 'inFriendlyCity', label: 'Organ Transplantation' },
  // Single multiplier, applied after all flat healing bonuses (see getHealingBonus).
  { source: tech('mindfulness-movement'), effect: 'healing', mode: 'multiplier', value: 1.5, condition: 'inFriendlyTerritory', label: 'Mindfulness Movement' },
  { source: tech('social-gospel'), effect: 'healing', mode: 'flat', value: 1, condition: 'inFriendlyCity', label: 'Social Gospel' },
  { source: nationalProject('sacred_grove'), effect: 'healing', mode: 'flat', value: 2, condition: 'inFriendlyTerritory', label: 'Sacred Grove' },
  // Requires a Telemedicine Hub city within range — text updated (effect-text-only rule)
  // to make the building meaningful instead of "any friendly city".
  { source: tech('telemedicine'), effect: 'healing', mode: 'flat', value: 1, condition: 'withinRangeOfFriendlyCity3', label: 'Telemedicine' },
  { source: tech('precision-gene-editing'), effect: 'healing', mode: 'flat', value: 5, condition: 'withinRangeOfNeuralRehabilitationCenter', label: 'Precision Gene Editing' },

  // --- Vision: techs ---
  { source: tech('pathfinding'), effect: 'vision', mode: 'flat', value: 1, appliesTo: ['recon'], label: 'Pathfinding' },
  { source: tech('optics'), effect: 'vision', mode: 'flat', value: 1, label: 'Optics' },
  { source: tech('exploration-tech'), effect: 'vision', mode: 'flat', value: 1, label: 'Exploration' },
  { source: tech('imperial-survey'), effect: 'vision', mode: 'flat', value: 1, appliesTo: ['recon'], label: 'Imperial Survey' },
  // Re-texted (effect-text-only rule): "50% more territory" → a concrete vision bonus.
  { source: tech('aerial-survey'), effect: 'vision', mode: 'flat', value: 1, appliesTo: ['air'], label: 'Aerial Survey' },
  { source: nationalProject('explorers_guild'), effect: 'vision', mode: 'flat', value: 1, appliesTo: ['recon'], label: "Explorers' Guild" },
];
