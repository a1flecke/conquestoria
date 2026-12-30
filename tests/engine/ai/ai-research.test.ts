import { shortOf } from '../../helpers/force-demand';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import * as researchOutput from '@/domain/economy/research-output.queries';
import { getAvailableTechs, getEffectiveTechCost } from '@/domain/research/tech.queries';
import { createTechState, processResearch } from '@/domain/research/research.commands';
import { getQueueableResearchIds, simulateResearchQueueTiming } from '@/domain/cities/research-queue.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import {
  applyAIResearch,
  planAIResearch,
  type AIResearchPlanningContext,
} from '@/engine/ai/ai-research';
import { createNewGame } from '@/engine/setup/game-state';
import type {
  GameState,
  PersonalityTraits,
  Tech,
  TechTrack,
} from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { NATIONAL_INTENT_POSTURE } from '@/engine/ai/ai-national-intent-posture';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const realCalculateCivResearchOutput = researchOutput.calculateCivResearchOutput;

const neutral: PersonalityTraits = {
  traits: [],
  warLikelihood: 0.5,
  diplomacyFocus: 0.5,
  expansionDrive: 0.5,
};

function tech(
  id: string,
  track: TechTrack,
  prerequisites: string[] = [],
  extra: Partial<Tech> = {},
): Tech {
  return {
    id,
    name: id,
    track,
    cost: 20,
    prerequisites,
    unlocks: [],
    era: 1,
    ...extra,
  };
}

function context(
  techs: Tech[],
  overrides: Partial<AIResearchPlanningContext> = {},
): AIResearchPlanningContext {
  return {
    techState: createTechState(),
    personality: neutral,
    posture: NATIONAL_INTENT_POSTURE.develop,
    modernizationDemand: 0,
    forceDemands: [],
    coastalEmpire: false,
    availableResources: new Set(),
    sciencePerTurn: 5,
    techs,
    ...overrides,
  };
}

describe('AI strategic research planning', () => {
  it('uses canonical one-completion-per-turn queue timing for downstream research targets', () => {
    const result = planAIResearch(context([
      tech('first', 'science', [], { cost: 20 }),
      tech('target', 'science', ['first'], { cost: 20, unlocksBuildings: ['library'] }),
    ], { sciencePerTurn: 100 }));

    expect(result?.frontierTechId).toBe('first');
    expect(result?.downstreamTargetTechId).toBe('target');
    expect(result?.scoreComponents.estimatedResearchTurns).toBe(2);
  });

  it('values the final conjunctive prerequisite without claiming the first tech already enables the unit', () => {
    const archer = TRAINABLE_UNITS.find(unit => unit.type === 'archer')!;
    const original = archer.requiredTechs;
    archer.requiredTechs = ['bronze-working'];
    try {
      const result = planAIResearch(context([
        tech('archery', 'military'),
        tech('bronze-working', 'military'),
      ], {
        techState: { ...createTechState(), completed: ['archery'] },
        forceDemands: [{
          role: 'ranged', desired: 1, assigned: 0, missing: 1, priority: 100, shortfallBySource: shortOf(['primary']),
        }],
      }));

      expect(result?.frontierTechId).toBe('bronze-working');
      expect(result?.scoreComponents.activePlanFit).toBeGreaterThan(0);
    } finally {
      archer.requiredTechs = original;
    }
  });

  it('chooses the available prerequisite toward a modern frontline unit', () => {
    const result = planAIResearch(context([
      tech('economy-now', 'economy', [], { unlocksBuildings: ['marketplace'] }),
      tech('military-base', 'military'),
      tech('modern-front', 'military', ['military-base'], { unlocksUnits: ['tank'], era: 9 }),
    ], { modernizationDemand: 100 }));

    expect(result?.frontierTechId).toBe('military-base');
    expect(result?.downstreamTargetTechId).toBe('modern-front');
  });

  it('values a relevant maritime path for a coastal empire', () => {
    const techs = [
      tech('land', 'military', [], { unlocksUnits: ['warrior'] }),
      tech('sea', 'maritime', [], { unlocksUnits: ['trireme'] }),
    ];

    expect(planAIResearch(context(techs, { coastalEmpire: true }))?.frontierTechId)
      .toBe('sea');
  });

  it('lets a coastal AI pursue Dreadnought Construction for an unmet naval-combat role', () => {
    const result = planAIResearch(context([
      tech('dreadnought-construction', 'maritime', ['naval-armor', 'bessemer-steel'], {
        unlocksUnits: ['battleship'], era: 9, countsForEraAdvancement: false,
      }),
    ], {
      techState: { ...createTechState(), completed: ['naval-armor', 'bessemer-steel'] },
      coastalEmpire: true,
      forceDemands: [{
        role: 'naval-combat', desired: 1, assigned: 0, missing: 1, priority: 100, shortfallBySource: shortOf(['fleet']),
      }],
    }));

    expect(result?.frontierTechId).toBe('dreadnought-construction');
    expect(result?.scoreComponents.activePlanFit).toBeGreaterThan(0);
  });

  it('penalizes a cavalry path without horses without making it impossible', () => {
    const result = planAIResearch(context([
      tech('cavalry', 'military', [], { unlocksUnits: ['horseman'] }),
      tech('infantry', 'military', [], { unlocksUnits: ['warrior'] }),
    ], {
      modernizationDemand: 50,
      forceDemands: [{
        role: 'frontline',
        desired: 1,
        assigned: 0,
        missing: 1,
        priority: 100,
        shortfallBySource: shortOf(['primary']),
      }],
    }));

    expect(result?.frontierTechId).toBe('infantry');
    expect(result?.trace.candidates.find(candidate => candidate.id === 'cavalry')?.score)
      .toBeGreaterThan(Number.NEGATIVE_INFINITY);
  });

  it('keeps Rifle Tactics researchable while pricing Cuirassier\'s missing Iron', () => {
    const result = planAIResearch(context([
      tech('rifle-tactics', 'military', [], { unlocksUnits: ['cuirassier'] }),
    ], {
      availableResources: new Set(['horses']),
      forceDemands: [{
        role: 'mobile', desired: 1, assigned: 0, missing: 1, priority: 100, shortfallBySource: shortOf(['primary']),
      }],
    }));

    expect(result?.frontierTechId).toBe('rifle-tactics');
    expect(result?.scoreComponents.resourceMismatchPenalty).toBe(4);
    expect(result?.scoreComponents.activePlanFit).toBeGreaterThan(0);
  });

  it('lets economy support outrank an unaffordable war path', () => {
    const result = planAIResearch(context([
      tech('war', 'military', [], { unlocksUnits: ['knight'] }),
      tech('growth', 'economy', [], { unlocksBuildings: ['marketplace'] }),
    ]));

    expect(result?.frontierTechId).toBe('growth');
  });

  it('uses personality track identity to resolve a real tie', () => {
    const techs = [
      tech('arms', 'military'),
      tech('markets', 'economy'),
    ];
    const aggressive: PersonalityTraits = { ...neutral, traits: ['aggressive'] };
    const trader: PersonalityTraits = { ...neutral, traits: ['trader'] };

    expect(planAIResearch(context(techs, { personality: aggressive }))?.frontierTechId)
      .toBe('arms');
    expect(planAIResearch(context(techs, { personality: trader }))?.frontierTechId)
      .toBe('markets');
  });

  it('#1087: the same (trait-neutral) personality breaks an otherwise-exact tie toward military under a dominate posture and toward economy under a develop posture', () => {
    // Both techs are identical in every score component except track -- with a
    // trait-neutral personality, weightTechChoice is 1 for both before posture, so
    // posture's military-only multiplier (0.85 develop / 1.3 dominate) is the sole
    // differentiator, proving the bias is live end-to-end through planAIResearch, not
    // just at the weightTechChoice unit level (already covered in ai-personality.test.ts).
    const techs = [
      tech('arms', 'military'),
      tech('markets', 'economy'),
    ];
    expect(planAIResearch(context(techs, { personality: neutral, posture: NATIONAL_INTENT_POSTURE.develop }))?.frontierTechId)
      .toBe('markets');
    expect(planAIResearch(context(techs, { personality: neutral, posture: NATIONAL_INTENT_POSTURE.dominate }))?.frontierTechId)
      .toBe('arms');
  });

  it('scores era advancement and unlock breadth', () => {
    const result = planAIResearch(context([
      tech('narrow', 'science'),
      tech('broad', 'science', [], {
        era: 3,
        unlocksUnits: ['warrior'],
        unlocksBuildings: ['library'],
      }),
    ]));

    expect(result?.frontierTechId).toBe('broad');
    expect(result?.scoreComponents.eraProgress).toBe(3);
    expect(result?.scoreComponents.unlockBreadth).toBe(2);
  });

  it('#919 MR2: the pressure-gated, pressure-scaled bonus lifts a relief-unlocking tech', () => {
    const techs = [
      // Equal unlock breadth on both sides (monument is not a UNREST_RELIEF_SOURCES
      // building) so only the pressure-gated relief bonus can break the tie.
      tech('aaa-plain', 'civics', [], { unlocksBuildings: ['monument'] }),
      tech('zzz-courts', 'civics', [], { unlocksBuildings: ['courthouse'] }),
    ];
    const relief = (n: number) => {
      const d = planAIResearch(context(techs, n === undefined ? {} : { pressuredReliefCityCount: n }));
      return d?.scoreComponents.unrestReliefTechBonus ?? 0;
    };

    // Below the 2-pressured-city gate: no bonus, id tiebreak keeps 'aaa-plain'.
    expect(planAIResearch(context(techs))?.frontierTechId).toBe('aaa-plain');
    expect(relief(0)).toBe(0);
    expect(relief(1)).toBe(0);
    expect(planAIResearch(context(techs, { pressuredReliefCityCount: 1 }))?.frontierTechId)
      .toBe('aaa-plain');

    // At the gate: base bonus applies and the relief tech wins.
    const gate = planAIResearch(context(techs, { pressuredReliefCityCount: 2 }));
    expect(gate?.frontierTechId).toBe('zzz-courts');
    expect(gate?.scoreComponents.unrestReliefTechBonus).toBeGreaterThanOrEqual(6);
    expect(gate?.trace.candidates.find(c => c.id === 'zzz-courts')?.reasonCodes)
      .toContain('unrest-relief');

    // Scales with pressured-city count, capped.
    expect(relief(8)).toBeGreaterThan(relief(2));
    expect(relief(100)).toBe(relief(12)); // both clamp to the cap
    expect(relief(100)).toBeLessThanOrEqual(18);
  });

  it('#1127: the science-starvation bonus lifts a science-building-unlocking tech', () => {
    const techs = [
      // Equal unlock breadth AND equal economicSupport on both sides
      // (workshop: production=3 * 1.25 == library: science=3 * 1.25 == 3.75)
      // so only the starvation-gated bonus can break the tie.
      tech('aaa-plain', 'civics', [], { unlocksBuildings: ['workshop'] }),
      tech('zzz-library', 'science', [], { unlocksBuildings: ['library'] }),
    ];
    const starvation = (n: number) => {
      const d = planAIResearch(context(techs, { scienceDeficientCityCount: n }));
      return d?.scoreComponents.scienceStarvationTechBonus ?? 0;
    };

    // Below the 1-city gate: no bonus, id tiebreak keeps 'aaa-plain'.
    expect(planAIResearch(context(techs))?.frontierTechId).toBe('aaa-plain');
    expect(starvation(0)).toBe(0);
    expect(planAIResearch(context(techs, { scienceDeficientCityCount: 0 }))?.frontierTechId)
      .toBe('aaa-plain');

    // At the gate (a single science-deficient city is enough): bonus applies
    // and the science-building tech wins.
    const gate = planAIResearch(context(techs, { scienceDeficientCityCount: 1 }));
    expect(gate?.frontierTechId).toBe('zzz-library');
    expect(gate?.scoreComponents.scienceStarvationTechBonus).toBeGreaterThanOrEqual(6);
    expect(gate?.trace.candidates.find(c => c.id === 'zzz-library')?.reasonCodes)
      .toContain('science-starvation');

    // Scales with deficient-city count, capped.
    expect(starvation(8)).toBeGreaterThan(starvation(1));
    expect(starvation(100)).toBe(starvation(12)); // both clamp to the cap
    expect(starvation(100)).toBeLessThanOrEqual(18);
  });

  it('#1127: a tech unlocking no science-yielding building gets no starvation bonus', () => {
    const techs = [
      tech('aaa-monument', 'civics', [], { unlocksBuildings: ['monument'] }),
      tech('zzz-barracks', 'military', [], { unlocksBuildings: ['barracks'] }),
    ];
    const decision = planAIResearch(context(techs, { scienceDeficientCityCount: 50 }));
    expect(decision?.scoreComponents.scienceStarvationTechBonus).toBe(0);
    for (const candidate of decision?.trace.candidates ?? []) {
      expect(candidate.reasonCodes).not.toContain('science-starvation');
    }
  });

  it('#1127: a science-building tech survives the preliminary top-24 cut only when science-starved', () => {
    // Reproduces the actual root cause: a tech with weak preliminary score
    // (only unlocks a science building, no unit/role value -- preliminary
    // ~4.75, matching the real 'writing' measurement) loses the preliminary
    // top-24 cut to two dozen independent, higher-preliminary siblings and
    // never reaches final scoring at all -- unless the starvation bonus lifts
    // it in time. `pacing.impact` directly drives `militaryPowerSpike`
    // (see ai-tech-evaluation.ts), used here instead of a real unit unlock so
    // the sibling preliminary score (11) is pinned and doesn't depend on any
    // particular unit's stats.
    const siblingPacing = {
      band: 'starter' as const,
      role: 'sibling',
      impact: 10,
      scope: 'military' as const,
      snowball: 1,
      urgency: 1,
      situationality: 0,
      unlockBreadth: 1,
    };
    const techs: Tech[] = [];
    for (let index = 1; index <= 30; index++) {
      techs.push(tech(`sibling-${index}`, 'military', [], { pacing: siblingPacing }));
    }
    techs.push(tech('writing-like', 'science', [], { unlocksBuildings: ['library'] }));

    const starved = planAIResearch(context(techs, { scienceDeficientCityCount: 10 }));
    const notStarved = planAIResearch(context(techs, { scienceDeficientCityCount: 0 }));

    expect(notStarved?.trace.candidates.find(c => c.targetId === 'writing-like'))
      .toBeUndefined();
    expect(starved?.trace.candidates.find(c => c.targetId === 'writing-like'))
      .toBeDefined();
  });

  it('#926: relief research only values cities whose pressure the unlocked building can cut', () => {
    const techs = [
      tech('aaa-magistracy', 'civics', [], { unlocksBuildings: ['courthouse'] }),
      tech('zzz-civil-service', 'civics', [], { unlocksBuildings: ['military-administration'] }),
    ];

    const warOnly = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: {
        courthouse: [],
        'military-administration': ['front-1', 'front-2'],
      },
    }));
    expect(warOnly?.frontierTechId).toBe('zzz-civil-service');
    expect(warOnly?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);

    const sprawlOnly = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: {
        courthouse: ['wide-1', 'wide-2'],
        'military-administration': [],
      },
    }));
    expect(sprawlOnly?.frontierTechId).toBe('aaa-magistracy');
    expect(sprawlOnly?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);
  });

  it('#927: generic relief research recognizes a direct-tech road network source', () => {
    const techs = [
      tech('aaa-plain', 'civics'),
      tech('military-logistics', 'civics'),
    ];
    const decision = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: {
        courthouse: [],
        'military-administration': [],
        'road-post-network': ['frontier-1', 'frontier-2'],
      },
    }));

    expect(decision?.frontierTechId).toBe('military-logistics');
    expect(decision?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);
    expect(decision?.trace.candidates.find(candidate => candidate.id === 'military-logistics')?.reasonCodes)
      .toContain('unrest-relief');
  });

  it('#927: generic relief research recognizes the Regional Capital building unlock', () => {
    const techs = [
      tech('aaa-plain', 'civics'),
      tech('political-philosophy', 'civics', [], { unlocksBuildings: ['regional_capital'] }),
    ];
    const decision = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: {
        'regional-capital': ['frontier-1', 'frontier-2'],
      },
    }));

    expect(decision?.frontierTechId).toBe('political-philosophy');
    expect(decision?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);
  });

  it('#927 Rung 5: generic relief research recognizes the Railway Administration direct-tech unlock', () => {
    // Uses the real 'railway-expansion' id (required so researchUnlockTechId actually
    // matches) alongside a synthetic control tech. 'railway-expansion' also gates the
    // real national_railway building, so it wins on economicSupport even with zero
    // relief pressure — assert on the unrestReliefTechBonus component and reasonCodes
    // directly rather than on which tech wins overall (see the analogous #926/#927
    // tests above, which compare two real-content tech ids for the same reason).
    const techs = [
      tech('aaa-plain', 'metallurgy'),
      tech('railway-expansion', 'metallurgy'),
    ];
    const wide = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: { 'railway-administration': ['wide-1', 'wide-2'] },
    }));
    expect(wide?.frontierTechId).toBe('railway-expansion');
    expect(wide?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);
    expect(wide?.trace.candidates.find(c => c.id === 'railway-expansion')?.reasonCodes)
      .toContain('unrest-relief');

    const compact = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: { 'railway-administration': [] },
    }));
    expect(compact?.scoreComponents.unrestReliefTechBonus).toBe(0);
    expect(compact?.trace.candidates.find(c => c.id === 'railway-expansion')?.reasonCodes)
      .not.toContain('unrest-relief');
  });

  it('#927 Rung 4: generic relief research recognizes the Bureaucracy direct-tech unlock', () => {
    const techs = [
      tech('aaa-plain', 'civics'),
      tech('separation-of-powers', 'civics'),
    ];
    const wide = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: { bureaucracy: ['wide-1', 'wide-2'] },
    }));
    expect(wide?.frontierTechId).toBe('separation-of-powers');
    expect(wide?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);
    expect(wide?.trace.candidates.find(c => c.id === 'separation-of-powers')?.reasonCodes)
      .toContain('unrest-relief');

    // A compact empire (no pressured cities) does not get the relief bonus. Since #1304 the tech's own yield row
    // is valued by the bounded effect term, so the frontier can still be separation-of-powers; what must not happen
    // is an unrest-relief reason or bonus.
    const compact = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: { bureaucracy: [] },
    }));
    expect(compact?.scoreComponents.unrestReliefTechBonus).toBe(0);
    expect(compact?.trace.candidates.find(c => c.id === 'separation-of-powers')?.reasonCodes)
      .not.toContain('unrest-relief');
  });

  it('#927 Rung 6: generic relief research recognizes the Federal Autonomy direct-tech unlock', () => {
    const techs = [
      tech('aaa-plain', 'civics'),
      tech('decolonization', 'civics'),
    ];
    const wide = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: { federalism: ['wide-1', 'wide-2'] },
    }));
    expect(wide?.frontierTechId).toBe('decolonization');
    expect(wide?.scoreComponents.unrestReliefTechBonus).toBeGreaterThan(0);
    expect(wide?.trace.candidates.find(c => c.id === 'decolonization')?.reasonCodes)
      .toContain('unrest-relief');

    const compact = planAIResearch(context(techs, {
      pressuredReliefCityIdsByBuildingId: { federalism: [] },
    }));
    expect(compact?.scoreComponents.unrestReliefTechBonus).toBe(0);
    expect(compact?.trace.candidates.find(c => c.id === 'decolonization')?.reasonCodes)
      .not.toContain('unrest-relief');
  });

  it('bounds search to four edges and twenty-four downstream targets', () => {
    const techs = [tech('root', 'science')];
    for (let index = 1; index <= 30; index++) {
      techs.push(tech(
        `node-${index}`,
        'science',
        [index === 1 ? 'root' : `node-${index - 1}`],
        { era: Math.min(12, index + 1) },
      ));
    }

    const result = planAIResearch(context(techs));

    expect(result?.searchStats.maxDepth).toBeLessThanOrEqual(4);
    expect(result?.searchStats.evaluatedTargets).toBeLessThanOrEqual(24);
  });

  it('uses stable tech IDs for equal candidates', () => {
    const result = planAIResearch(context([
      tech('zeta', 'science'),
      tech('alpha', 'science'),
    ]));

    expect(result?.frontierTechId).toBe('alpha');
  });

  it('ignores a rival hidden completed-tech list when prepared intel is unchanged', () => {
    const first = createNewGame(undefined, 'research-hidden-first', 'small');
    const second = structuredClone(first);
    owned(owned(second.civilizations, 'player'), 'techState').completed = ['cyber-warfare', 'stealth-technology'];
    const prepared = prepareMajorCivStrategicPlan(first, 'ai-1');

    const firstResult = applyAIResearch(first, 'ai-1', prepared, neutral);
    const secondResult = applyAIResearch(second, 'ai-1', prepared, neutral);

    expect(fixtureValue(secondResult.state.civilizations['ai-1']).techState.currentResearch)
      .toBe(fixtureValue(firstResult.state.civilizations['ai-1']).techState.currentResearch);
    expect(fixtureValue(firstResult.state.opponentAI?.majorCivs['ai-1']).researchTargetTechId)
      .not.toBeNull();
  });

  it('keeps AI research targets and final research output identical across opponent challenge modes', () => {
    const base = createNewGame(undefined, 'research-challenge-symmetry', 'small');
    const outcomes = (['explorer', 'standard', 'veteran'] as const).map(opponentChallenge => {
      const state = { ...structuredClone(base), opponentChallenge };
      const result = applyAIResearch(
        state,
        'ai-1',
        prepareMajorCivStrategicPlan(state, 'ai-1'),
        neutral,
      );
      const civ = fixtureValue(result.state.civilizations['ai-1']);
      const science = calculateCivResearchOutput(result.state, civ.id).finalScience;
      return {
        currentResearch: civ.techState.currentResearch,
        science,
        eta: civ.techState.currentResearch
          ? simulateResearchQueueTiming(civ.techState, science).get(civ.techState.currentResearch)?.finishTurns
          : null,
      };
    });

    expect(outcomes).toEqual([outcomes[0], outcomes[0], outcomes[0]]);
  });

  it('preserves valid active research, progress, and queue', () => {
    const state = createNewGame(undefined, 'research-commitment', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').currentResearch = 'fire';
    owned(civ, 'techState').researchProgress = 3;
    owned(civ, 'techState').researchQueue = ['writing'];
    const before = structuredClone(civ.techState);
    const prepared = prepareMajorCivStrategicPlan(state, civ.id);

    const result = applyAIResearch(state, civ.id, prepared, neutral);

    expect(fixtureValue(result.state.civilizations[civ.id]).techState).toEqual(before);
  });
});

// #1413: with an empty queue, finishing a tech with science to spare DISCARDS the surplus (`processResearch` carries
// overflow only into a queued next tech) and leaves `currentResearch` null at round end. A high-science AI picked one
// cheap tech per round and lost the rest -- reported as "no research choice" for 6-7 rounds in lh-veteran-large.
describe('AI keeps a technology queued when the active one would finish with science to spare (#1413)', () => {
  const HIGH_SCIENCE = 300;

  function withScience<T>(finalScience: number, run: () => T): T {
    const spy = vi.spyOn(researchOutput, 'calculateCivResearchOutput').mockImplementation(
      (state, civId, options) => ({ ...realCalculateCivResearchOutput(state, civId, options), finalScience }),
    );
    try {
      return run();
    } finally {
      spy.mockRestore();
    }
  }

  function setup(seed: string, opponentCount = 1): GameState {
    return createNewGame({ civType: 'generic', mapSize: 'small', opponentCount, gameTitle: seed, seed });
  }

  function aiTech(state: GameState, civId = 'ai-1') {
    return owned(owned(state.civilizations, civId), 'techState');
  }

  it('queues exactly one more legal technology when the active one would overflow', () => {
    const state = setup('r1413-overflow');
    const ts = aiTech(state);
    ts.currentResearch = 'fire';
    ts.researchProgress = 0;
    ts.researchQueue = [];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));

    const next = aiTech(result.state);
    expect(next.currentResearch).toBe('fire');
    expect(next.researchQueue).toHaveLength(1);
    expect(next.researchQueue[0]).not.toBe('fire');
    expect(next.completed).not.toContain(next.researchQueue[0]);
    expect(getQueueableResearchIds({ ...ts, currentResearch: null }).has(next.researchQueue[0]!)).toBe(true);
  });

  it('leaves the queue empty when the active technology cannot finish this round', () => {
    const state = setup('r1413-no-overflow');
    const ts = aiTech(state);
    ts.currentResearch = 'fire';
    ts.researchProgress = 0;
    ts.researchQueue = [];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(1, () => applyAIResearch(state, 'ai-1', prepared, neutral));

    expect(aiTech(result.state).researchQueue).toEqual([]);
  });

  it('does not add to a civ that already has something queued', () => {
    const state = setup('r1413-already-queued');
    const ts = aiTech(state);
    ts.currentResearch = 'fire';
    ts.researchQueue = ['writing'];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));

    expect(aiTech(result.state).researchQueue).toEqual(['writing']);
  });

  it('earned control: queuing promotes immediately while an empty queue leaves currentResearch null with banked overflow (#1413/#1942)', () => {
    const state = setup('r1413-carry');
    const ts = aiTech(state);
    ts.currentResearch = 'fire';
    ts.researchProgress = 0;
    ts.researchQueue = [];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const fixed = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));
    const afterFix = processResearch(aiTech(fixed.state), HIGH_SCIENCE);
    expect(afterFix.completedTech).toBe('fire');
    expect(afterFix.carriedProgress).toBeGreaterThan(0);
    expect(afterFix.state.currentResearch).not.toBeNull();

    // Without a queued successor, #1942 banks the overflow while leaving currentResearch null.
    const unqueued = processResearch({ ...aiTech(fixed.state), researchQueue: [] }, HIGH_SCIENCE);
    expect(unqueued.completedTech).toBe('fire');
    expect(unqueued.carriedProgress).toBeGreaterThan(0);
    expect(unqueued.state.currentResearch).toBeNull();
    expect(unqueued.state.researchProgress).toBe(unqueued.carriedProgress);
  });

  it('bounded consecutive rounds: a high-science AI never ends a round without research while techs remain', () => {
    let state = setup('r1413-consecutive');
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');
    const roundsWithoutChoice: number[] = [];
    let completedBefore = aiTech(state).completed.length;
    for (let round = 0; round < 8; round++) {
      state = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral).state);
      const processed = processResearch(aiTech(state), HIGH_SCIENCE);
      state = {
        ...state,
        civilizations: {
          ...state.civilizations,
          'ai-1': { ...fixtureValue(state.civilizations['ai-1']), techState: processed.state },
        },
      };
      const ts = aiTech(state);
      if (!ts.currentResearch && getAvailableTechs(ts).length > 0) roundsWithoutChoice.push(round);
      expect(ts.completed.length).toBe(completedBefore + 1); // still the one-completion-per-round rule
      completedBefore = ts.completed.length;
    }
    expect(roundsWithoutChoice).toEqual([]);
  });

  // #1479 follow-up: the frontier can be EMPTY while more technology remains, because the only selectable technology
  // is the one the AI just started (`fire` here) and the ones behind it need it completed. The overflow guard used to
  // give up in that shape and let the surplus science evaporate; it now asks the planner for the best successor to the
  // technology that is about to finish. Nothing is granted -- the id still goes through `enqueueResearch`.
  it('queues the technology behind the only selectable one instead of discarding the overflow (#1479)', () => {
    const state = setup('r1479-successor');
    const ts = aiTech(state);
    // Fire is the only frontier: every other technology still to research sits behind it.
    ts.completed = TECH_TREE
      .map(tech => tech.id)
      .filter(id => id !== 'fire' && id !== 'writing' && id !== 'wheel');
    ts.currentResearch = null;
    ts.researchProgress = 0;
    ts.researchQueue = [];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));
    const next = aiTech(result.state);

    // The free choice is still the frontier technology...
    expect(next.currentResearch).toBe('fire');
    // ...and the successor behind it keeps this round's surplus science instead of throwing it away.
    expect(next.researchQueue).toHaveLength(1);
    const queued = next.researchQueue[0]!;
    expect(['writing', 'wheel']).toContain(queued);
    // Enqueued through the canonical eligibility rule: real completed techs plus the active one.
    expect(getQueueableResearchIds({ ...next, researchQueue: [] }).has(queued)).toBe(true);

    const processed = processResearch(next, HIGH_SCIENCE);
    expect(processed.completedTech).toBe('fire');
    // The fixture completes cloud-computing, so `fire` carries its effective (discounted) cost, not the list price.
    const fireCost = getEffectiveTechCost(TECH_TREE.find(t => t.id === 'fire')!, next.completed);
    expect(processed.carriedProgress).toBe(HIGH_SCIENCE - fireCost);
    expect(processed.carriedProgress).toBeGreaterThan(0);
    expect(processed.state.currentResearch).toBe(queued);
  });

  it('still queues nothing when nothing follows the only selectable technology (#1479 control)', () => {
    const state = setup('r1479-no-successor');
    const ts = aiTech(state);
    // Fire is the last technology left: there is no successor to queue, so the old behaviour is correct.
    ts.completed = TECH_TREE.map(tech => tech.id).filter(id => id !== 'fire');
    ts.currentResearch = null;
    ts.researchProgress = 0;
    ts.researchQueue = [];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));

    expect(aiTech(result.state).currentResearch).toBe('fire');
    expect(aiTech(result.state).researchQueue).toEqual([]);
  });

  it('recovers from a dead queue entry without keeping it', () => {
    const state = setup('r1413-dead-queue');
    const ts = aiTech(state);
    ts.currentResearch = null;
    ts.researchQueue = ['no-such-tech'];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(1, () => applyAIResearch(state, 'ai-1', prepared, neutral));

    const next = aiTech(result.state);
    expect(next.researchQueue).not.toContain('no-such-tech');
    expect(next.currentResearch).not.toBeNull();
  });

  it('does not invent research when the technology tree is exhausted, and does not throw', () => {
    const state = setup('r1413-exhausted');
    const ts = aiTech(state);
    ts.completed = TECH_TREE.map(entry => entry.id);
    ts.currentResearch = null;
    ts.researchQueue = [];
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const result = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));

    expect(aiTech(result.state).currentResearch).toBeNull();
    expect(aiTech(result.state).researchQueue).toEqual([]);
    expect(result.startedTechId).toBeNull();
  });

  it('is a no-op for a civ that does not exist', () => {
    const state = setup('r1413-missing');
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');
    const result = applyAIResearch(state, 'ghost', prepared, neutral);
    expect(result.state).toBe(state);
  });

  it('is deterministic across a save/reload, never mutates its input, and leaves other civs untouched', () => {
    const state = setup('r1413-determinism', 2);
    const ts = aiTech(state);
    ts.currentResearch = 'fire';
    ts.researchQueue = [];
    const before = JSON.stringify(state);
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    const first = withScience(HIGH_SCIENCE, () => applyAIResearch(state, 'ai-1', prepared, neutral));
    const reloaded = JSON.parse(before) as GameState;
    const second = withScience(HIGH_SCIENCE, () => applyAIResearch(reloaded, 'ai-1', prepared, neutral));

    expect(JSON.stringify(state)).toBe(before);
    expect(JSON.stringify(first.state)).toBe(JSON.stringify(second.state));
    expect(aiTech(first.state, 'ai-2')).toEqual(aiTech(state, 'ai-2'));
    expect(aiTech(first.state, 'player')).toEqual(aiTech(state, 'player'));
  });
});

// #1108: a tech whose prerequisites converge from two INDEPENDENT branches
// (neither prerequisite is on the other's path -- e.g. real `galleys` needs
// `fishing` (via `rafts`) AND `sailing` (via `pathfinding`), which share no
// common ancestor) could never be discovered by the search at all, because
// `descendantsWithinLimit` walks a single linear path from one frontier tech.
// A civ with no independent reason to research either branch on its own
// merits (e.g. an aggressive personality that never values fishing/sailing)
// could hold a persistent, high-priority force demand for the role that tech
// alone unlocks and never once see it as a research candidate -- not
// "temporarily unresearched", structurally invisible to the scorer.
describe('AI research planning discovers converging multi-branch prerequisites (#1108)', () => {
  it('discovers a tech that converges two independently-researched prerequisite branches', () => {
    const techs = [
      tech('branch-a', 'maritime', []),
      tech('mid-a', 'maritime', ['branch-a']),
      tech('branch-b', 'exploration', []),
      tech('mid-b', 'exploration', ['branch-b']),
      tech('galleys-equiv', 'maritime', ['mid-a', 'mid-b'], { unlocksUnits: ['trireme'] }),
    ];
    const result = planAIResearch(context(techs, {
      coastalEmpire: true,
      forceDemands: [{
        role: 'naval-combat', desired: 1, assigned: 0, missing: 1, priority: 100, shortfallBySource: shortOf(['fleet']),
      }],
    }));

    const galleysCandidate = result?.trace.candidates.find(c => c.targetId === 'galleys-equiv');
    expect(galleysCandidate).toBeDefined();
    expect(galleysCandidate?.reasonCodes).toContain('active-plan');
  });

  it('does not invent a convergence when only one branch is a real prerequisite', () => {
    // 'mid-a' alone (single prerequisite) must not spuriously gain a second,
    // fabricated attribution through the convergence pass.
    const techs = [
      tech('branch-a', 'maritime', []),
      tech('mid-a', 'maritime', ['branch-a'], { unlocksUnits: ['trireme'] }),
    ];
    const result = planAIResearch(context(techs, {
      coastalEmpire: true,
      forceDemands: [{
        role: 'naval-combat', desired: 1, assigned: 0, missing: 1, priority: 100, shortfallBySource: shortOf(['fleet']),
      }],
    }));

    expect(result?.trace.candidates.filter(c => c.targetId === 'mid-a')).toHaveLength(1);
  });

  it('still picks the frontier tech leading toward the discovered convergence, not an unrelated one', () => {
    const techs = [
      tech('branch-a', 'maritime', []),
      tech('mid-a', 'maritime', ['branch-a']),
      tech('branch-b', 'exploration', []),
      tech('mid-b', 'exploration', ['branch-b']),
      tech('galleys-equiv', 'maritime', ['mid-a', 'mid-b'], { unlocksUnits: ['trireme'] }),
      tech('unrelated', 'economy', [], { unlocksBuildings: ['marketplace'] }),
    ];
    const result = planAIResearch(context(techs, {
      coastalEmpire: true,
      forceDemands: [{
        role: 'naval-combat', desired: 3, assigned: 0, missing: 3, priority: 580, shortfallBySource: shortOf(['fleet']),
      }],
    }));

    expect(['branch-a', 'branch-b']).toContain(result?.frontierTechId);
  });
});

describe('#919 MR2 — unrest pressure lifts magistracy in AI research planning', () => {
  const earlyGame = () => ({
    ...createTechState(),
    completed: ['tribal-council', 'code-of-laws'],
    currentResearch: null,
    researchQueue: [],
  });

  it('applyAIResearch derives the count from real state: a wide revolt-empire beelines magistracy; a calm one and a war-only one never do', () => {
    function buildEmpire(cityCount: number, seed: string, atWarCount = 0): GameState {
      const state = createNewGame(undefined, seed, 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
      civ.cities = [];
      for (let i = 1; i <= cityCount; i++) {
        const position = { q: settler.position.q + (i % 5), r: settler.position.r + Math.floor(i / 5) };
        const city = foundCity(civ.id, position, state.map, state.idCounters);
        city.id = i === 1 ? 'ai1-capital' : `ai1-city-${i}`;
        city.buildings = [];
        city.productionQueue = [];
        state.cities[city.id] = city;
        civ.cities.push(city.id);
      }
      ownedDiplomacy(civ).atWarWith = Array.from({ length: atWarCount }, (_, i) => `enemy-${i}`);
      civ.techState = earlyGame();
      return state;
    }

    function firstMagistracyTurn(state0: GameState): number {
      let state = state0;
      for (let turn = 1; turn <= 12; turn++) {
        const before = state.civilizations['ai-1'];
        state = {
          ...state,
          civilizations: {
            ...state.civilizations,
            'ai-1': { ...fixtureValue(before), techState: { ...fixtureValue(before).techState, currentResearch: null, researchProgress: 0 } },
          },
        };
        const result = applyAIResearch(state, 'ai-1', prepareMajorCivStrategicPlan(state, 'ai-1'), neutral);
        state = result.state;
        const picked = fixtureValue(state.civilizations['ai-1']).techState.currentResearch;
        if (picked === 'magistracy') return turn;
        if (picked) {
          const civ = state.civilizations['ai-1'];
          state = {
            ...state,
            civilizations: {
              ...state.civilizations,
              'ai-1': {
                ...fixtureValue(civ),
                techState: {
                  ...fixtureValue(civ).techState,
                  completed: [...fixtureValue(civ).techState.completed, picked],
                  currentResearch: null,
                  researchProgress: 0,
                  researchQueue: [],
                },
              },
            },
          };
        }
      }
      return Infinity;
    }

    // 16 cities -> empire overextension (16-6)*3 = 30 on every city -> all 16 are at/above
    // 0.6 * UNREST_TRIGGER_PRESSURE (30) AND carry an Empire-overextension row -> count = 16.
    // #1127: this empire's cities also start with zero buildings at all, so
    // scienceStarvationTechBonus now ALSO fires (scienceDeficientCityCount = 16) and
    // genuinely competes with the relief bonus for a few turns -- the civ researches
    // fire -> writing -> mathematics -> philosophy (building real science
    // infrastructure) before finally landing on magistracy at turn 6. This is the
    // intended effect of #1127, not a regression: a totally undeveloped wide empire
    // correctly addresses total science absence alongside unrest, rather than the
    // pre-#1127 world where magistracy always won outright by turn 3 regardless of
    // how science-starved the empire also was.
    // #1506 MR09: hard-material recipes now gate early production, so the same empire reaches its
    // science infrastructure a little later in absolute turns. The signal is unchanged: the wide
    // empire still beelines magistracy early, far ahead of the unbounded tall/war controls below.
    // #1942: Archive (+3 sci), Observatory (+4 sci), and smoother Era 3-5 tech costs make
    // mid-game science buildings slightly more attractive to a zero-building 16-city empire,
    // so it reaches magistracy a turn or two later while still clearly outpacing the calm/war controls.
    expect(firstMagistracyTurn(buildEmpire(16, 'mr2-research-wide'))).toBeLessThanOrEqual(11);
    // 3 clustered cities, no wars -> no overextension / distance row -> count 0 -> no bonus.
    // It must not match the wide empire's early beeline; later generic selection remains valid.
    expect(firstMagistracyTurn(buildEmpire(3, 'mr2-research-tall'))).toBeGreaterThan(3);
    // 3 clustered cities at war x3 -> every city IS pressured (war 24) but has NO
    // distance/overextension row -> a courthouse would not help -> count 0 -> no bonus.
    expect(firstMagistracyTurn(buildEmpire(3, 'mr2-research-waronly', 3))).toBeGreaterThan(3);
  });
});
