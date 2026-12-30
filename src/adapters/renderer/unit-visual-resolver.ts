import type { GameState, Unit, UnitType } from '@/core/types';
import { classifyOwner, type OwnerKind } from '@/kernel/owner-kind';

export type UnitOwnerRole = OwnerKind;
export type UnitRoleMarker = 'chevron' | 'diamond' | null;
export type UnitMotionState = 'idle' | 'move-a' | 'move-b';

const FALLBACK_ICONS: Record<UnitType, string> = {
  settler: '🏕️',
  worker: '👷',
  scout: '🔭',
  warrior: '⚔️',
  archer: '🏹',
  missionary: '🙏',
  swordsman: '🗡️',
  pikeman: '🔱',
  musketeer: '🔫',
  // S4b units
  axeman: '🪓',
  spearman: '🏹',
  horseman: '🐴',
  chariot: '🛞',
  cavalry: '⚔️',
  armored_car: '🚙',
  knight: '🛡️',
  cuirassier: '🛡️',
  crossbowman: '🏹',
  catapult: '💥',
  trebuchet: '🏰',
  ballista: '🎯',
  cannon:   '💣',
  artillery: '💥',
  rocket_artillery: '🚀',
  grenadier: '🧨',
  marine: '⚓',
  rifleman:       '🎯',
  frigate:        '⛵',
  ironclad:       '⚓',
  machine_gunner: '🔫',
  infantry:   '🪖',
  mechanized_infantry: '🪖',
  paratrooper: '🪂',
  pre_dreadnought: '🚢',
  battleship: '🚢',
  missile_cruiser: '🚢',
  tank:       '🛡️',
  main_battle_tank: '🛡️',
  anti_tank_gun: '🎯',
  mobile_aa: '🛡️',
  submarine:  '🌊',
  observation_balloon: '🎈',
  biplane:    '✈️',
  wwii_fighter: '🛩️',
  recon_aircraft: '🔭',
  jet_fighter: '🛩️',
  bomber:     '💣',
  carrier:    '🛳️',
  destroyer:  '🚤',
  naval_strike_aircraft: '💥',
  maritime_patrol_aircraft: '🔍',
  supercarrier: '🚢',
  attack_helicopter: '🚁',
  missile_submarine: '🌊',
  combat_drone: '🛸',
  autonomous_frigate: '⚓',
  exosuit_infantry: '🦾',
  propagandist: '📣',
  drone_controller: '🎮',
  great_general: '🎖️',
  galley: '⛵',
  trireme: '🚢',
  transport: '🛶',
  carrack: '⛵',
  galleon: '🚢',
  steamship: '🚢',
  troop_transport: '🛳️',
  pirate_galley: '☠️',
  pirate_corsair: '🏴',
  pirate_brig: '🏴',
  pirate_frigate: '🏴',
  pirate_corvette: '🏴',
  pirate_galleon: '🏴',
  pirate_ironclad: '⚙️',
  pirate_armored_raider: '⚙️',
  pirate_fast_attack_craft: '💨',
  pirate_mothership: '📡',
  pirate_missile_boat: '🚀',
  pirate_drone_carrier: '📡',
  spy_scout: '🕵️',
  spy_informant: '🕵️',
  spy_agent: '🕵️',
  spy_operative: '🕵️',
  spy_intelligence_officer: '🕵️',
  spy_station_chief: '🕵️',
  spy_hacker: '💻',
  scout_hound: '🐕',
  shadow_warden: '🦅',
  war_hound: '🐺',
  beast_handler: '🐾',
  war_elephant: '🐘',
  // S5 — trade unit
  caravan: '🐪',
  // Trade Routes Overhaul (#553 MR2/4) — Land trade line successors to Caravan
  merchant_wagon: '🛻',
  freight_convoy: '🚛',
  // Trade Routes Overhaul (#553 MR1/4) — Naval Trader line, distinguished from the
  // combat-naval glyphs above (galley/carrack/frigate all reuse ⛵; trireme/galleon/
  // steamship/pre_dreadnought all reuse 🚢).
  naval_trader: '⛴️',
  steamship_trader: '🛥️',
  cargo_freighter: '📦',
  container_ship: '🗃️',
  // Trade Routes Overhaul (#553 MR3/4) — Air trade line
  air_freighter: '🛫',
  jet_freighter: '🛬',
  global_air_cargo: '🌐',
  // Resource Accessibility MR 2b
  expedition: '🧭',
  beast_boar: '🐗',
  beast_wolf: '🐺',
  beast_basilisk: '🦎',
  beast_sea_serpent: '🐉',
  beast_wurm: '🪱',
  beast_roc: '🦅',
  beast_hydra: '🐍',
  beast_dragon: '🐲',
  beast_stampede_herd: '🐘',
  rogue_handler: '🐾',
  rogue_elephant: '🐘',
  cyber_unit: '🖥️',
  stealth_bomber: '🛩️',
};

export interface UnitVisual {
  role: UnitOwnerRole;
  roleMarker: UnitRoleMarker;
  color: string;
  fallbackIcon: string;
  spriteOwnerId: string;
  motion: UnitMotionState;
}

function getRole(unit: Unit): UnitOwnerRole {
  return classifyOwner(unit.owner);
}

export function resolveUnitVisual(
  state: GameState,
  unit: Unit,
  colorLookup: Record<string, string> = {},
  motion: UnitMotionState = 'idle',
): UnitVisual {
  const role = getRole(unit);
  const color = colorLookup[unit.owner]
    ?? state.civilizations[unit.owner]?.color
    ?? (role === 'barbarian' ? '#8b4513'
      : role === 'beast' ? '#7a1f2b'
      : role === 'pirate' ? '#7f1d1d'
      : role === 'rebel' ? '#6b3f2a'
      : '#888');
  return {
    role,
    roleMarker: role === 'minor' ? 'diamond'
      : role === 'barbarian' || role === 'rebel' || role === 'pirate' ? 'chevron'
      : null,
    color,
    fallbackIcon: FALLBACK_ICONS[unit.type],
    spriteOwnerId: role === 'pirate' ? 'pirates' : unit.owner,
    motion,
  };
}
