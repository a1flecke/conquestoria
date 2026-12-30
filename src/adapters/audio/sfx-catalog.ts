import type { UnitType } from '@/core/types/unit-type';
import type { CrisisToastCue, WonderLossToastCue } from '@/application/ports';
import type { TrackEntry } from './audio-catalog';

export type SfxClass =
  | 'attack-swing' | 'attack-impact' | 'death'
  | 'ranged-loose' | 'ranged-impact'
  | 'siege-fire' | 'siege-impact';

// Mirrors UnitMotionStyle in src/adapters/renderer/sprites/sprite-catalog.ts — keep in sync.
export type LocomotionClass = 'humanoid' | 'animal' | 'naval' | 'air';
export type PirateUnitType = Extract<UnitType, `pirate_${string}`>;

function real(id: string, file: string, loopEnd: number, key = 'impact'): TrackEntry {
  return { id, file, bpm: 0, key, loop: { loopStart: 0, loopEnd } };
}

// Movement SFX — one per locomotion class, triggered per hex entered during movement (MR2).
export const MOVEMENT_SFX: Record<LocomotionClass, TrackEntry> = {
  humanoid: real('sfx-humanoid-move-step', 'audio/sfx/humanoid-move-step.ogg', 0.778, 'movement'),
  animal:   real('sfx-animal-move-step',   'audio/sfx/animal-move-step.ogg',   0.274, 'movement'),
  naval:    real('sfx-naval-move-step',    'audio/sfx/naval-move-step.ogg',    0.266, 'movement'),
  // #612: engine-free fluttering airflow (scripts/generate-unit-sfx.sh) for balloons and as the fallback for an
  // unmapped aircraft; replaces the humanoid-footstep placeholder. Engines have their own cues: AIR_MOVEMENT_SFX.
  air:      real('sfx-air-move-step',      'audio/sfx/air-move-step.ogg',      1.20, 'movement'),
};

// #612: aircraft do not all sound alike, and they are heard once per move (see SfxDirector), so each cue is a
// sustained ~1.3 s swell with soft edges.
// Aircraft do not all sound alike. Every unit whose locomotion class is 'air' must name how it flies
// (enforced by tests/adapters/audio/sfx-coverage.test.ts); MOVEMENT_SFX.air stays as the engine-free fallback.
export type AirPropulsion = 'lighter-than-air' | 'propeller' | 'jet' | 'rotor' | 'drone';
export const AIR_MOVEMENT_SFX: Record<AirPropulsion, TrackEntry> = {
  'lighter-than-air': MOVEMENT_SFX.air,
  propeller: real('sfx-air-move-prop', 'audio/sfx/air-move-prop.ogg', 1.30, 'movement'),
  jet:       real('sfx-air-move-jet',  'audio/sfx/air-move-jet.ogg',  1.40, 'movement'),
  rotor:     real('sfx-air-move-rotor', 'audio/sfx/air-move-rotor.ogg', 1.30, 'movement'),
  drone:     real('sfx-air-move-drone', 'audio/sfx/air-move-drone.ogg', 1.30, 'movement'),
};
export const AIR_PROPULSION: Partial<Record<UnitType, AirPropulsion>> = {
  observation_balloon: 'lighter-than-air',
  biplane: 'propeller',
  wwii_fighter: 'propeller',
  air_freighter: 'propeller',
  recon_aircraft: 'jet',
  jet_fighter: 'jet',
  bomber: 'jet',
  stealth_bomber: 'jet',
  naval_strike_aircraft: 'jet',
  maritime_patrol_aircraft: 'jet',
  jet_freighter: 'jet',
  global_air_cargo: 'jet',
  attack_helicopter: 'rotor',
  combat_drone: 'drone',
};

const PIRATE_CORSAIR_MOVEMENT_SFX = real('sfx-pirate-corsair-movement', 'audio/sfx/pirates/corsair-movement.ogg', 0.60, 'movement');
const PIRATE_FRIGATE_MOVEMENT_SFX = real('sfx-pirate-frigate-movement', 'audio/sfx/pirates/frigate-movement.ogg', 0.60, 'movement');
const PIRATE_IRONCLAD_MOVEMENT_SFX = real('sfx-pirate-ironclad-movement', 'audio/sfx/pirates/ironclad-movement.ogg', 0.60, 'movement');
const PIRATE_FAST_ATTACK_MOVEMENT_SFX = real('sfx-pirate-fast-attack-craft-movement', 'audio/sfx/pirates/fast-attack-craft-movement.ogg', 0.60, 'movement');
const PIRATE_MOTHERSHIP_MOVEMENT_SFX = real('sfx-pirate-mothership-movement', 'audio/sfx/pirates/mothership-movement.ogg', 0.60, 'movement');

export const PIRATE_MOVEMENT_SFX: Record<PirateUnitType, TrackEntry> = {
  pirate_galley: real('sfx-pirate-galley-movement', 'audio/sfx/pirates/galley-movement.ogg', 0.60, 'movement'),
  pirate_corsair: PIRATE_CORSAIR_MOVEMENT_SFX,
  pirate_brig: PIRATE_CORSAIR_MOVEMENT_SFX,
  pirate_frigate: PIRATE_FRIGATE_MOVEMENT_SFX,
  pirate_corvette: PIRATE_FRIGATE_MOVEMENT_SFX,
  pirate_galleon: PIRATE_FRIGATE_MOVEMENT_SFX,
  pirate_ironclad: PIRATE_IRONCLAD_MOVEMENT_SFX,
  pirate_armored_raider: PIRATE_IRONCLAD_MOVEMENT_SFX,
  pirate_fast_attack_craft: PIRATE_FAST_ATTACK_MOVEMENT_SFX,
  pirate_mothership: PIRATE_MOTHERSHIP_MOVEMENT_SFX,
  pirate_missile_boat: PIRATE_FAST_ATTACK_MOVEMENT_SFX,
  pirate_drone_carrier: PIRATE_MOTHERSHIP_MOVEMENT_SFX,
};

export const PIRATE_HEADQUARTERS_SFX = {
  ambience: real('sfx-pirate-enclave-ambience', 'audio/sfx/pirates/enclave-ambience.ogg', 8.00, 'ambience'),
  defense: real('sfx-pirate-enclave-defense', 'audio/sfx/pirates/enclave-defense.ogg', 0.80),
  collapse: real('sfx-pirate-enclave-collapse', 'audio/sfx/pirates/enclave-collapse.ogg', 1.40, 'death'),
} as const;

export const PIRATE_STRATEGIC_SFX = {
  sighting: real('stinger-pirate-sighting', 'audio/stinger/pirates/sighting.ogg', 1.20, 'stinger'),
  raid: real('stinger-pirate-raid', 'audio/stinger/pirates/raid.ogg', 1.20, 'stinger'),
  blockade: real('stinger-pirate-blockade', 'audio/stinger/pirates/blockade.ogg', 1.20, 'stinger'),
  tribute: real('stinger-pirate-tribute', 'audio/stinger/pirates/tribute.ogg', 1.20, 'stinger'),
  'contract-accepted': real('stinger-pirate-contract-accepted', 'audio/stinger/pirates/contract-accepted.ogg', 1.20, 'stinger'),
  'contract-exposed': real('stinger-pirate-contract-exposed', 'audio/stinger/pirates/contract-exposed.ogg', 1.20, 'stinger'),
  siege: real('stinger-pirate-siege', 'audio/stinger/pirates/siege.ogg', 1.20, 'stinger'),
  'city-razed': real('stinger-pirate-city-razed', 'audio/stinger/pirates/city-razed.ogg', 1.20, 'stinger'),
} as const;

// #594 MR7: bespoke religion/famine stingers replacing MR3-6's placeholder/reused
// sounds. Generated via scripts/generate-religion-sfx.sh, same real()/lavfi-layering
// pattern as PIRATE_STRATEGIC_SFX above.
export const RELIGION_SFX = {
  founded: real('stinger-religion-founded', 'audio/stinger/religion/founded.ogg', 1.60, 'stinger'),
  'city-converted': real('stinger-religion-city-converted', 'audio/stinger/religion/city-converted.ogg', 1.10, 'stinger'),
  preach: real('stinger-religion-preach', 'audio/stinger/religion/preach.ogg', 0.90, 'stinger'),
  'loyalty-warning': real('stinger-religion-loyalty-warning', 'audio/stinger/religion/loyalty-warning.ogg', 1.00, 'stinger'),
  'city-defected': real('stinger-religion-city-defected', 'audio/stinger/religion/city-defected.ogg', 1.30, 'stinger'),
} as const;

export const FAMINE_SFX = {
  onset: real('stinger-famine-onset', 'audio/stinger/famine/onset.ogg', 1.20, 'stinger'),
  resolved: real('stinger-famine-resolved', 'audio/stinger/famine/resolved.ogg', 1.30, 'stinger'),
} as const;

// #616: original synthesis, played when the associated private toast is shown.
export const CRISIS_SFX = {
  'outbreak-onset': real('stinger-outbreak-onset', 'audio/stinger/crisis/outbreak-onset.ogg', 1.18, 'stinger'),
  'outbreak-resolved': real('stinger-outbreak-resolved', 'audio/stinger/crisis/outbreak-resolved.ogg', 1.34, 'stinger'),
  'catastrophe-onset': real('stinger-catastrophe-onset', 'audio/stinger/crisis/catastrophe-onset.ogg', 1.12, 'stinger'),
  'catastrophe-resolved': real('stinger-catastrophe-resolved', 'audio/stinger/crisis/catastrophe-resolved.ogg', 1.42, 'stinger'),
  'hunt-onset': real('stinger-hunt-onset', 'audio/stinger/crisis/hunt-onset.ogg', 1.28, 'stinger'),
  'hunt-resolved': real('stinger-hunt-resolved', 'audio/stinger/crisis/hunt-resolved.ogg', 1.19, 'stinger'),
} as const satisfies Record<CrisisToastCue, TrackEntry>;

export function isCrisisToastCue(cue: string): cue is CrisisToastCue {
  return Object.hasOwn(CRISIS_SFX, cue);
}

export const LOSS_SFX = {
  'city-lost': real('stinger-city-lost', 'audio/stinger/loss/city-lost.ogg', 1.08, 'stinger'),
  'wonder-lost': real('stinger-wonder-lost', 'audio/stinger/loss/wonder-lost.ogg', 1.38, 'stinger'),
  'near-defeat': real('stinger-near-defeat', 'audio/stinger/loss/near-defeat.ogg', 1.26, 'stinger'),
} as const satisfies Record<WonderLossToastCue | 'city-lost' | 'near-defeat', TrackEntry>;

export const NETWORK_STRATEGIC_SFX = {
  'constructive-resolution': real('stinger-network-constructive-resolution', 'audio/stinger/network/constructive-resolution.ogg', 0.72, 'stinger'),
  'hostile-warning': real('stinger-network-hostile-warning', 'audio/stinger/network/hostile-warning.ogg', 0.82, 'stinger'),
  'hostile-consequence': real('stinger-network-hostile-consequence', 'audio/stinger/network/hostile-consequence.ogg', 0.76, 'stinger'),
  surge: real('stinger-network-surge', 'audio/stinger/network/surge.ogg', 0.70, 'stinger'),
  recovery: real('stinger-network-recovery', 'audio/stinger/network/recovery.ogg', 0.78, 'stinger'),
} as const;

// #657: pillage and unit-capture outcome cues. Deliberately distinct from any
// unit's death/bombardment entry — a captured unit must never sound destroyed.
// All files are Kenney CC0 derivatives (src/adapters/audio/combat-outcome-audio-sources.ts);
// generated by scripts/generate-combat-outcome-sfx.sh.
export const COMBAT_OUTCOME_SFX = {
  'pillage-improvement': real('stinger-combat-pillage', 'audio/stinger/combat/pillage.ogg', 0.70, 'stinger'),
  'pillage-road': real('stinger-combat-pillage-road', 'audio/stinger/combat/pillage-road.ogg', 0.45, 'stinger'),
  'capture-civilian': real('stinger-combat-capture-civilian', 'audio/stinger/combat/capture-civilian.ogg', 0.60, 'stinger'),
  'capture-naval-boarding': real('stinger-combat-capture-naval-boarding', 'audio/stinger/combat/capture-naval-boarding.ogg', 0.90, 'stinger'),
  'capture-naval-modern': real('stinger-combat-capture-naval-modern', 'audio/stinger/combat/capture-naval-modern.ogg', 0.90, 'stinger'),
} as const;

// #889: Great General command cues, one per ability plus one for the last command and retirement. Kenney CC0
// derivatives (src/adapters/audio/general-command-audio-sources.ts); generated by scripts/generate-general-command-sfx.sh.
export const GENERAL_COMMAND_SFX = {
  rally: real('stinger-general-rally', 'audio/stinger/general/general-rally.ogg', 1.05, 'stinger'),
  seize: real('stinger-general-seize', 'audio/stinger/general/general-seize.ogg', 0.55, 'stinger'),
  'last-stand': real('stinger-general-last-stand', 'audio/stinger/general/general-last-stand.ogg', 0.95, 'stinger'),
  'final-command': real('stinger-general-final-command', 'audio/stinger/general/general-final-command.ogg', 1.7, 'stinger'),
  // #939: the Siegemaster's Breach the Walls.
  breach: real('stinger-general-breach', 'audio/stinger/general/general-breach.ogg', 1.1, 'stinger'),
} as const;

const HORSEMAN_SFX = {
  'attack-swing':  real('sfx-horseman-attack-swing',  'audio/sfx/horseman-attack-swing.ogg',  0.649),
  'attack-impact': real('sfx-horseman-attack-impact', 'audio/sfx/horseman-attack-impact.ogg', 0.119),
  death:           real('sfx-horseman-death',          'audio/sfx/horseman-death.ogg',          0.501, 'death'),
};

const SPY_OPERATIVE_SFX = {
  death: real('sfx-spy_operative-death', 'audio/sfx/spy_operative-death.ogg', 0.530, 'death'),
};

const WAR_HOUND_SFX = {
  'attack-swing':  real('sfx-war_hound-attack-swing',  'audio/sfx/war_hound-attack-swing.ogg',  0.474),
  'attack-impact': real('sfx-war_hound-attack-impact', 'audio/sfx/war_hound-attack-impact.ogg', 0.536),
  death:           real('sfx-war_hound-death',          'audio/sfx/war_hound-death.ogg',          0.572, 'death'),
};

const KNIGHT_SFX = {
  'attack-swing':  real('sfx-knight-attack-swing',  'audio/sfx/knight-attack-swing.ogg',  0.457),
  'attack-impact': real('sfx-knight-attack-impact', 'audio/sfx/knight-attack-impact.ogg', 0.494),
  death:           real('sfx-knight-death',          'audio/sfx/knight-death.ogg',          0.530, 'death'),
};

const MUSKETEER_SFX = {
  'attack-swing':  real('sfx-musketeer-attack-swing',  'audio/sfx/musketeer-attack-swing.ogg',  0.164),
  'attack-impact': real('sfx-musketeer-attack-impact', 'audio/sfx/musketeer-attack-impact.ogg', 0.937),
  death:           real('sfx-musketeer-death',          'audio/sfx/musketeer-death.ogg',          0.572, 'death'),
};

const EXOSUIT_INFANTRY_SFX = {
  'ranged-loose': real('sfx-exosuit-infantry-fire', 'audio/sfx/exosuit-fire.ogg', 0.48),
  'ranged-impact': real('sfx-exosuit-infantry-impact', 'audio/sfx/exosuit-impact.ogg', 0.42),
  death: real('sfx-exosuit-infantry-death', 'audio/sfx/exosuit-death.ogg', 0.64, 'death'),
};

// Shared naval cannon fallback for capital ships until their bespoke battle audio lands.
const NAVAL_CANNON_SFX = {
  'attack-swing':  real('sfx-trireme-attack-swing',  'audio/sfx/trireme-attack-swing.ogg',  0.313),
  'attack-impact': real('sfx-trireme-attack-impact', 'audio/sfx/trireme-attack-impact.ogg', 0.779),
  death:           real('sfx-trireme-death',          'audio/sfx/trireme-death.ogg',          0.313, 'death'),
};

// Shared Catapult fallback; the heavy-siege audio batch owns bespoke Trebuchet SFX (#684).
const CATAPULT_SFX = {
  'siege-fire':   real('sfx-catapult-siege-fire',   'audio/sfx/catapult-siege-fire.ogg',   0.869),
  'siege-impact': real('sfx-catapult-siege-impact', 'audio/sfx/catapult-siege-impact.ogg', 0.805),
  death:          real('sfx-catapult-death',         'audio/sfx/catapult-death.ogg',         0.779, 'death'),
};

// ── #612 shared families ─────────────────────────────────────────────────────────────────
// Cues come from scripts/generate-unit-sfx.sh: either synthetic or derived from CC0 recordings
// (see AUDIO-CREDITS.md and docs/audio/unit-sfx-manifest.md). Units that deliberately sound alike
// point at the SAME entry object — the duplicate-id/file checks in allSfxEntries() then see one
// entry — and tests/adapters/audio/helpers/sfx-coverage-policy.ts requires every shared file to belong to a
// named INTENTIONAL_SFX_FAMILIES entry. Bespoke per-unit batches (#425 #426 #427 #714 #715 #716
// #717) replace one unit's mapping; they never need to touch a family a sibling still uses.
const RIFLE_BOLT = real('sfx-rifle-bolt', 'audio/sfx/rifle-bolt.ogg', 0.60);
const RIFLE_SEMI = real('sfx-rifle-semi', 'audio/sfx/rifle-semi.ogg', 0.50);
const MACHINE_GUN_BURST = real('sfx-machine-gun-burst', 'audio/sfx/machine-gun-burst.ogg', 0.72);
const AUTOCANNON_BURST = real('sfx-autocannon-burst', 'audio/sfx/autocannon-burst.ogg', 0.55);
const GRENADE_LAUNCH = real('sfx-grenade-launch', 'audio/sfx/grenade-launch.ogg', 0.60);
const CANNON_FIRE = real('sfx-cannon-fire', 'audio/sfx/cannon-fire.ogg', 1.00);
const FIELD_GUN_FIRE = real('sfx-field-gun-fire', 'audio/sfx/field-gun-fire.ogg', 1.10);
const NAVAL_GUN_FIRE = real('sfx-naval-gun-fire', 'audio/sfx/naval-gun-fire.ogg', 1.30);
const TANK_GUN_FIRE = real('sfx-tank-gun-fire', 'audio/sfx/tank-gun-fire.ogg', 0.70);
const ROCKET_LAUNCH = real('sfx-rocket-launch', 'audio/sfx/rocket-launch.ogg', 1.00);
const TORPEDO_LAUNCH = real('sfx-torpedo-launch', 'audio/sfx/torpedo-launch.ogg', 1.40);
const SHELL_BLAST = real('sfx-shell-blast', 'audio/sfx/shell-blast.ogg', 0.80);
const HEAVY_BLAST = real('sfx-heavy-blast', 'audio/sfx/heavy-blast.ogg', 1.30);
const AIRCRAFT_HIT = real('sfx-aircraft-hit', 'audio/sfx/aircraft-hit.ogg', 0.30);
const INFANTRY_HIT = real('sfx-infantry-hit', 'audio/sfx/infantry-hit.ogg', 0.27);
const BOMB_BLAST = real('sfx-bomb-blast', 'audio/sfx/bomb-blast.ogg', 1.20);
const SOLDIER_DEFEAT = real('sfx-soldier-defeat', 'audio/sfx/soldier-defeat.ogg', 0.79, 'death');
const CIVILIAN_DEFEAT = real('sfx-civilian-defeat', 'audio/sfx/civilian-defeat.ogg', 0.50, 'death');
const CANNON_WRECK = real('sfx-cannon-wreck', 'audio/sfx/cannon-wreck.ogg', 0.80, 'death');
const VEHICLE_DESTROYED = real('sfx-vehicle-destroyed', 'audio/sfx/vehicle-destroyed.ogg', 1.20, 'death');
const AIRCRAFT_CRASH = real('sfx-aircraft-crash', 'audio/sfx/aircraft-crash.ogg', 1.40, 'death');
const BALLOON_BURST = real('sfx-balloon-burst', 'audio/sfx/balloon-burst.ogg', 0.80, 'death');
const HULL_WOOD = real('sfx-hull-wood', 'audio/sfx/hull-wood.ogg', 1.20, 'death');
const HULL_IRON = real('sfx-hull-iron', 'audio/sfx/hull-iron.ogg', 1.40, 'death');
const HULL_MODERN = real('sfx-hull-modern', 'audio/sfx/hull-modern.ogg', 1.30, 'death');

// Reading the table below: SfxDirector plays the ATTACKER's attack voice and the DEFENDER's own hit cue
// (attack-impact ?? ranged-impact ?? siege-impact), so a unit's impact entry is "the sound of this unit
// being hit", not "the sound of its weapon landing". Aircraft therefore take a metal strike and
// submarines an underwater blast, whatever they carry.
// Unit SFX — keyed by UnitType, then by SfxClass. Non-combat units have death only.
const PIRATE_CORSAIR_COMBAT_SFX = {
  'attack-swing': real('sfx-pirate-corsair-fire', 'audio/sfx/pirates/corsair-fire.ogg', 0.70),
  'attack-impact': real('sfx-pirate-corsair-impact', 'audio/sfx/pirates/corsair-impact.ogg', 0.55),
  death: real('sfx-pirate-corsair-death', 'audio/sfx/pirates/corsair-death.ogg', 1.10, 'death'),
};
const PIRATE_FRIGATE_COMBAT_SFX = {
  'attack-swing': real('sfx-pirate-frigate-fire', 'audio/sfx/pirates/frigate-fire.ogg', 0.70),
  'attack-impact': real('sfx-pirate-frigate-impact', 'audio/sfx/pirates/frigate-impact.ogg', 0.55),
  death: real('sfx-pirate-frigate-death', 'audio/sfx/pirates/frigate-death.ogg', 1.10, 'death'),
};
const PIRATE_IRONCLAD_COMBAT_SFX = {
  'attack-swing': real('sfx-pirate-ironclad-fire', 'audio/sfx/pirates/ironclad-fire.ogg', 0.70),
  'attack-impact': real('sfx-pirate-ironclad-impact', 'audio/sfx/pirates/ironclad-impact.ogg', 0.55),
  death: real('sfx-pirate-ironclad-death', 'audio/sfx/pirates/ironclad-death.ogg', 1.10, 'death'),
};
const PIRATE_FAST_ATTACK_COMBAT_SFX = {
  'attack-swing': real('sfx-pirate-fast-attack-craft-fire', 'audio/sfx/pirates/fast-attack-craft-fire.ogg', 0.70),
  'attack-impact': real('sfx-pirate-fast-attack-craft-impact', 'audio/sfx/pirates/fast-attack-craft-impact.ogg', 0.55),
  death: real('sfx-pirate-fast-attack-craft-death', 'audio/sfx/pirates/fast-attack-craft-death.ogg', 1.10, 'death'),
};
const PIRATE_MOTHERSHIP_COMBAT_SFX = {
  'attack-swing': real('sfx-pirate-mothership-fire', 'audio/sfx/pirates/mothership-fire.ogg', 0.70),
  'attack-impact': real('sfx-pirate-mothership-impact', 'audio/sfx/pirates/mothership-impact.ogg', 0.55),
  death: real('sfx-pirate-mothership-death', 'audio/sfx/pirates/mothership-death.ogg', 1.10, 'death'),
};

export const UNIT_SFX: Partial<Record<UnitType, Partial<Record<SfxClass, TrackEntry>>>> = {

  pirate_galley: {
    'attack-swing': real('sfx-pirate-galley-fire', 'audio/sfx/pirates/galley-fire.ogg', 0.70),
    'attack-impact': real('sfx-pirate-galley-impact', 'audio/sfx/pirates/galley-impact.ogg', 0.55),
    death: real('sfx-pirate-galley-death', 'audio/sfx/pirates/galley-death.ogg', 1.10, 'death'),
  },
  pirate_corsair: PIRATE_CORSAIR_COMBAT_SFX,
  pirate_brig: PIRATE_CORSAIR_COMBAT_SFX,
  pirate_frigate: PIRATE_FRIGATE_COMBAT_SFX,
  pirate_corvette: PIRATE_FRIGATE_COMBAT_SFX,
  pirate_galleon: PIRATE_FRIGATE_COMBAT_SFX,
  pirate_ironclad: PIRATE_IRONCLAD_COMBAT_SFX,
  pirate_armored_raider: PIRATE_IRONCLAD_COMBAT_SFX,
  pirate_fast_attack_craft: PIRATE_FAST_ATTACK_COMBAT_SFX,
  pirate_mothership: PIRATE_MOTHERSHIP_COMBAT_SFX,
  pirate_missile_boat: PIRATE_FAST_ATTACK_COMBAT_SFX,
  pirate_drone_carrier: PIRATE_MOTHERSHIP_COMBAT_SFX,

  // === Foot Melee (attack-swing, attack-impact, death) ===
  warrior: {
    'attack-swing':  real('sfx-warrior-attack-swing',  'audio/sfx/warrior-attack-swing.ogg',  0.431),
    'attack-impact': real('sfx-warrior-attack-impact', 'audio/sfx/warrior-attack-impact.ogg', 0.168),
    death:           real('sfx-warrior-death',          'audio/sfx/warrior-death.ogg',          0.118, 'death'),
  },
  axeman: {
    'attack-swing':  real('sfx-axeman-attack-swing',  'audio/sfx/axeman-attack-swing.ogg',  0.240),
    'attack-impact': real('sfx-axeman-attack-impact', 'audio/sfx/axeman-attack-impact.ogg', 0.313),
    death:           real('sfx-axeman-death',          'audio/sfx/axeman-death.ogg',          0.183, 'death'),
  },
  spearman: {
    'attack-swing':  real('sfx-spearman-attack-swing',  'audio/sfx/spearman-attack-swing.ogg',  0.376),
    'attack-impact': real('sfx-spearman-attack-impact', 'audio/sfx/spearman-attack-impact.ogg', 0.272),
    death:           real('sfx-spearman-death',          'audio/sfx/spearman-death.ogg',          0.135, 'death'),
  },
  swordsman: {
    'attack-swing':  real('sfx-swordsman-attack-swing',  'audio/sfx/swordsman-attack-swing.ogg',  0.143),
    'attack-impact': real('sfx-swordsman-attack-impact', 'audio/sfx/swordsman-attack-impact.ogg', 0.359),
    death:           real('sfx-swordsman-death',          'audio/sfx/swordsman-death.ogg',          0.530, 'death'),
  },
  pikeman: {
    'attack-swing':  real('sfx-pikeman-attack-swing',  'audio/sfx/pikeman-attack-swing.ogg',  0.252),
    'attack-impact': real('sfx-pikeman-attack-impact', 'audio/sfx/pikeman-attack-impact.ogg', 0.489),
    death:           real('sfx-pikeman-death',          'audio/sfx/pikeman-death.ogg',          0.140, 'death'),
  },
  musketeer: MUSKETEER_SFX,
  // === Foot Ranged (attack-swing, ranged-loose, ranged-impact, death) ===
  archer: {
    'attack-swing':  real('sfx-archer-attack-swing',  'audio/sfx/archer-attack-swing.ogg',  0.266),
    'ranged-loose':  real('sfx-archer-ranged-loose',  'audio/sfx/archer-ranged-loose.ogg',  0.266),
    'ranged-impact': real('sfx-archer-ranged-impact', 'audio/sfx/archer-ranged-impact.ogg', 0.118),
    death:           real('sfx-archer-death',          'audio/sfx/archer-death.ogg',          0.572, 'death'),
  },
  crossbowman: {
    'attack-swing':  real('sfx-crossbowman-attack-swing',  'audio/sfx/crossbowman-attack-swing.ogg',  0.333),
    'ranged-loose':  real('sfx-crossbowman-ranged-loose',  'audio/sfx/crossbowman-ranged-loose.ogg',  0.333),
    'ranged-impact': real('sfx-crossbowman-ranged-impact', 'audio/sfx/crossbowman-ranged-impact.ogg', 0.164),
    death:           real('sfx-crossbowman-death',          'audio/sfx/crossbowman-death.ogg',          0.544, 'death'),
  },

  // === Mounted (attack-swing, attack-impact, death) ===
  horseman: HORSEMAN_SFX,
  // Temporary mounted fallback for #672. Its bespoke audio arrives in #714.
  chariot: HORSEMAN_SFX,
  cavalry: {
    'attack-swing':  real('sfx-cavalry-attack-swing',  'audio/sfx/cavalry-attack-swing.ogg',  0.536),
    'attack-impact': real('sfx-cavalry-attack-impact', 'audio/sfx/cavalry-attack-impact.ogg', 0.352),
    death:           real('sfx-cavalry-death',          'audio/sfx/cavalry-death.ogg',          0.147, 'death'),
  },
  // Temporary Knight cues; #715 owns Armored Car's bespoke vehicle audio.
  armored_car: KNIGHT_SFX,
  knight: KNIGHT_SFX,
  // Temporary Knight cues; #714 owns Cuirassier's bespoke mounted audio.
  cuirassier: KNIGHT_SFX,

  // === Naval (attack-swing, attack-impact, death) ===
  galley: {
    'attack-swing':  real('sfx-galley-attack-swing',  'audio/sfx/galley-attack-swing.ogg',  0.313),
    'attack-impact': real('sfx-galley-attack-impact', 'audio/sfx/galley-attack-impact.ogg', 0.779),
    death:           real('sfx-galley-death',          'audio/sfx/galley-death.ogg',          0.313, 'death'),
  },
  trireme: NAVAL_CANNON_SFX,
  battleship: {
    'attack-swing': NAVAL_CANNON_SFX['attack-swing'],
    'attack-impact': NAVAL_CANNON_SFX['attack-impact'],
    'ranged-loose': NAVAL_CANNON_SFX['attack-swing'],
    'ranged-impact': NAVAL_CANNON_SFX['attack-impact'],
    death: NAVAL_CANNON_SFX.death,
  },
  missile_cruiser: {
    'attack-swing': NAVAL_CANNON_SFX['attack-swing'], 'attack-impact': NAVAL_CANNON_SFX['attack-impact'],
    'ranged-loose': NAVAL_CANNON_SFX['attack-swing'], 'ranged-impact': NAVAL_CANNON_SFX['attack-impact'], death: NAVAL_CANNON_SFX.death,
  },

  // === Siege (siege-fire, siege-impact, death) ===
  catapult: CATAPULT_SFX,
  // Temporary Catapult audio fallback; the heavy-siege audio batch owns bespoke Trebuchet SFX.
  trebuchet: CATAPULT_SFX,
  ballista: {
    'siege-fire':   real('sfx-ballista-siege-fire',   'audio/sfx/ballista-siege-fire.ogg',   0.333),
    'siege-impact': real('sfx-ballista-siege-impact', 'audio/sfx/ballista-siege-impact.ogg', 0.992),
    death:          real('sfx-ballista-death',         'audio/sfx/ballista-death.ogg',         0.779, 'death'),
  },

  // === Special Combat (attack-swing, attack-impact, death) ===
  shadow_warden: {
    'attack-swing':  real('sfx-shadow_warden-attack-swing',  'audio/sfx/shadow_warden-attack-swing.ogg',  0.600),
    'attack-impact': real('sfx-shadow_warden-attack-impact', 'audio/sfx/shadow_warden-attack-impact.ogg', 0.236),
    death:           real('sfx-shadow_warden-death',          'audio/sfx/shadow_warden-death.ogg',          0.118, 'death'),
  },
  scout_hound: {
    'attack-swing':  real('sfx-scout_hound-attack-swing',  'audio/sfx/scout_hound-attack-swing.ogg',  0.541),
    'attack-impact': real('sfx-scout_hound-attack-impact', 'audio/sfx/scout_hound-attack-impact.ogg', 0.183),
    death:           real('sfx-scout_hound-death',          'audio/sfx/scout_hound-death.ogg',          0.135, 'death'),
  },
  war_hound: WAR_HOUND_SFX,
  // Temporary War Hound cues; #714 owns Beast Handler's bespoke audio.
  beast_handler: WAR_HOUND_SFX,
  // Temporary beast-combat cues; #714 owns War Elephant's bespoke audio.
  war_elephant: WAR_HOUND_SFX,
  beast_stampede_herd: WAR_HOUND_SFX,
  // Temporary Host cues; #719 owns dedicated command and elephant audio.
  rogue_handler: WAR_HOUND_SFX,
  rogue_elephant: WAR_HOUND_SFX,

  // === Non-Combat (death only) ===
  settler:    { death: real('sfx-settler-death',    'audio/sfx/settler-death.ogg',    0.118, 'death') },
  // #612: #594 owns missionary preaching; #889 owns richer General audio.
  missionary: { death: CIVILIAN_DEFEAT },
  great_general: { death: CIVILIAN_DEFEAT },
  worker:     { death: real('sfx-worker-death',     'audio/sfx/worker-death.ogg',     0.183, 'death') },
  caravan:    { death: real('sfx-caravan-death',    'audio/sfx/caravan-death.ogg',    0.135, 'death') },
  // Trade Routes Overhaul (#553 MR2/4) — Land trade line successors to Caravan
  merchant_wagon: { death: real('sfx-merchant_wagon-death', 'audio/sfx/merchant_wagon-death.ogg', 0.200, 'death') },
  freight_convoy: { death: real('sfx-freight_convoy-death', 'audio/sfx/freight_convoy-death.ogg', 0.260, 'death') },
  scout:      { death: real('sfx-scout-death',      'audio/sfx/scout-death.ogg',      0.140, 'death') },
  expedition: { death: real('sfx-expedition-death', 'audio/sfx/expedition-death.ogg', 0.147, 'death') },
  transport:       { death: real('sfx-transport-death',       'audio/sfx/transport-death.ogg',       0.266, 'death') },
  carrack:         { death: real('sfx-carrack-death',         'audio/sfx/carrack-death.ogg',         0.800, 'death') },
  galleon:         { death: real('sfx-galleon-death',         'audio/sfx/galleon-death.ogg',         0.900, 'death') },
  steamship:       { death: real('sfx-steamship-death',       'audio/sfx/steamship-death.ogg',       0.750, 'death') },
  troop_transport: { death: real('sfx-troop_transport-death', 'audio/sfx/troop_transport-death.ogg', 0.800, 'death') },
  // Trade Routes Overhaul (#553 MR1/4) — Naval Trader line
  naval_trader:     { death: real('sfx-naval_trader-death',     'audio/sfx/naval_trader-death.ogg',     0.850, 'death') },
  steamship_trader: { death: real('sfx-steamship_trader-death', 'audio/sfx/steamship_trader-death.ogg', 0.900, 'death') },
  cargo_freighter:  { death: real('sfx-cargo_freighter-death',  'audio/sfx/cargo_freighter-death.ogg',  0.950, 'death') },
  container_ship:   { death: real('sfx-container_ship-death',   'audio/sfx/container_ship-death.ogg',   1.000, 'death') },
  // Trade Routes Overhaul (#553 MR3/4) — Air trade line
  air_freighter:    { death: real('sfx-air_freighter-death',    'audio/sfx/air_freighter-death.ogg',    0.500, 'death') },
  jet_freighter:    { death: real('sfx-jet_freighter-death',    'audio/sfx/jet_freighter-death.ogg',    0.550, 'death') },
  global_air_cargo: { death: real('sfx-global_air_cargo-death', 'audio/sfx/global_air_cargo-death.ogg', 0.600, 'death') },

  // === Spy Types (death only — spies are dispatched, never attack directly) ===
  spy_scout:     { death: real('sfx-spy_scout-death',     'audio/sfx/spy_scout-death.ogg',     0.600, 'death') },
  spy_informant: { death: real('sfx-spy_informant-death', 'audio/sfx/spy_informant-death.ogg', 0.572, 'death') },
  spy_agent:     { death: real('sfx-spy_agent-death',     'audio/sfx/spy_agent-death.ogg',     0.569, 'death') },
  spy_operative: SPY_OPERATIVE_SFX,
  // Temporary reuse of the Operative death cue pending bespoke audio — follow-up issue TBD at
  // implementation time (open a new issue and replace this comment with its number). Reuses the
  // same object reference (not a fresh real() call with matching strings) so allSfxEntries()'s
  // duplicate-id/duplicate-file checks see one shared entry, not two colliding ones.
  spy_intelligence_officer: SPY_OPERATIVE_SFX,
  // Temporary reuse of the Operative death cue pending bespoke audio — same follow-up as
  // spy_intelligence_officer's own temporary reuse comment above.
  spy_station_chief: SPY_OPERATIVE_SFX,
  spy_hacker:    { death: real('sfx-spy_hacker-death',    'audio/sfx/spy_hacker-death.ogg',    0.183, 'death') },

  // === Legendary Beasts — synthesized roars (ffmpeg lavfi, see AUDIO-CREDITS.md) ===
  // attack-swing = the beast's own roar when it attacks; death = death cry.
  // No attack-impact: the sfx-director falls through silently when a beast is hit (the attacker's swing already sounds).
  beast_boar: {
    'attack-swing': real('sfx-beast_boar-attack', 'audio/sfx/beast-boar-attack.ogg', 0.500),
    death:          real('sfx-beast_boar-death',  'audio/sfx/beast-boar-death.ogg',  1.375, 'death'),
  },
  beast_wolf: {
    'attack-swing': real('sfx-beast_wolf-attack', 'audio/sfx/beast-wolf-attack.ogg', 0.700),
    death:          real('sfx-beast_wolf-death',  'audio/sfx/beast-wolf-death.ogg',  1.750, 'death'),
  },
  beast_basilisk: {
    'attack-swing': real('sfx-beast_basilisk-attack', 'audio/sfx/beast-basilisk-attack.ogg', 0.600),
    death:          real('sfx-beast_basilisk-death',  'audio/sfx/beast-basilisk-death.ogg',  1.250, 'death'),
  },
  beast_sea_serpent: {
    'attack-swing': real('sfx-beast_sea_serpent-attack', 'audio/sfx/beast-sea_serpent-attack.ogg', 0.960),
    death:          real('sfx-beast_sea_serpent-death',  'audio/sfx/beast-sea_serpent-death.ogg',  2.060, 'death'),
  },
  beast_wurm: {
    'attack-swing': real('sfx-beast_wurm-attack', 'audio/sfx/beast-wurm-attack.ogg', 0.800),
    death:          real('sfx-beast_wurm-death',  'audio/sfx/beast-wurm-death.ogg',  1.625, 'death'),
  },
  beast_roc: {
    'attack-swing': real('sfx-beast_roc-attack', 'audio/sfx/beast-roc-attack.ogg', 0.600),
    death:          real('sfx-beast_roc-death',  'audio/sfx/beast-roc-death.ogg',  1.500, 'death'),
  },
  beast_hydra: {
    'attack-swing': real('sfx-beast_hydra-attack', 'audio/sfx/beast-hydra-attack.ogg', 0.700),
    death:          real('sfx-beast_hydra-death',  'audio/sfx/beast-hydra-death.ogg',  1.750, 'death'),
  },
  beast_dragon: {
    'attack-swing': real('sfx-beast_dragon-attack', 'audio/sfx/beast-dragon-attack.ogg', 1.090),
    death:          real('sfx-beast_dragon-death',  'audio/sfx/beast-dragon-death.ogg',  2.590, 'death'),
  },

  // === #612: gunpowder, industrial and modern units — families above ===
  // Black-powder and early field artillery (bombard: siege-fire / siege-impact).
  cannon: { 'siege-fire': CANNON_FIRE, 'siege-impact': SHELL_BLAST, death: CANNON_WRECK },
  artillery: { 'siege-fire': FIELD_GUN_FIRE, 'siege-impact': SHELL_BLAST, death: VEHICLE_DESTROYED },
  rocket_artillery: { 'siege-fire': ROCKET_LAUNCH, 'siege-impact': SHELL_BLAST, death: VEHICLE_DESTROYED },
  grenadier: { 'siege-fire': GRENADE_LAUNCH, 'siege-impact': SHELL_BLAST, death: SOLDIER_DEFEAT },
  // Rifle-era infantry: a sharp strike plus a real male grunt when hit, a cry when defeated. Marine's profile is
  // melee (class attack-swing), but it fights with a rifle.
  marine: { 'attack-swing': RIFLE_SEMI, 'attack-impact': INFANTRY_HIT, death: SOLDIER_DEFEAT },
  rifleman: { 'ranged-loose': RIFLE_BOLT, 'ranged-impact': INFANTRY_HIT, death: SOLDIER_DEFEAT },
  infantry: { 'ranged-loose': RIFLE_SEMI, 'ranged-impact': INFANTRY_HIT, death: SOLDIER_DEFEAT },
  paratrooper: { 'ranged-loose': RIFLE_SEMI, 'ranged-impact': INFANTRY_HIT, death: SOLDIER_DEFEAT },
  machine_gunner: { 'ranged-loose': MACHINE_GUN_BURST, 'ranged-impact': INFANTRY_HIT, death: SOLDIER_DEFEAT },
  // Armour and anti-armour: direct-fire gun. #715 owns the bespoke vehicle batch.
  tank: { 'ranged-loose': TANK_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: VEHICLE_DESTROYED },
  main_battle_tank: { 'ranged-loose': TANK_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: VEHICLE_DESTROYED },
  anti_tank_gun: { 'ranged-loose': TANK_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: VEHICLE_DESTROYED },
  // Surface warships. Battleship / Missile Cruiser keep their documented fallback (#717).
  frigate: { 'ranged-loose': CANNON_FIRE, 'ranged-impact': SHELL_BLAST, death: HULL_WOOD },
  ironclad: { 'ranged-loose': NAVAL_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: HULL_IRON },
  pre_dreadnought: { 'ranged-loose': NAVAL_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: HULL_IRON },
  destroyer: { 'ranged-loose': NAVAL_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: HULL_MODERN },
  // Carriers fight with ship guns; their aircraft carry the air-combat cues.
  carrier: { 'ranged-loose': NAVAL_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: HULL_MODERN },
  supercarrier: { 'ranged-loose': NAVAL_GUN_FIRE, 'ranged-impact': SHELL_BLAST, death: HULL_MODERN },
  submarine: { 'ranged-loose': TORPEDO_LAUNCH, 'ranged-impact': HEAVY_BLAST, death: HULL_MODERN },
  missile_submarine: { 'ranged-loose': ROCKET_LAUNCH, 'ranged-impact': HEAVY_BLAST, death: HULL_MODERN },
  // Aircraft. Recon and Maritime Patrol are unarmed (defeat only); a balloon has no engine to crash.
  // Bomber's attack voice is the sound of its bombs landing (a real explosion).
  observation_balloon: { death: BALLOON_BURST },
  biplane: { 'ranged-loose': MACHINE_GUN_BURST, 'ranged-impact': AIRCRAFT_HIT, death: AIRCRAFT_CRASH },
  wwii_fighter: { 'ranged-loose': MACHINE_GUN_BURST, 'ranged-impact': AIRCRAFT_HIT, death: AIRCRAFT_CRASH },
  jet_fighter: { 'ranged-loose': AUTOCANNON_BURST, 'ranged-impact': AIRCRAFT_HIT, death: AIRCRAFT_CRASH },
  attack_helicopter: { 'ranged-loose': AUTOCANNON_BURST, 'ranged-impact': AIRCRAFT_HIT, death: AIRCRAFT_CRASH },
  bomber: { 'ranged-loose': BOMB_BLAST, 'ranged-impact': AIRCRAFT_HIT, death: AIRCRAFT_CRASH },
  naval_strike_aircraft: { 'ranged-loose': ROCKET_LAUNCH, 'ranged-impact': AIRCRAFT_HIT, death: AIRCRAFT_CRASH },
  recon_aircraft: { death: AIRCRAFT_CRASH },
  maritime_patrol_aircraft: { death: AIRCRAFT_CRASH },

  // === Era 12 units ===
  cyber_unit: {
    death: real('sfx-cyber_unit-death', 'audio/sfx/cyber-unit-death.ogg', 0.569, 'death'),
  },
  stealth_bomber: {
    'ranged-loose':  real('sfx-stealth_bomber-ranged-loose',  'audio/sfx/stealth-bomber-drop.ogg',   0.800),
    'ranged-impact': real('sfx-stealth_bomber-ranged-impact', 'audio/sfx/stealth-bomber-impact.ogg', 1.200),
    death:           real('sfx-stealth_bomber-death',          'audio/sfx/stealth-bomber-death.ogg',   1.500, 'death'),
  },
  // === Era 13 units — generated by scripts/generate-era13-sfx.sh ===
  combat_drone: {
    'ranged-loose': real('sfx-combat-drone-fire', 'audio/sfx/combat-drone-fire.ogg', 0.52),
    'ranged-impact': real('sfx-combat-drone-impact', 'audio/sfx/combat-drone-impact.ogg', 0.46),
    death: real('sfx-combat-drone-death', 'audio/sfx/combat-drone-death.ogg', 0.72, 'death'),
  },
  autonomous_frigate: {
    'ranged-loose': real('sfx-autonomous-frigate-fire', 'audio/sfx/autonomous-frigate-fire.ogg', 0.62),
    'ranged-impact': real('sfx-autonomous-frigate-impact', 'audio/sfx/autonomous-frigate-hit.ogg', 0.56),
    death: real('sfx-autonomous-frigate-death', 'audio/sfx/autonomous-frigate-death.ogg', 0.88, 'death'),
  },
  exosuit_infantry: EXOSUIT_INFANTRY_SFX,
  // Temporary powered-infantry fallback; #715 owns bespoke mechanized combat audio.
  mechanized_infantry: {
    'attack-swing': EXOSUIT_INFANTRY_SFX['ranged-loose'],
    'ranged-loose': EXOSUIT_INFANTRY_SFX['ranged-loose'],
    'ranged-impact': EXOSUIT_INFANTRY_SFX['ranged-impact'],
    death: EXOSUIT_INFANTRY_SFX.death,
  },
  propagandist: { death: real('sfx-propagandist-death', 'audio/sfx/propagandist-death.ogg', 0.46, 'death') },
  drone_controller: { death: real('sfx-drone-controller-death', 'audio/sfx/drone-controller-death.ogg', 0.46, 'death') },
  // Temporary audible fallback until dedicated automatic-cannon assets are available.
  mobile_aa: {
    'attack-swing': MUSKETEER_SFX['attack-swing'],
    'ranged-loose': MUSKETEER_SFX['attack-swing'],
    'ranged-impact': MUSKETEER_SFX['attack-impact'],
    death: MUSKETEER_SFX.death,
  },
};

// Mirrors UNIT_MOTION_STYLES in src/adapters/renderer/sprites/sprite-catalog.ts — keep in sync.
// Using a full Record ensures TypeScript errors on any new UnitType that is not mapped.
const LOCOMOTION_CLASS: Record<UnitType, LocomotionClass> = {
  settler:       'humanoid',
  worker:        'humanoid',
  missionary:    'humanoid',
  scout:         'humanoid',
  scout_hound:   'animal',
  war_hound:     'animal',
  beast_handler: 'animal',
  war_elephant: 'animal',
  shadow_warden: 'humanoid',
  warrior:       'humanoid',
  swordsman:     'humanoid',
  pikeman:       'humanoid',
  archer:        'humanoid',
  musketeer:     'humanoid',
  galley:        'naval',
  trireme:       'naval',
  transport:       'naval',
  carrack:         'naval',
  galleon:         'naval',
  steamship:       'naval',
  troop_transport: 'naval',
  pirate_galley: 'naval',
  pirate_corsair: 'naval',
  pirate_brig: 'naval',
  pirate_frigate: 'naval',
  pirate_corvette: 'naval',
  pirate_galleon: 'naval',
  pirate_ironclad: 'naval',
  pirate_armored_raider: 'naval',
  pirate_fast_attack_craft: 'naval',
  pirate_mothership: 'naval',
  pirate_missile_boat: 'naval',
  pirate_drone_carrier: 'naval',
  spy_scout:     'humanoid',
  spy_informant: 'humanoid',
  spy_agent:     'humanoid',
  spy_operative: 'humanoid',
  spy_intelligence_officer: 'humanoid',
  spy_station_chief: 'humanoid',
  spy_hacker:    'humanoid',
  axeman:        'humanoid',
  spearman:      'humanoid',
  horseman:      'animal',
  chariot:       'animal',
  cavalry:       'animal',
  armored_car:   'humanoid',
  knight:        'animal',
  cuirassier:    'animal',
  crossbowman:   'humanoid',
  catapult:      'humanoid',
  trebuchet:     'humanoid',
  ballista:      'humanoid',
  cannon:        'humanoid',
  artillery:     'humanoid',
  rocket_artillery: 'humanoid',
  grenadier:     'humanoid',
  marine:        'humanoid',
  rifleman:       'humanoid',
  frigate:        'naval',
  ironclad:       'naval',
  destroyer:      'naval',
  machine_gunner: 'humanoid',
  infantry:       'humanoid',
  mechanized_infantry: 'humanoid',
  paratrooper:    'humanoid',
  pre_dreadnought: 'naval',
  battleship: 'naval',
  missile_cruiser: 'naval',
  tank:       'humanoid',
  main_battle_tank: 'humanoid',
  // Temporary humanoid locomotion fallback; bespoke artillery audio remains asset follow-up work.
  anti_tank_gun: 'humanoid',
  mobile_aa: 'humanoid',
  submarine:  'naval',
  observation_balloon: 'air',
  biplane:    'air',
  wwii_fighter: 'air',
  recon_aircraft: 'air',
  jet_fighter: 'air',
  bomber:     'air',
  carrier:    'naval',
  naval_strike_aircraft: 'air',
  maritime_patrol_aircraft: 'air',
  supercarrier: 'naval',
  attack_helicopter: 'air',
  missile_submarine: 'naval',
  combat_drone: 'air',
  autonomous_frigate: 'naval',
  exosuit_infantry: 'humanoid',
  propagandist: 'humanoid',
  drone_controller: 'humanoid',
  great_general:  'humanoid',
  caravan:        'humanoid',
  // Trade Routes Overhaul (#553 MR2/4) — Land trade line successors to Caravan
  merchant_wagon: 'humanoid',
  freight_convoy: 'humanoid',
  // Trade Routes Overhaul (#553 MR1/4) — Naval Trader line, matches galley's class
  naval_trader:     'naval',
  steamship_trader: 'naval',
  cargo_freighter:  'naval',
  container_ship:   'naval',
  // Trade Routes Overhaul (#553 MR3/4) — Air trade line, matches biplane's class
  air_freighter:    'air',
  jet_freighter:    'air',
  global_air_cargo: 'air',
  expedition:    'humanoid',
  beast_boar:    'animal',
  beast_wolf:    'animal',
  beast_basilisk: 'animal',
  beast_sea_serpent: 'naval',
  beast_wurm:    'animal',
  beast_roc:     'animal',
  beast_hydra:   'animal',
  beast_dragon:  'animal',
  beast_stampede_herd: 'animal',
  rogue_handler: 'humanoid',
  rogue_elephant: 'animal',
  cyber_unit:    'humanoid',
  stealth_bomber: 'air',
};

export function getLocomotionClass(unitType: UnitType): LocomotionClass {
  return LOCOMOTION_CLASS[unitType];
}

/** The per-hex movement cue for a unit: a propulsion-specific one for aircraft, otherwise its locomotion class's. */
export function getMovementSfx(unitType: UnitType): TrackEntry {
  const locomotion = getLocomotionClass(unitType);
  if (locomotion === 'air') {
    const propulsion = AIR_PROPULSION[unitType];
    return propulsion ? AIR_MOVEMENT_SFX[propulsion] : MOVEMENT_SFX.air;
  }
  return MOVEMENT_SFX[locomotion];
}

// Load/unload SFX for transport operations. loopEnd values are estimates;
// update to actual file durations (via ffprobe) when OGGs are sourced.
export const TRANSPORT_SFX = {
  load:   real('sfx-transport-load',   'audio/sfx/transport-load.ogg',   0.675, 'movement'),
  unload: real('sfx-transport-unload', 'audio/sfx/transport-unload.ogg', 0.675, 'movement'),
};

// Flat list of all catalog entries — used for preloading and catalog integrity tests.
export function allSfxEntries(): TrackEntry[] {
  const entries: TrackEntry[] = [];
  const includedEntries = new Set<TrackEntry>();
  for (const sfxMap of Object.values(UNIT_SFX)) {
    for (const entry of Object.values(sfxMap)) {
      if (!includedEntries.has(entry)) {
        entries.push(entry);
        includedEntries.add(entry);
      }
    }
  }
  return [
    ...entries,
    ...Object.values(MOVEMENT_SFX),
    ...Object.values(AIR_MOVEMENT_SFX).filter(entry => entry !== MOVEMENT_SFX.air),
    ...new Set(Object.values(PIRATE_MOVEMENT_SFX)),
    ...Object.values(PIRATE_HEADQUARTERS_SFX),
    ...Object.values(PIRATE_STRATEGIC_SFX),
    ...Object.values(TRANSPORT_SFX),
    ...Object.values(RELIGION_SFX),
    ...Object.values(FAMINE_SFX),
    ...Object.values(CRISIS_SFX),
    ...Object.values(LOSS_SFX),
    ...Object.values(NETWORK_STRATEGIC_SFX),
    ...Object.values(COMBAT_OUTCOME_SFX),
    ...Object.values(GENERAL_COMMAND_SFX),
  ];
}
