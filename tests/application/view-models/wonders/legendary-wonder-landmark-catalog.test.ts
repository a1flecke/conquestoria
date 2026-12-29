import { describe, expect, it } from 'vitest';
import { getLegendaryWonderDefinitions } from '@/domain/production/legendary-wonders.queries';
import { getWonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import {
  getLegendaryWonderLandmarkMetadata,
  getLegendaryWonderLandmarkMetadataCatalog,
} from '@/application/view-models/wonders/legendary-wonder-landmark-catalog';
import {
  validateLegendaryWonderLandmarkCatalog,
  validateLegendaryWonderLandmarkRendererSupport,
} from '@/application/view-models/wonders/legendary-wonder-landmark-validation';
import {
  CANVAS_LEGENDARY_LANDMARK_AURAS,
  CANVAS_LEGENDARY_LANDMARK_FAMILIES,
  CANVAS_LEGENDARY_LANDMARK_GHOSTS,
  CANVAS_LEGENDARY_LANDMARK_MOTIFS,
  CANVAS_LEGENDARY_LANDMARK_MOTIONS,
  CANVAS_LEGENDARY_LANDMARK_VARIANTS,
} from '@/adapters/renderer/wonders/legendary-wonder-renderer';
import {
  SUPPORTED_BESPOKE_LEGENDARY_LANDMARK_ASSET_KEYS,
} from '@/adapters/renderer/wonders/legendary-wonder-bespoke-assets';

describe('legendary wonder landmark catalog', () => {
  it('has explicit metadata for every current legendary wonder and no extras', () => {
    const definitionIds = getLegendaryWonderDefinitions().map(definition => definition.id).sort();
    const metadataIds = getLegendaryWonderLandmarkMetadataCatalog().map(entry => entry.wonderId).sort();

    expect(metadataIds).toEqual(definitionIds);
    expect(validateLegendaryWonderLandmarkCatalog()).toEqual([]);
  });

  it('does not use hash-based landmark identity for known legendary wonders', () => {
    const oracle = getLegendaryWonderLandmarkMetadata('oracle-of-delphi');
    const canal = getLegendaryWonderLandmarkMetadata('grand-canal');

    expect(oracle.family).toBe('oracle');
    expect(canal.family).toBe('waterworks');
    expect(getWonderVisualDefinition('oracle-of-delphi').legendaryLandmark).toBe(oracle.family);
    expect(getWonderVisualDefinition('grand-canal').legendaryLandmark).toBe(canal.family);
  });

  it('declares only renderer-supported family, variant, motif, aura, motion, and ghost tokens', () => {
    expect(validateLegendaryWonderLandmarkRendererSupport({
      families: CANVAS_LEGENDARY_LANDMARK_FAMILIES,
      variants: CANVAS_LEGENDARY_LANDMARK_VARIANTS,
      motifs: CANVAS_LEGENDARY_LANDMARK_MOTIFS,
      auras: CANVAS_LEGENDARY_LANDMARK_AURAS,
      motions: CANVAS_LEGENDARY_LANDMARK_MOTIONS,
      ghosts: CANVAS_LEGENDARY_LANDMARK_GHOSTS,
    })).toEqual([]);
  });

  it('keeps existing bespoke asset keys and uses the supported catalog fallback for deferred wonder art', () => {
    expect(getLegendaryWonderLandmarkMetadata('standing-stones').assetKey).toBe('standing-stones-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('great-pyramid').assetKey).toBe('great-pyramid-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('tidemother-colossus').assetKey).toBe('tidemother-colossus-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('oracle-of-delphi').assetKey).toBe('oracle-of-delphi-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('grand-canal').assetKey).toBe('grand-canal-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('sun-spire').assetKey).toBe('sun-spire-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('world-archive').assetKey).toBe('world-archive-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('starvault-observatory').assetKey).toBe('starvault-observatory-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('storm-signal-spire').assetKey).toBe('storm-signal-spire-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('internet').assetKey).toBe('internet-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('moonwell-gardens').assetKey).toBe('moonwell-gardens-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('ironroot-foundry').assetKey).toBe('ironroot-foundry-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('tidecaller-bastion').assetKey).toBe('tidecaller-bastion-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('leviathan-drydock').assetKey).toBe('leviathan-drydock-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('whispering-exchange').assetKey).toBe('whispering-exchange-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('hall-of-champions').assetKey).toBe('hall-of-champions-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('gate-of-the-world').assetKey).toBe('gate-of-the-world-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('manhattan-project').assetKey).toBe('manhattan-project-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('open-intelligence-commons').assetKey).toBe('open-intelligence-commons-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('lunar-gateway').assetKey).toBe('lunar-gateway-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('terracotta-army').assetKey).toBe('terracotta-army-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('crac-des-chevaliers').assetKey).toBe('crac-des-chevaliers-bespoke');
    expect(getLegendaryWonderLandmarkMetadata('norad').assetKey).toBe('norad-bespoke');

    const definitionIds = getLegendaryWonderDefinitions().map(definition => definition.id).sort();
    const keyedWonderIds = getLegendaryWonderLandmarkMetadataCatalog()
      .filter(entry => entry.assetKey)
      .map(entry => entry.wonderId)
      .sort();

    expect(keyedWonderIds).toEqual(definitionIds);

    const keyed = getLegendaryWonderLandmarkMetadataCatalog()
      .filter(entry => entry.assetKey)
      .map(entry => [entry.wonderId, entry.assetKey] as const);

    expect(keyed).toEqual([
      ['standing-stones', 'standing-stones-bespoke'],
      ['great-pyramid', 'great-pyramid-bespoke'],
      ['tidemother-colossus', 'tidemother-colossus-bespoke'],
      ['oracle-of-delphi', 'oracle-of-delphi-bespoke'],
      ['terracotta-army', 'terracotta-army-bespoke'],
      ['grand-canal', 'grand-canal-bespoke'],
      ['sun-spire', 'sun-spire-bespoke'],
      ['world-archive', 'world-archive-bespoke'],
      ['moonwell-gardens', 'moonwell-gardens-bespoke'],
      ['ironroot-foundry', 'ironroot-foundry-bespoke'],
      ['tidecaller-bastion', 'tidecaller-bastion-bespoke'],
      ['starvault-observatory', 'starvault-observatory-bespoke'],
      ['whispering-exchange', 'whispering-exchange-bespoke'],
      ['hall-of-champions', 'hall-of-champions-bespoke'],
      ['gate-of-the-world', 'gate-of-the-world-bespoke'],
      ['leviathan-drydock', 'leviathan-drydock-bespoke'],
      ['storm-signal-spire', 'storm-signal-spire-bespoke'],
      ['manhattan-project', 'manhattan-project-bespoke'],
      ['internet', 'internet-bespoke'],
      ['crac-des-chevaliers', 'crac-des-chevaliers-bespoke'],
      ['sistine-vault', 'sistine-vault-bespoke'],
      ['codex-eternal', 'codex-eternal-bespoke'],
      ['navigators-compass', 'navigators-compass-bespoke'],
      ['palace-of-the-sun', 'palace-of-the-sun-bespoke'],
      ['iron-arsenal', 'iron-arsenal-bespoke'],
      ['merchant-admiralty', 'merchant-admiralty-bespoke'],
      ['crystal-palace', 'crystal-palace-bespoke'],
      ['suez-canal', 'suez-canal-bespoke'],
      ['continental-congress', 'continental-congress-bespoke'],
      ['eiffel-tower', 'eiffel-tower-bespoke'],
      ['brooklyn-bridge', 'brooklyn-bridge-bespoke'],
      ['trans-siberian-railway', 'trans-siberian-railway-bespoke'],
      ['panama-canal', 'panama-canal-bespoke'],
      ['empire-state-building', 'empire-state-building-bespoke'],
      ['hoover-dam', 'hoover-dam-bespoke'],
      ['wright-flyer', 'wright-flyer-bespoke'],
      ['united-nations', 'united-nations-bespoke'],
      ['apollo-program', 'apollo-program-bespoke'],
      ['norad', 'norad-bespoke'],
      ['open-intelligence-commons', 'open-intelligence-commons-bespoke'],
      ['lunar-gateway', 'lunar-gateway-bespoke'],
    ]);
  });

  it('does not author unsupported bespoke landmark asset keys', () => {
    const supported = new Set<string>(SUPPORTED_BESPOKE_LEGENDARY_LANDMARK_ASSET_KEYS);
    const unsupported = getLegendaryWonderLandmarkMetadataCatalog()
      .filter(entry => entry.assetKey && !supported.has(entry.assetKey))
      .map(entry => `${entry.wonderId}:${entry.assetKey}`);

    expect(unsupported).toEqual([]);
  });
});
