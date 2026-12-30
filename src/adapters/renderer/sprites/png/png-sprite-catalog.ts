import type { PngSpriteManifest, PngUnitSprite } from './png-sprite-types';
import { fromPuppetManifest } from './png-sprite-normalise';
import { sprite as artillery } from './generated/artillery.manifest';
import { sprite as cannon } from './generated/cannon.manifest';
import { sprite as cavalry } from './generated/cavalry.manifest';
import { sprite as biplane } from './generated/biplane.manifest';
import { sprite as grenadier } from './generated/grenadier.manifest';
import { sprite as horseman } from './generated/horseman.manifest';
import { sprite as infantry } from './generated/infantry.manifest';
import { sprite as ironclad } from './generated/ironclad.manifest';
import { sprite as machine_gunner } from './generated/machine_gunner.manifest';
import { sprite as marine } from './generated/marine.manifest';
import { sprite as mechanized_infantry } from './generated/mechanized_infantry.manifest';
import { sprite as observation_balloon } from './generated/observation_balloon.manifest';
import { sprite as paratrooper } from './generated/paratrooper.manifest';
import { sprite as pre_dreadnought } from './generated/pre_dreadnought.manifest';
import { sprite as rifleman } from './generated/rifleman.manifest';
import { sprite as submarine } from './generated/submarine.manifest';
import { sprite as tank } from './generated/tank.manifest';
import { sprite as archer } from './generated/archer.manifest';
import { sprite as spearman } from './generated/spearman.manifest';
import { sprite as swordsman } from './generated/swordsman.manifest';
import { sprite as warrior } from './generated/warrior.manifest';
import { sprite as axeman } from './generated/axeman.manifest';
import { sprite as pikeman } from './generated/pikeman.manifest';
import { sprite as musketeer } from './generated/musketeer.manifest';
import { sprite as crossbowman } from './generated/crossbowman.manifest';
import { sprite as scout } from './generated/scout.manifest';
import { sprite as knight } from './generated/knight.manifest';
import { sprite as cuirassier } from './generated/cuirassier.manifest';
import { sprite as war_elephant } from './generated/war_elephant.manifest';
import { sprite as worker } from './generated/worker.manifest';
import { sprite as settler } from './generated/settler.manifest';
import { sprite as missionary } from './generated/missionary.manifest';
import { sprite as propagandist } from './generated/propagandist.manifest';
import { sprite as great_general } from './generated/great_general.manifest';
import { sprite as catapult } from './generated/catapult.manifest';
import { sprite as trebuchet } from './generated/trebuchet.manifest';
import { sprite as ballista } from './generated/ballista.manifest';
import { sprite as armored_car } from './generated/armored_car.manifest';
import { sprite as anti_tank_gun } from './generated/anti_tank_gun.manifest';
import { sprite as mobile_aa } from './generated/mobile_aa.manifest';
import { sprite as main_battle_tank } from './generated/main_battle_tank.manifest';
import { sprite as rocket_artillery } from './generated/rocket_artillery.manifest';
import { sprite as chariot } from './generated/chariot.manifest';
import { sprite as merchant_wagon } from './generated/merchant_wagon.manifest';
import { sprite as caravan } from './generated/caravan.manifest';
import { sprite as exosuit_infantry } from './generated/exosuit_infantry.manifest';
import { sprite as shadow_warden } from './generated/shadow_warden.manifest';
import { sprite as beast_handler } from './generated/beast_handler.manifest';
import { sprite as rogue_handler } from './generated/rogue_handler.manifest';
import { sprite as cyber_unit } from './generated/cyber_unit.manifest';
import { sprite as drone_controller } from './generated/drone_controller.manifest';
import { sprite as spy_scout } from './generated/spy_scout.manifest';
import { sprite as spy_informant } from './generated/spy_informant.manifest';
import { sprite as spy_agent } from './generated/spy_agent.manifest';
import { sprite as spy_operative } from './generated/spy_operative.manifest';
import { sprite as spy_intelligence_officer } from './generated/spy_intelligence_officer.manifest';
import { sprite as spy_station_chief } from './generated/spy_station_chief.manifest';
import { sprite as spy_hacker } from './generated/spy_hacker.manifest';
import { sprite as scout_hound } from './generated/scout_hound.manifest';
import { sprite as war_hound } from './generated/war_hound.manifest';
import { sprite as rogue_elephant } from './generated/rogue_elephant.manifest';
import { sprite as beast_wolf } from './generated/beast_wolf.manifest';
import { sprite as beast_boar } from './generated/beast_boar.manifest';
import { sprite as beast_basilisk } from './generated/beast_basilisk.manifest';
import { sprite as beast_dragon } from './generated/beast_dragon.manifest';
import { sprite as beast_roc } from './generated/beast_roc.manifest';
import { sprite as beast_hydra } from './generated/beast_hydra.manifest';
import { sprite as beast_sea_serpent } from './generated/beast_sea_serpent.manifest';
import { sprite as beast_wurm } from './generated/beast_wurm.manifest';
import { sprite as beast_stampede_herd } from './generated/beast_stampede_herd.manifest';
import { sprite as galley } from './generated/galley.manifest';
import { sprite as trireme } from './generated/trireme.manifest';
import { sprite as pirate_galley } from './generated/pirate_galley.manifest';
import { sprite as carrack } from './generated/carrack.manifest';
import { sprite as galleon } from './generated/galleon.manifest';
import { sprite as frigate } from './generated/frigate.manifest';
import { sprite as pirate_frigate } from './generated/pirate_frigate.manifest';
import { sprite as destroyer } from './generated/destroyer.manifest';
import { sprite as battleship } from './generated/battleship.manifest';
import { sprite as steamship } from './generated/steamship.manifest';
import { sprite as troop_transport } from './generated/troop_transport.manifest';
import { sprite as container_ship } from './generated/container_ship.manifest';
import { sprite as carrier } from './generated/carrier.manifest';
import { sprite as supercarrier } from './generated/supercarrier.manifest';
import { sprite as cargo_freighter } from './generated/cargo_freighter.manifest';
import { sprite as naval_trader } from './generated/naval_trader.manifest';
import { sprite as steamship_trader } from './generated/steamship_trader.manifest';
import { sprite as transport } from './generated/transport.manifest';
import { sprite as autonomous_frigate } from './generated/autonomous_frigate.manifest';
import { sprite as missile_submarine } from './generated/missile_submarine.manifest';
import { sprite as missile_cruiser } from './generated/missile_cruiser.manifest';
import { sprite as pirate_corsair } from './generated/pirate_corsair.manifest';
import { sprite as pirate_ironclad } from './generated/pirate_ironclad.manifest';
import { sprite as pirate_fast_attack_craft } from './generated/pirate_fast_attack_craft.manifest';
import { sprite as pirate_mothership } from './generated/pirate_mothership.manifest';
import { sprite as wwii_fighter } from './generated/wwii_fighter.manifest';
import { sprite as recon_aircraft } from './generated/recon_aircraft.manifest';
import { sprite as maritime_patrol_aircraft } from './generated/maritime_patrol_aircraft.manifest';
import { sprite as stealth_bomber } from './generated/stealth_bomber.manifest';
import { sprite as bomber } from './generated/bomber.manifest';
import { sprite as jet_fighter } from './generated/jet_fighter.manifest';
import { sprite as naval_strike_aircraft } from './generated/naval_strike_aircraft.manifest';
import { sprite as air_freighter } from './generated/air_freighter.manifest';
import { sprite as jet_freighter } from './generated/jet_freighter.manifest';
import { sprite as global_air_cargo } from './generated/global_air_cargo.manifest';
import { sprite as combat_drone } from './generated/combat_drone.manifest';
import { sprite as freight_convoy } from './generated/freight_convoy.manifest';
import { sprite as attack_helicopter } from './generated/attack_helicopter.manifest';
import { sprite as expedition } from './generated/expedition.manifest';

/**
 * Units drawn from PNG spritesheets instead of serialized SVG. This is the migration seam: a unit listed here is
 * rendered by the PNG player (DOM overlay and Canvas); every other unit keeps its SVG sprite. Moving a unit across is
 * one row here plus its generated manifest — and moving it back is deleting the row.
 *
 * Puppet units (`puppet.py`) are generated as `PngSpriteManifest` and converted once by `fromPuppetManifest`; strip units
 * (`strips.py export`) are generated as `PngUnitSprite` and listed directly.
 *
 * Recipe: scripts/sprite-puppet/README.md.
 */
const PUPPET_UNITS: Readonly<Record<string, PngSpriteManifest>> = {
  // Empty since #1627: every shipped unit is now a strip unit. The seam stays so a new puppet unit is still one row here.
};

/** Strip units: drawn strips exported by `strips.py export`, already in the player's shape. */
const STRIP_UNITS: readonly PngUnitSprite[] = [air_freighter, anti_tank_gun, archer, armored_car, artillery, attack_helicopter, autonomous_frigate, axeman, ballista, battleship, beast_basilisk, beast_boar, beast_dragon, beast_handler, beast_hydra, beast_roc, beast_sea_serpent, beast_stampede_herd, beast_wolf, beast_wurm, biplane, bomber, cannon, caravan, cargo_freighter, carrack, carrier, catapult, cavalry, chariot, combat_drone, container_ship, crossbowman, cuirassier, cyber_unit, destroyer, drone_controller, exosuit_infantry, expedition, freight_convoy, frigate, galleon, galley, global_air_cargo, great_general, grenadier, horseman, infantry, ironclad, jet_fighter, jet_freighter, knight, machine_gunner, main_battle_tank, marine, maritime_patrol_aircraft, mechanized_infantry, merchant_wagon, missile_cruiser, missile_submarine, missionary, mobile_aa, musketeer, naval_strike_aircraft, naval_trader, observation_balloon, paratrooper, pikeman, pirate_corsair, pirate_fast_attack_craft, pirate_frigate, pirate_galley, pirate_ironclad, pirate_mothership, pre_dreadnought, propagandist, recon_aircraft, rifleman, rocket_artillery, rogue_elephant, rogue_handler, scout, scout_hound, settler, shadow_warden, spearman, spy_agent, spy_hacker, spy_informant, spy_intelligence_officer, spy_operative, spy_scout, spy_station_chief, stealth_bomber, steamship, steamship_trader, submarine, supercarrier, swordsman, tank, transport, trebuchet, trireme, troop_transport, war_elephant, war_hound, warrior, worker, wwii_fighter];

const PNG_UNIT_SPRITES: Readonly<Record<string, PngUnitSprite>> = Object.fromEntries([
  ...Object.entries(PUPPET_UNITS).map(([id, manifest]) => [id, fromPuppetManifest(manifest)] as const),
  ...STRIP_UNITS.map(sprite => [sprite.id, sprite] as const),
]);

const PNG_UNIT_SPRITE_ALIASES: Readonly<Record<string, string>> = {
  pirate_brig: 'pirate_corsair',
  pirate_corvette: 'pirate_frigate',
  pirate_galleon: 'pirate_frigate',
  pirate_armored_raider: 'pirate_ironclad',
  pirate_missile_boat: 'pirate_fast_attack_craft',
  pirate_drone_carrier: 'pirate_mothership',
};

function resolvePngUnitId(unitType: string): string {
  return Object.prototype.hasOwnProperty.call(PNG_UNIT_SPRITE_ALIASES, unitType)
    ? (PNG_UNIT_SPRITE_ALIASES[unitType] ?? unitType)
    : unitType;
}

export function getPngUnitManifest(unitType: string): PngUnitSprite | null {
  const resolved = resolvePngUnitId(unitType);
  return Object.prototype.hasOwnProperty.call(PNG_UNIT_SPRITES, resolved)
    ? (PNG_UNIT_SPRITES[resolved] ?? null)
    : null;
}

export function isPngUnit(unitType: string): boolean {
  const resolved = resolvePngUnitId(unitType);
  return Object.prototype.hasOwnProperty.call(PNG_UNIT_SPRITES, resolved);
}

export function listPngUnitManifests(): readonly PngUnitSprite[] {
  return Object.values(PNG_UNIT_SPRITES);
}

/** True when this unit's sprite has its own death clip, so a dead unit is worth keeping on the map for a moment. */
export function hasPngDeathClip(unitType: string): boolean {
  // Match against the list, not a keyed lookup: `getPngUnitManifest('__proto__')` is truthy (a plain-object table).
  const resolved = resolvePngUnitId(unitType);
  return listPngUnitManifests().some(sprite => sprite.id === resolved && sprite.clips.death !== undefined);
}
