import { describe, it, expect, vi } from 'vitest';
import {
  getUnitSpriteV2,
  isV2NativeUnit,
  getBuildingSpriteV2,
  getPirateHeadquartersSpriteV2,
  getImprovementSpriteV2,
} from '@/adapters/renderer/sprites/v2/index';
import { UNIT_SPRITE_CATALOG } from '@/adapters/renderer/sprites/sprite-catalog';
import { PIRATE_HULL_TYPES } from '@/domain/roster/pirate-hulls.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { isPngUnit } from '@/adapters/renderer/sprites/png/png-sprite-catalog';

// Every unit has painted art now; hide one so the SVG fallback path stays tested (see the helper).
vi.mock('@/adapters/renderer/sprites/png/png-sprite-catalog', async importOriginal =>
  (await import('../../../../helpers/svg-only-unit')).hidePngArt(await importOriginal()));

// All building types that must have a v2 serialization (MR 1 + MR 3).
const ALL_SPRITE_BUILDING_TYPES = [
  // MR 1 — already serialized
  'amphitheater', 'aqueduct', 'archive', 'barracks', 'forge', 'forum',
  'granary', 'harbor', 'herbalist', 'intelligence-agency', 'library',
  'lumbermill', 'marketplace', 'monument', 'observatory', 'quarry-building',
  'safehouse', 'security-bureau', 'shrine', 'stable', 'temple', 'walls', 'workshop',
  // MR 3 — new
  'dock', 'bronze-workshop', 'armory', 'ranch', 'cavalry-academy', 'iron-foundry',
  'war-academy', 'masonry-works', 'siege-workshop', 'caravanserai', 'bank', 'stock_exchange',
];

describe('getUnitSpriteV2', () => {
  it('returns null for unknown type', () => {
    expect(getUnitSpriteV2('unknown', 'imperials')).toBeNull();
  });

  it('falls back to a live-rendered sprite for a known unit type with an unrecognized faction (e.g. a minor civ)', () => {
    // Before #755's fix this silently returned null (static Canvas fallback forever) — 'attack_helicopter'
    // is an SVG-drawn type, but 'unknownfaction' isn't one of the 6 baked archetype-family keys,
    // which is exactly what happens for any minor-civ-owned unit today (getFaction() returns the
    // raw owner id for any owner not in state.civilizations).
    const result = getUnitSpriteV2('attack_helicopter', 'unknownfaction', '#7a5a16');
    expect(result).not.toBeNull();
    expect(result).toContain('cq-sprite-wrap');
    expect(result).toContain('cq-v2');
  });

  it('returns a cq-sprite-wrap string for attack_helicopter/imperials', () => {
    const r = getUnitSpriteV2('attack_helicopter', 'imperials');
    expect(r).not.toBeNull();
    expect(r!).toContain('cq-sprite-wrap');
    expect(r!).toContain('cq-v2');
  });
});

describe('late-era naval sprite output', () => {
  it.each(['carrack', 'galleon', 'steamship', 'troop_transport'])('%s never nests HTML inside its SVG', type => {
    const result = getUnitSpriteV2(type, 'imperials')!;
    expect(result).not.toMatch(/<svg\b[\s\S]*<div\b/);
    expect(result).toContain('cq-sprite-wrap');
  });
});

const PIRATE_HEADQUARTERS_TYPES = [
  'pirate_enclave_stage_1', 'pirate_enclave_stage_2', 'pirate_enclave_stage_3',
  'pirate_enclave_stage_4', 'pirate_enclave_stage_5',
  'pirate_flotilla_stage_2', 'pirate_flotilla_stage_3', 'pirate_flotilla_stage_4',
  'pirate_flotilla_stage_5',
];

describe('neutral pirate headquarters v2 sprites', () => {
  it.each(PIRATE_HEADQUARTERS_TYPES)('%s has independent visual-state hooks', (type) => {
    const result = getPirateHeadquartersSpriteV2(type);
    expect(result).not.toBeNull();
    expect(result).toContain('data-kind="pirate-headquarters"');
    for (const hook of [
      'cq-surf', 'cq-flag', 'cq-defensive-fire', 'cq-collapse',
      'cq-blockade-ring', 'cq-relocation-heading',
      'cq-damage-1', 'cq-damage-2', 'cq-damage-3',
    ]) {
      expect(result, `${type} missing ${hook}`).toContain(hook);
    }
  });

  it.each([
    ['pirate_enclave_stage_1', 'cq-hidden-cove'],
    ['pirate_enclave_stage_2', 'cq-timber-jetty'],
    ['pirate_enclave_stage_3', 'cq-gun-cove'],
    ['pirate_enclave_stage_4', 'cq-raider-yard'],
    ['pirate_enclave_stage_5', 'cq-mercenary-compound'],
    ['pirate_flotilla_stage_2', 'cq-xebec-tenders'],
    ['pirate_flotilla_stage_3', 'cq-frigate-depot'],
    ['pirate_flotilla_stage_4', 'cq-steam-raiders'],
    ['pirate_flotilla_stage_5', 'cq-modern-flotilla'],
  ])('%s has its own foundation silhouette', (type, silhouette) => {
    expect(getPirateHeadquartersSpriteV2(type)).toContain(silhouette);
  });

  it('keeps tier overlays independent of the stage foundation', () => {
    const result = getPirateHeadquartersSpriteV2('pirate_enclave_stage_5')!;
    expect(result).toContain('cq-tier-hidden');
    expect(result).toContain('cq-tier-fortified');
    expect(result).toContain('cq-tier-stronghold');
  });

  it('uses ship-family weapons for flotilla foundations', () => {
    expect(getPirateHeadquartersSpriteV2('pirate_flotilla_stage_2')).toContain('cq-flotilla-broadside');
    expect(getPirateHeadquartersSpriteV2('pirate_flotilla_stage_3')).toContain('cq-flotilla-broadside');
    expect(getPirateHeadquartersSpriteV2('pirate_flotilla_stage_4')).toContain('cq-flotilla-turret');
    expect(getPirateHeadquartersSpriteV2('pirate_flotilla_stage_5')).toContain('cq-flotilla-turret');
  });
});

describe('getBuildingSpriteV2', () => {
  it('returns null for unknown building', () => {
    expect(getBuildingSpriteV2('unknown', 'imperials')).toBeNull();
  });

  it('returns a sprite for granary/imperials', () => {
    const r = getBuildingSpriteV2('granary', 'imperials');
    expect(r).not.toBeNull();
    expect(r!).toContain('cq-sprite-wrap');
  });
});

describe('getImprovementSpriteV2', () => {
  it('returns null (improvement markers use Canvas 2D, not DOM overlay)', () => {
    expect(getImprovementSpriteV2('farm')).toBeNull();
    expect(getImprovementSpriteV2('mine')).toBeNull();
  });
});

describe('beast_boar strip sprite', () => {
  // The boar ships as painted PNG strip art (#1627), which resolves before the retired SVG boar.
  it('resolves to the PNG sprite for any faction', () => {
    const result = getUnitSpriteV2('beast_boar', 'imperials');
    expect(result).not.toBeNull();
    expect(result!).toContain('cq-sprite-wrap');
    expect(result!).toContain('data-sprite-kind="png"');
    expect(result!).toContain('/images/units/beast_boar/sheet.png');
  });
});

describe('full unit coverage — every catalog entry returns a cq-sprite-wrap for imperials (native or live-fallback)', () => {
  // Pirate hull types are deliberately faction-gated to 'pirates' only (see 'neutral pirate v2
  // sprites' above) — querying them with 'imperials' is supposed to return null, not a gap.
  const nonPirateTypes = Object.keys(UNIT_SPRITE_CATALOG)
    .filter(type => !(PIRATE_HULL_TYPES as readonly string[]).includes(type));

  it.each(nonPirateTypes)('%s', (type) => {
    const r = getUnitSpriteV2(type, 'imperials', '#4a90d9');
    expect(r).not.toBeNull();
    expect(r!).toContain('cq-sprite-wrap');
    // an SVG sprite carries the v2 marker; a PNG spritesheet unit (scripts/sprite-puppet) carries its own player marker
    // and deliberately NOT cq-v2, so the SVG animation selectors can never touch it
    expect(r!).toMatch(/cq-v2|cq-png/);
  });
});

describe('isV2NativeUnit', () => {
  it('is true for a v2-native unit', () => {
    expect(isV2NativeUnit('archer')).toBe(true);
  });

  it('is false for a unit type that only has the live-fallback path', () => {
    expect(isV2NativeUnit('tank')).toBe(false);
  });

  it('is false for a genuinely unknown type', () => {
    expect(isV2NativeUnit('not-a-real-unit')).toBe(false);
  });
});

describe('#708 mounted and beast native sprites', () => {
  const ISSUE_708_NATIVE = {
    // beast_handler, scout_hound and war_hound became painted strips (#1627), which getUnitSpriteV2 resolves before the native SVG.
  } as const;
  const FACTIONS = ['imperials', 'vikings', 'pharaohs', 'hellenes', 'khanate', 'shogunate'];

  it.each(Object.entries(ISSUE_708_NATIVE))('%s is native v2 art with the documented body plan', (type, kind) => {
    expect(isV2NativeUnit(type)).toBe(true);
    for (const faction of FACTIONS) {
      const result = getUnitSpriteV2(type, faction)!;
      expect(result, `${type}/${faction}`).toContain('cq-sprite-wrap');
      expect(result, `${type}/${faction}`).toContain('cq-v2');
      expect(result, `${type}/${faction}`).toContain(`data-kind="${kind}"`);
    }
  });

  it('ships a distinct palette-derived native illustration for every supported faction', () => {
    for (const type of Object.keys(ISSUE_708_NATIVE)) {
      const illustrations = new Set(FACTIONS.map(faction => getUnitSpriteV2(type, faction)!));
      expect(illustrations, `${type} must retain a distinct faction color treatment`).toHaveLength(FACTIONS.length);
    }
  });
});

describe('getUnitSpriteV2 — live fallback for uncovered unit types', () => {
  // Representative sample of units with no UNIT_SPRITES entry (confirmed via diff against
  // UNIT_SPRITE_CATALOG) — not exhaustive here; the full-catalog loop above covers all of them
  // for the "never null" guarantee.
  // #621: tank, rifleman and submarine moved to painted PNG units (isPngUnit), which getUnitSpriteV2 resolves before this path.
  // #759 batch 2: cannon and grenadier became painted strips (#1627, cannon-grenadier-native.test.ts); these two remain fallback-tier.
  const FALLBACK_TIER_SAMPLE = ['attack_helicopter'];

  it.each(FALLBACK_TIER_SAMPLE)('%s renders via the live fallback, not v2-native', (type) => {
    expect(isV2NativeUnit(type)).toBe(false);
    const result = getUnitSpriteV2(type, 'imperials', '#4a90d9');
    expect(result, `${type} should not be null`).not.toBeNull();
  });

  it.each(FALLBACK_TIER_SAMPLE)('%s output has the animation hook point (cq-sprite-figure)', (type) => {
    const result = getUnitSpriteV2(type, 'imperials', '#4a90d9')!;
    expect(result).toContain('cq-sprite-wrap');
    expect(result).toContain('cq-v2');
    expect(result).toContain('cq-sprite-figure');
  });

  it.each(FALLBACK_TIER_SAMPLE)('%s output has exactly one width="100%" and one height="100%" on the outer <svg> tag, never a hardcoded pixel size', (type) => {
    const result = getUnitSpriteV2(type, 'imperials', '#4a90d9')!;
    // Scope the check to the <svg ...> opening tag itself, not the whole markup string — child
    // elements legitimately have their own width="N" attributes (e.g. a <rect width="6" .../>)
    // that have nothing to do with the sprite's overall display size.
    const svgTag = /<svg\b[^>]*>/.exec(result)![0];
    expect(svgTag.match(/width="100%"/g)?.length).toBe(1);
    expect(svgTag.match(/height="100%"/g)?.length).toBe(1);
    expect(svgTag).not.toMatch(/width="\d+"/);
    expect(svgTag).not.toMatch(/height="\d+"/);
  });

  it.each(FALLBACK_TIER_SAMPLE)('%s output does not contain data-kind (deliberately omitted for fallback-tier units)', (type) => {
    const result = getUnitSpriteV2(type, 'imperials', '#4a90d9')!;
    expect(result).not.toContain('data-kind');
  });

  it('does not throw and returns non-null for a missing civColor (falls back to NEUTRAL_FACTION_PALETTE)', () => {
    expect(() => getUnitSpriteV2('destroyer', 'imperials', '')).not.toThrow();
    const result = getUnitSpriteV2('destroyer', 'imperials', '');
    expect(result).not.toBeNull();
    expect(result).not.toMatch(/NaN/);
  });

  it('does not throw and returns non-null when civColor is omitted entirely', () => {
    expect(() => getUnitSpriteV2('destroyer', 'imperials')).not.toThrow();
    expect(getUnitSpriteV2('destroyer', 'imperials')).not.toBeNull();
  });
});

describe('getUnitSpriteV2 — structural guarantee (would have caught #755)', () => {
  it('never returns null for any type in UNIT_SPRITE_CATALOG, the canonical live unit roster', () => {
    // Pirate hull types are deliberately faction-gated (see 'neutral pirate v2 sprites' above) —
    // getUnitSpriteV2(pirateType, 'imperials') is SUPPOSED to return null, that's not a coverage
    // gap. This loop asserts the "never silently static" guarantee for every type that isn't
    // pirate-exclusive; pirate hull coverage is already asserted with the correct 'pirates'
    // faction in the dedicated describe block above.
    for (const type of Object.keys(UNIT_SPRITE_CATALOG)) {
      if ((PIRATE_HULL_TYPES as readonly string[]).includes(type)) continue;
      const result = getUnitSpriteV2(type, 'imperials', '#4a90d9');
      expect(result, `${type} returned null — silently stuck on static Canvas rendering`).not.toBeNull();
    }
  });
});

describe('full building coverage — every type returns a cq-sprite-wrap for imperials', () => {
  it.each(ALL_SPRITE_BUILDING_TYPES)('%s', (type) => {
    const r = getBuildingSpriteV2(type, 'imperials');
    expect(r).not.toBeNull();
    expect(r!).toContain('cq-sprite-wrap');
    expect(r!).toContain('cq-v2');
  });
});

// #364: every combat unit drawn from SVG shows the four damage tiers. A unit
// leaves this list in the PR that gives it .cq-wound-1/2/3 groups; the second
// test fails when an entry is stale, so the list can only shrink. PNG units
// (tinted spritesheets) and live-fallback units are separate follow-ups.
const COMBAT_UNITS_AWAITING_WOUND_ART: readonly string[] = [
];

function svgCombatUnitTypes(): string[] {
  return Object.entries(UNIT_DEFINITIONS)
    .filter(([type, def]) => def.strength > 0 && isV2NativeUnit(type) && !isPngUnit(type))
    .map(([type]) => type);
}

function hasAllWoundTiers(type: string): boolean {
  const faction = type.startsWith('pirate_') ? 'pirates' : 'imperials';
  const markup = getUnitSpriteV2(type, faction) ?? '';
  return ['cq-wound-1', 'cq-wound-2', 'cq-wound-3'].every((cls) => markup.includes(cls));
}

describe('combat unit damage tiers (#364)', () => {
  it('every SVG combat unit has wound groups unless it is still awaiting art', () => {
    const missing = svgCombatUnitTypes().filter(
      (type) => !hasAllWoundTiers(type) && !COMBAT_UNITS_AWAITING_WOUND_ART.includes(type),
    );
    expect(missing).toEqual([]);
  });

  it('the awaiting list only names SVG combat units that still lack wound groups', () => {
    const combat = new Set(svgCombatUnitTypes());
    const stale = COMBAT_UNITS_AWAITING_WOUND_ART.filter((type) => !combat.has(type) || hasAllWoundTiers(type));
    expect(stale).toEqual([]);
  });
});
