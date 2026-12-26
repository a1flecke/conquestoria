import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  UNIT_SFX,
  MOVEMENT_SFX,
  allSfxEntries,
  getLocomotionClass,
  PIRATE_MOVEMENT_SFX,
  PIRATE_HEADQUARTERS_SFX,
  PIRATE_STRATEGIC_SFX,
  RELIGION_SFX,
  FAMINE_SFX,
  NETWORK_STRATEGIC_SFX,
  COMBAT_OUTCOME_SFX,
  type LocomotionClass,
  type PirateUnitType,
} from '../../../src/adapters/audio/sfx-catalog';
import type { UnitType } from '../../../src/core/types';

// Resolve relative to this test file so disk checks work in both the main worktree
// and git worktrees (where process.cwd() points to the main root, not the worktree).
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

const COMBAT_MELEE_TYPES: UnitType[] = [
  'warrior', 'axeman', 'spearman', 'swordsman', 'pikeman', 'musketeer',
  'horseman', 'chariot', 'cavalry', 'knight', 'cuirassier',
  'galley', 'trireme',
  'shadow_warden', 'scout_hound', 'war_hound', 'beast_handler', 'war_elephant',
];
const RANGED_TYPES: UnitType[] = ['archer', 'crossbowman', 'mobile_aa', 'mechanized_infantry', 'battleship'];
const SIEGE_TYPES: UnitType[] = ['catapult', 'ballista'];
const NON_COMBAT_TYPES: UnitType[] = ['settler', 'worker', 'caravan', 'scout', 'expedition', 'transport'];
const SPY_TYPES: UnitType[] = ['spy_scout', 'spy_informant', 'spy_agent', 'spy_operative', 'spy_intelligence_officer', 'spy_station_chief', 'spy_hacker'];
const ALL_LOCOMOTION_CLASSES: LocomotionClass[] = ['humanoid', 'animal', 'naval', 'air'];
const PIRATE_TYPES: PirateUnitType[] = [
  'pirate_galley', 'pirate_corsair', 'pirate_frigate', 'pirate_ironclad',
  'pirate_fast_attack_craft', 'pirate_mothership',
];

describe('sfx-catalog completeness', () => {
  it('has the complete Era-13 unit SFX contract', () => {
    for (const unitType of ['combat_drone', 'autonomous_frigate', 'exosuit_infantry'] satisfies UnitType[]) {
      expect(UNIT_SFX[unitType]?.['ranged-loose'], `${unitType} missing fire`).toBeDefined();
      expect(UNIT_SFX[unitType]?.['ranged-impact'], `${unitType} missing impact`).toBeDefined();
      expect(UNIT_SFX[unitType]?.death, `${unitType} missing death`).toBeDefined();
    }
    for (const unitType of ['propagandist', 'drone_controller'] satisfies UnitType[]) {
      expect(UNIT_SFX[unitType]?.death, `${unitType} missing death`).toBeDefined();
    }
  });

  it('every combat melee unit has attack-swing, attack-impact, and death', () => {
    for (const unitType of COMBAT_MELEE_TYPES) {
      const sfx = UNIT_SFX[unitType];
      expect(sfx, `UNIT_SFX missing for ${unitType}`).toBeDefined();
      expect(sfx!['attack-swing'],  `${unitType} missing attack-swing`).toBeDefined();
      expect(sfx!['attack-impact'], `${unitType} missing attack-impact`).toBeDefined();
      expect(sfx!['death'],         `${unitType} missing death`).toBeDefined();
    }
  });

  it('every ranged unit has attack-swing, ranged-loose, ranged-impact, and death', () => {
    for (const unitType of RANGED_TYPES) {
      const sfx = UNIT_SFX[unitType];
      expect(sfx, `UNIT_SFX missing for ${unitType}`).toBeDefined();
      expect(sfx!['attack-swing'],  `${unitType} missing attack-swing`).toBeDefined();
      expect(sfx!['ranged-loose'],  `${unitType} missing ranged-loose`).toBeDefined();
      expect(sfx!['ranged-impact'], `${unitType} missing ranged-impact`).toBeDefined();
      expect(sfx!['death'],         `${unitType} missing death`).toBeDefined();
    }
  });

  it('every siege unit has siege-fire, siege-impact, and death', () => {
    for (const unitType of SIEGE_TYPES) {
      const sfx = UNIT_SFX[unitType];
      expect(sfx, `UNIT_SFX missing for ${unitType}`).toBeDefined();
      expect(sfx!['siege-fire'],   `${unitType} missing siege-fire`).toBeDefined();
      expect(sfx!['siege-impact'], `${unitType} missing siege-impact`).toBeDefined();
      expect(sfx!['death'],        `${unitType} missing death`).toBeDefined();
    }
  });

  it('every locomotion class has a move-step entry in MOVEMENT_SFX', () => {
    for (const loco of ALL_LOCOMOTION_CLASSES) {
      expect(MOVEMENT_SFX[loco], `MOVEMENT_SFX missing for ${loco}`).toBeDefined();
    }
  });

  it('routes Battleship movement through the shared naval cue', () => {
    expect(getLocomotionClass('battleship')).toBe('naval');
  });

  it('every non-combat unit type has a death entry', () => {
    for (const unitType of NON_COMBAT_TYPES) {
      const sfx = UNIT_SFX[unitType];
      expect(sfx, `UNIT_SFX missing for ${unitType}`).toBeDefined();
      expect(sfx!['death'], `${unitType} missing death`).toBeDefined();
    }
  });

  it('every spy type has a death entry', () => {
    for (const unitType of SPY_TYPES) {
      const sfx = UNIT_SFX[unitType];
      expect(sfx, `UNIT_SFX missing for ${unitType}`).toBeDefined();
      expect(sfx!['death'], `${unitType} missing death`).toBeDefined();
    }
  });

  it('every pirate unit has dedicated movement, fire, impact, and death audio', () => {
    for (const unitType of PIRATE_TYPES) {
      expect(PIRATE_MOVEMENT_SFX[unitType], `${unitType} missing movement`).toBeDefined();
      expect(UNIT_SFX[unitType]?.['attack-swing'], `${unitType} missing fire`).toBeDefined();
      expect(UNIT_SFX[unitType]?.['attack-impact'], `${unitType} missing impact`).toBeDefined();
      expect(UNIT_SFX[unitType]?.death, `${unitType} missing death`).toBeDefined();
    }
  });

  it('has complete headquarters and strategic pirate families', () => {
    expect(Object.keys(PIRATE_HEADQUARTERS_SFX).sort()).toEqual([
      'ambience', 'collapse', 'defense',
    ]);
    expect(Object.keys(PIRATE_STRATEGIC_SFX).sort()).toEqual([
      'blockade', 'city-razed', 'contract-accepted', 'contract-exposed', 'raid', 'siege', 'sighting', 'tribute',
    ]);
  });

  it('has all 5 religion cues and 2 famine cues with distinct files', () => {
    const religionKeys = Object.keys(RELIGION_SFX);
    expect(religionKeys.sort()).toEqual(['city-converted', 'city-defected', 'founded', 'loyalty-warning', 'preach'].sort());
    const famineKeys = Object.keys(FAMINE_SFX);
    expect(famineKeys.sort()).toEqual(['onset', 'resolved'].sort());
    const allFiles = [...Object.values(RELIGION_SFX), ...Object.values(FAMINE_SFX)].map(entry => entry.file);
    expect(new Set(allFiles).size).toBe(allFiles.length);
    for (const file of allFiles) expect(file).toMatch(/^audio\/stinger\/(religion|famine)\/[a-z-]+\.ogg$/);
  });

  it('has all five viewer-safe network strategic cues', () => {
    expect(Object.keys(NETWORK_STRATEGIC_SFX).sort()).toEqual([
      'constructive-resolution', 'hostile-consequence', 'hostile-warning', 'recovery', 'surge',
    ]);
  });

  it('has all five distinct pillage/capture combat-outcome cues (#657)', () => {
    // pillage provides the improvement and road-only treatments; capture provides
    // one cue per capture kind. Every cue has its own file so no outcome can be
    // mistaken for another (and none aliases a unit death cue).
    expect(Object.keys(COMBAT_OUTCOME_SFX).sort()).toEqual([
      'capture-civilian', 'capture-naval-boarding', 'capture-naval-modern',
      'pillage-improvement', 'pillage-road',
    ]);
    const files = Object.values(COMBAT_OUTCOME_SFX).map(entry => entry.file);
    expect(new Set(files).size).toBe(files.length);
    for (const entry of Object.values(COMBAT_OUTCOME_SFX)) expect(entry.file).toMatch(/^audio\/stinger\/combat\//);
  });

  // #612: the old `allSfxEntries().toHaveLength(164)` pin is gone on purpose. A fixed total passes
  // whether or not a new unit is covered; tests/adapters/audio/sfx-coverage.test.ts now derives the
  // expectation from UNIT_DEFINITIONS instead.

  it('no two entries share the same ID', () => {
    const ids = allSfxEntries().map(e => e.id);
    expect(new Set(ids).size, 'duplicate IDs found').toBe(ids.length);
  });

  it('no two entries share the same file path', () => {
    const files = allSfxEntries().map(e => e.file);
    expect(new Set(files).size, 'duplicate file paths found').toBe(files.length);
  });

  it('every entry has loopEnd > loopStart >= 0', () => {
    for (const entry of allSfxEntries()) {
      expect(entry.loop.loopStart, `${entry.id} loopStart`).toBeGreaterThanOrEqual(0);
      expect(entry.loop.loopEnd, `${entry.id} loopEnd > loopStart`).toBeGreaterThan(entry.loop.loopStart);
    }
  });
});

describe('getLocomotionClass', () => {
  it('maps animal units correctly', () => {
    const animalTypes: UnitType[] = ['scout_hound', 'war_hound', 'beast_handler', 'war_elephant', 'horseman', 'cavalry', 'knight', 'cuirassier'];
    for (const t of animalTypes) {
      expect(getLocomotionClass(t), t).toBe('animal');
    }
  });

  it('maps naval units correctly', () => {
    const navalTypes: UnitType[] = ['galley', 'trireme', 'transport', 'carrack', 'galleon', 'steamship', 'troop_transport'];
    for (const t of navalTypes) {
      expect(getLocomotionClass(t), t).toBe('naval');
    }
  });

  it('maps siege engines to land movement instead of ship movement', () => {
    for (const t of SIEGE_TYPES) {
      expect(getLocomotionClass(t), t).toBe('humanoid');
    }
  });

  it('maps humanoid units correctly', () => {
    const humanoidTypes: UnitType[] = ['warrior', 'archer', 'settler', 'caravan', 'scout', 'spy_scout', 'spy_hacker'];
    for (const t of humanoidTypes) {
      expect(getLocomotionClass(t), t).toBe('humanoid');
    }
  });
});

describe('on-disk OGG integrity', () => {
  for (const entry of allSfxEntries()) {
    it(`${entry.id}: public/${entry.file} exists with OGG magic bytes`, () => {
      const diskPath = path.join(PROJECT_ROOT, 'public', entry.file);
      expect(fs.existsSync(diskPath), `missing file: ${diskPath}`).toBe(true);
      const head = fs.readFileSync(diskPath).slice(0, 4);
      expect(head.toString('ascii')).toBe('OggS');
    });
  }

  it('transport death sound is not an exact duplicate of the Galley death sound', () => {
    const transportDeath = fs.readFileSync(path.join(PROJECT_ROOT, 'public/audio/sfx/transport-death.ogg'));
    const galleyDeath = fs.readFileSync(path.join(PROJECT_ROOT, 'public/audio/sfx/galley-death.ogg'));

    expect(Buffer.compare(transportDeath, galleyDeath)).not.toBe(0);
  });
});
