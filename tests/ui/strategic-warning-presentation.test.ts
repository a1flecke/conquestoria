import { describe, expect, it } from 'vitest';
import type { GameEvents } from '@/core/types';
import { presentStrategicWarning } from '@/application/notification-routes/strategic-warning-presentation';

function warning(
  overrides: Partial<GameEvents['ai:strategic-warning']> = {},
): GameEvents['ai:strategic-warning'] {
  return {
    viewerId: 'player',
    actorId: 'rome',
    actorName: 'Roman',
    warningKey: 'player:rome:mobilizing:border',
    kind: 'mobilizing',
    evidence: 'visible',
    playAudio: true,
    ...overrides,
  };
}

describe('strategic warning presentation', () => {
  it('renders visible mobilization without a hidden target', () => {
    expect(presentStrategicWarning(warning())).toEqual({
      message: 'A Roman force is gathering near our border. Reinforce nearby cities or scout their approach.',
      type: 'warning',
    });
  });

  it('renders a safe visible target and preserves its map link', () => {
    const target = { kind: 'map' as const, coord: { q: 3, r: 4 }, label: 'Ravenna' };
    expect(presentStrategicWarning(warning({
      targetLabel: 'Ravenna',
      target,
    }))).toEqual({
      message: 'A Roman force is gathering against Ravenna. Reinforce the city, disrupt the rally, or seek peace.',
      type: 'warning',
      target,
    });
  });

  it('renders an advance on one of our cities with its map link, and without a name when remembered (#1693)', () => {
    const target = { kind: 'map' as const, coord: { q: 3, r: 4 }, label: 'Ravenna' };
    expect(presentStrategicWarning(warning({ kind: 'advancing', targetLabel: 'Ravenna', target }))).toEqual({
      message: 'A Roman force is advancing on Ravenna. Reinforce the city or seek peace.',
      type: 'warning',
      target,
    });
    expect(presentStrategicWarning(warning({ kind: 'advancing', evidence: 'remembered' }))).toEqual({
      message: 'A Roman force is advancing on one of our cities. Reinforce the city or seek peace.',
      type: 'warning',
    });
  });

  it('marks remembered force positions as uncertain', () => {
    expect(presentStrategicWarning(warning({
      evidence: 'remembered',
      regionLabel: 'eastern marches',
    })).message).toBe(
      'Scouts last reported Roman troops gathering in the eastern marches. Their current position is uncertain.',
    );
  });

  it.each([
    [
      { actorId: 'barbarian:camp', actorName: 'Raiders', kind: 'raid', resource: 'iron', targetLabel: 'iron outpost' },
      'Raiders are moving toward the iron outpost. Intercept them or destroy their camp.',
      'warning',
    ],
    [
      { actorId: 'barbarian:camp', actorName: 'Raiders', kind: 'resource-denied', resource: 'iron', regionLabel: 'northern outpost' },
      'Hostile raiders have cut access to iron at the northern outpost. Drive them off to restore the resource.',
      'warning',
    ],
    [
      { actorId: 'barbarian:camp', actorName: 'Raiders', kind: 'resource-restored', resource: 'iron', regionLabel: 'northern outpost' },
      'Access to iron at the northern outpost has been restored.',
      'success',
    ],
    [
      { actorId: 'independent-threats', actorName: 'Raiders', kind: 'recovery' },
      'The raid was broken. Independent threats will need time to regroup.',
      'success',
    ],
  ] as const)('renders required warning copy', (overrides, message, type) => {
    expect(presentStrategicWarning(warning(overrides as Partial<GameEvents['ai:strategic-warning']>)))
      .toMatchObject({ message, type });
  });

  it('uses viewer-safe generic pirate wording', () => {
    const presented = presentStrategicWarning(warning({
      actorId: 'pirate-1',
      actorName: 'Pirates',
      kind: 'blockade',
      evidence: 'earned-intel',
    }));
    expect(presented.message).toBe('Pirate activity indicates a blockade is forming. Review known pirate waters and protect coastal trade.');
    expect(presented.message).not.toContain('pirate-1');
  });

  it('#1090: renders posture-shift copy for dominate and recover, with no raw enum leakage', () => {
    const dominatePresentation = presentStrategicWarning(warning({
      actorId: 'rome', actorName: 'Roman', kind: 'posture-shift', posture: 'dominate', evidence: 'earned-intel',
    }));
    const recoverPresentation = presentStrategicWarning(warning({
      actorId: 'rome', actorName: 'Roman', kind: 'posture-shift', posture: 'recover', evidence: 'earned-intel',
    }));

    expect(dominatePresentation).toEqual({
      message: 'Intelligence suggests Roman is pursuing open conquest.',
      type: 'info',
    });
    expect(recoverPresentation).toEqual({
      message: 'Roman appears to be recovering from a recent setback.',
      type: 'info',
    });
    expect(dominatePresentation.message).not.toMatch(/dominate|recover/i);
    expect(recoverPresentation.message).not.toMatch(/\bdominate\b/i);
  });

  it('renders generic Domination warnings and silent clears without a contender identity', () => {
    const warningPresentation = presentStrategicWarning(warning({
      actorId: 'secret-rival', actorName: 'Secret Rival', kind: 'domination', evidence: 'earned-intel',
    }));
    const clearPresentation = presentStrategicWarning(warning({
      actorId: 'secret-rival', actorName: 'Secret Rival', kind: 'domination-eased', evidence: 'earned-intel', playAudio: false,
    }));

    expect(warningPresentation).toEqual({
      message: 'Recent intelligence indicates a rival empire may be close to winning by Domination. Review your latest report; the wider situation may have changed.',
      type: 'warning',
    });
    expect(clearPresentation).toEqual({
      message: 'Your latest intelligence no longer shows an immediate Domination threat. Other empires may still be unknown.',
      type: 'info',
    });
  });
});
