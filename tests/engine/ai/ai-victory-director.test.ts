import { describe, expect, it } from 'vitest';
import {
  directTowardVictory, getVictoryTreasuryReserve, outputOnPace, techServesVictoryPath, victoryGrowthScore,
  type VictoryDirective,
} from '@/engine/ai/ai-victory-director';
import { planAIResearch } from '@/engine/ai/ai-research';
import { getCivDefinition } from '@/domain/civs/civ-definitions.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { techsThrough } from '../../helpers/midgame-boards';
import { at, piece, scene } from './puzzles/puzzle-harness';

const PLAIN: VictoryDirective = {
  etas: { domination: null, science: null, economic: null, cultural: null, diplomatic: null },
  path: null, scienceWeight: 1, goldWeight: 1,
};
const LAST_ERA = Math.max(...TECH_TREE.map(tech => tech.era));

describe('the victory director (#2309)', () => {
  it('sees no way to win before anything leads there', () => {
    const directive = directTowardVictory(scene({ player: { cities: [at(1, 1)] }, ai: { cities: [at(8, 8)] } }), 'ai-1');
    expect(directive.path).toBeNull();
    expect(directive.etas.diplomatic).toBeNull();
  });

  it('steers for the stars once only the ship is left to build', () => {
    const board = (era: number) => {
      const state = scene({ era, player: { cities: [at(1, 1)] }, ai: { cities: [at(8, 8)], techs: techsThrough(era) } });
      const city = Object.values(state.cities).find(candidate => candidate.owner === 'ai-1')!;
      state.cities[city.id] = {
        ...city, population: 20, buildings: ['library', 'archive', 'workshop', 'forge', 'factory', 'mars_robotics_initiative'],
      };
      state.civilizations['ai-1'] = {
        ...state.civilizations['ai-1']!,
        techState: { ...state.civilizations['ai-1']!.techState, completed: TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id) },
      };
      return directTowardVictory(state, 'ai-1');
    };
    expect(board(LAST_ERA)).toMatchObject({ path: 'science', scienceWeight: 1.35 });
    expect(board(3).path).toBeNull();
  });

  it('counts only the enemy cities and soldiers it has seen', () => {
    const board = (hidden: boolean) => scene({
      player: { cities: hidden ? [at(1, 1), at(1, 9)] : [at(1, 1)] }, ai: { cities: [at(9, 5)] },
      pieces: [piece('own', 'warrior', 'ai-1', at(9, 6)), ...(hidden ? [piece('unseen', 'swordsman', 'player', at(1, 5))] : [])],
    });
    const plain = board(false);
    const secret = board(true);
    for (const state of [plain, secret]) {
      const visibility = state.civilizations['ai-1']!.visibility;
      state.civilizations['ai-1'] = {
        ...state.civilizations['ai-1']!, knownCivilizations: ['player'],
        visibility: {
          ...visibility,
          tiles: Object.fromEntries(Object.keys(visibility.tiles).map(key => [key, 'unexplored' as const])),
          lastSeen: {},
        },
      };
    }
    expect(directTowardVictory(plain, 'ai-1').etas.domination).not.toBeNull();
    expect(directTowardVictory(secret, 'ai-1').etas).toEqual(directTowardVictory(plain, 'ai-1').etas);
  });

  it('knows which technologies lead to each victory', () => {
    const tech = (id: string) => TECH_TREE.find(entry => entry.id === id)!;
    expect(techServesVictoryPath(tech('mars-mission-architecture'), 'science')).toBe(true);
    expect(techServesVictoryPath(tech('cave-painting'), 'domination')).toBe(false);
    expect(TECH_TREE.some(entry => techServesVictoryPath(entry, null) || techServesVictoryPath(entry, 'diplomatic'))).toBe(false);
    for (const path of ['science', 'economic', 'cultural', 'domination'] as const) {
      const serving = TECH_TREE.filter(entry => techServesVictoryPath(entry, path)).length;
      expect(serving, path).toBeGreaterThan(0);
      expect(serving, path).toBeLessThan(TECH_TREE.length);
    }
  });

  it('gives a technology on the path more weight in research, and no other', () => {
    const plan = (victoryPath: 'science' | null) => planAIResearch({
      techState: {
        completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as never,
      },
      personality: getCivDefinition('rome')!.personality,
      posture: { trackEmphasis: {}, roleEmphasis: {} } as never,
      modernizationDemand: 0, forceDemands: [], coastalEmpire: false, availableResources: new Set(), sciencePerTurn: 10,
      victoryPath,
    })!;
    expect(plan(null).scoreComponents.victoryPathTechBonus).toBe(0);
    expect(plan('science').trace.candidates.some(candidate => candidate.reasonCodes.includes('victory-path'))).toBe(true);
  });
});

describe('what a first school or market is worth (#2309)', () => {
  const school = { science: 2, gold: 0 };

  it('is nothing to a civilization that keeps pace with its era', () => {
    const pace = outputOnPace(6);
    expect(victoryGrowthScore(PLAIN, 6, { science: pace, gold: 0 }, school, 10)).toBe(0);
    expect(victoryGrowthScore(PLAIN, 6, { science: 1, gold: 0 }, school, 10)).toBeGreaterThan(0);
  });

  it('leaves the first era to its scouts', () => {
    expect(victoryGrowthScore(PLAIN, 1, { science: 1, gold: 1 }, school, 10)).toBe(0);
  });

  it('is less for a building that takes longer, and nothing for one that adds nothing', () => {
    const output = { science: 1, gold: 1 };
    expect(victoryGrowthScore(PLAIN, 6, output, school, 40)).toBeLessThan(victoryGrowthScore(PLAIN, 6, output, school, 5));
    expect(victoryGrowthScore(PLAIN, 6, output, { science: 0, gold: -1 }, 5)).toBe(0);
  });
});

describe('gold kept for the economic victory (#2309)', () => {
  it('is none while the Goals Hub shows no target', () => {
    const state = scene({ player: { cities: [at(1, 1)] }, ai: { cities: [at(8, 8)] } });
    state.civilizations['ai-1'] = { ...state.civilizations['ai-1']!, gold: 100_000 };
    expect(getVictoryTreasuryReserve(state, 'ai-1')).toBe(0);
  });
});
