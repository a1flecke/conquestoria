import { describe, it, expect } from 'vitest';
import { unrestRecommendationCopy } from '@/adapters/ui/unrest-guidance-copy';
import type { UnrestRecommendation, UnrestRecommendationKind } from '@/systems/unrest-guidance';

const rec = (p: Partial<UnrestRecommendation>): UnrestRecommendation =>
  ({ kind: 'appease-or-concede', rowLabel: '', amount: 0, availability: 'now', ...p });

describe('unrestRecommendationCopy', () => {
  it('build-courthouse names the City screen', () => {
    const { icon, text } = unrestRecommendationCopy(rec({ kind: 'build-courthouse', rowLabel: 'Empire overextension', amount: 18 }));
    expect(icon).toBe('⚖️');
    expect(text).toMatch(/courthouse/i);
    expect(text).toMatch(/city screen/i);
  });

  it('#926: build-military-administration names the City screen and both relief sources', () => {
    const { icon, text } = unrestRecommendationCopy(rec({ kind: 'build-military-administration' }));
    expect(icon).toBe('🛡️');
    expect(text).toMatch(/military administration/i);
    expect(text).toMatch(/city screen/i);
    expect(text).toMatch(/war/i);
    expect(text).toMatch(/just captured/i);
  });

  it('research-magistracy names the Tech screen and says "first"', () => {
    const { text } = unrestRecommendationCopy(rec({ kind: 'research-magistracy', availability: 'research-first' }));
    expect(text).toMatch(/magistracy/i);
    expect(text).toMatch(/tech screen/i);
    expect(text).toMatch(/first/i);
  });

  it('#927: road-network copy names its prerequisite screen and owned-territory constraint', () => {
    expect(unrestRecommendationCopy(rec({ kind: 'research-military-logistics' })).text)
      .toMatch(/military logistics.*tech screen/i);
    expect(unrestRecommendationCopy(rec({ kind: 'connect-city-road-network' })).text)
      .toMatch(/roads through your land/i);
  });

  it('#927: Regional Capital copy tells the player both how to unlock and use the project', () => {
    const research = unrestRecommendationCopy(rec({ kind: 'research-regional-capital', availability: 'research-first' })).text;
    const build = unrestRecommendationCopy(rec({ kind: 'build-regional-capital' }));
    expect(research).toMatch(/political philosophy.*tech screen/i);
    expect(build.icon).toBe('🏛️');
    expect(build.text).toMatch(/regional capital.*nearby cities/i);
  });

  it('#927: research-bureaucracy names its prerequisite screen and the many-cities effect', () => {
    const { icon, text } = unrestRecommendationCopy(rec({ kind: 'research-bureaucracy', availability: 'research-first' }));
    expect(icon).toBe('🔬');
    expect(text).toMatch(/separation of powers.*tech screen/i);
    expect(text).toMatch(/many cities/i);
  });

  it('#927: research-railway-administration names its prerequisite screen and the road-upgrade effect', () => {
    const { icon, text } = unrestRecommendationCopy(rec({ kind: 'research-railway-administration', availability: 'research-first' }));
    expect(icon).toBe('🔬');
    expect(text).toMatch(/railway expansion.*tech screen/i);
    expect(text).toMatch(/road/i);
  });

  it('#927: research-federalism and enable-federalism name the top bar and the tradeoff', () => {
    const research = unrestRecommendationCopy(rec({ kind: 'research-federalism', availability: 'research-first' })).text;
    expect(research).toMatch(/decolonization.*tech screen/i);
    expect(research).toMatch(/top bar/i);

    const enable = unrestRecommendationCopy(rec({ kind: 'enable-federalism' }));
    expect(enable.icon).toBe('🏛️');
    expect(enable.text).toMatch(/top bar/i);
    expect(enable.text).toMatch(/gold income/i);
  });

  it('make-peace states the number of enemies from params.warCivIds', () => {
    const { text } = unrestRecommendationCopy(rec({ kind: 'make-peace', rowLabel: 'War weariness', amount: 24, params: { warCivIds: ['a', 'b'] } }));
    expect(text).toMatch(/\b2\b/);
    expect(text).toMatch(/diplomacy/i);
  });

  it('make-peace uses singular "empire" for one enemy', () => {
    const { text } = unrestRecommendationCopy(rec({ kind: 'make-peace', params: { warCivIds: ['a'] } }));
    expect(text).toMatch(/1 empire\b/);
  });

  it('await-conquest-settle states the turns left and is self-contained (no tech jargon)', () => {
    const { text } = unrestRecommendationCopy(rec({ kind: 'await-conquest-settle', params: { turnsLeft: 6 } }));
    expect(text).toMatch(/\b6\b/);
    expect(text).not.toMatch(/constitutional law/i);
  });

  it('research-constitutional-law is framed as a "later" secondary note, not a now-action', () => {
    const { text } = unrestRecommendationCopy(rec({ kind: 'research-constitutional-law', availability: 'research-first' }));
    expect(text).toMatch(/constitutional law/i);
    expect(text).toMatch(/later/i);
    expect(text).toMatch(/tech screen/i);
  });

  it('every kind returns a non-empty icon and text', () => {
    const kinds: UnrestRecommendationKind[] = [
      'build-courthouse', 'build-military-administration', 'research-magistracy', 'research-military-logistics',
      'research-regional-capital', 'build-regional-capital', 'research-bureaucracy', 'research-railway-administration',
      'research-federalism', 'enable-federalism',
      'connect-city-road-network', 'garrison-unit', 'train-garrison-unit',
      'make-peace', 'await-conquest-settle', 'research-constitutional-law', 'fix-economy',
      'counter-espionage', 'stabilise-contagion-source', 'build-faith-building',
      'acquire-luxury', 'build-happiness-building', 'appease-or-concede', 'repeal-governance-policy', 'assign-governor',
    ];
    for (const kind of kinds) {
      const { icon, text } = unrestRecommendationCopy(rec({ kind }));
      expect(icon.length, kind).toBeGreaterThan(0);
      expect(text.length, kind).toBeGreaterThan(0);
    }
  });

  it('#987: repeal-governance-policy names the Governance screen', () => {
    const { icon, text } = unrestRecommendationCopy(rec({ kind: 'repeal-governance-policy', rowLabel: 'Conscription Levy', amount: 3 }));
    expect(icon.length).toBeGreaterThan(0);
    expect(text).toMatch(/governance screen/i);
  });

  it('#928: assign-governor names the Governance screen', () => {
    const { icon, text } = unrestRecommendationCopy(rec({ kind: 'assign-governor' }));
    expect(icon.length).toBeGreaterThan(0);
    expect(text).toMatch(/governance screen/i);
  });

  it('build-faith-building copy differs between now and blocked', () => {
    const now = unrestRecommendationCopy(rec({ kind: 'build-faith-building', availability: 'now' })).text;
    const blocked = unrestRecommendationCopy(rec({ kind: 'build-faith-building', availability: 'blocked' })).text;
    expect(now).not.toBe(blocked);
    expect(blocked).toMatch(/philosophy/i);
  });
});
