import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { getEmpireFlatTechYields } from '@/domain/cities/tech-yields.queries';
import {
  getReferenceEconomyOutput,
  getRepresentativeEmpireOutput,
} from './helpers/pacing-reference-economy';
import { getResearchOutputProfileForEra } from '@/domain/production/research-pacing.queries';
import { simTimeout } from '../helpers/sim-timeout';

describe('pacing reference economy (Part C exact-value pin)', () => {
  // These numbers are captured from a real run of getReferenceEconomyOutput at each era, for
  // both profiles — see tests/systems/helpers/pacing-reference-economy.ts for the derivation
  // methodology and why two profiles exist. If a future MR adds a new tech-yield bonus and this
  // test fails, that is Part C working as designed (see .claude/rules/balance-pacing-and-tech.md's Pacing
  // Regression Prevention section): update BOTH this expectation and the matching
  // RESEARCH_OUTPUT_BY_ERA entry in build-pacing.queries.ts together, with a one-line justification.
  // #591 MR4: eras 7-13 shifted upward. Sacred Council (a milestone national project) is
  // the first building to list `temple` in requiresBuildings, which forces `temple` past
  // the bounded profile's "recently-gated" window (isForcedPrereq in
  // eligibleBuildingIds) at every later era -- temple's own +1 science now counts as
  // active production indefinitely, same as any other prereq chain. This is intentional:
  // a milestone project is buildable forever, so its prerequisite building staying
  // "relevant infrastructure" indefinitely in the reference economy is the correct model,
  // not a leak.
  // #441: Security Bureau now enters the bounded loadout at era 13 through its era-10 gate.
  // That crosses the reference fixture's four-buildings-per-population threshold, adding one
  // worked tile and therefore one science.
  // #693: Bunker makes Walls a forced prerequisite of an Era-8 defensive upgrade. The bounded
  // fixture intentionally retains forced prerequisite chains; at eras 10, 11, and 13 that
  // crosses its four-buildings-per-population threshold and adds one worked-tile science.
  // #694: SAM Site is a newly eligible Era-10 defensive building. It has no direct science
  // yield, but it crosses the same four-buildings-per-population threshold at era 12 and adds
  // one worked-tile science to the catalog-derived bounded reference economy.
  // #1304 (#420 child 3): the Era 5-8 science flats (empiricism, newspaper-press, industrialization, positivism,
  // engineering-exhibition, public-records, shorthand-press) became building-conditioned, so a city that does not own
  // the named building no longer earns them. The 'maximal' profile (the one RESEARCH_OUTPUT_BY_ERA targets) moves by
  // exactly -1 science from era 9 and stays inside the era 10-13 tolerance asserted below, so no cost target changes;
  // the 'bounded' profile (older buildings are not built) loses 3-5 and the 60% representative cohort ~1.7%
  // (948 -> 932 at era 12). Production is unchanged. This is the intended effect, not a retune: the constants in
  // build-pacing.queries.ts are deliberately NOT edited.
  // #1305 (#420 child 4): the Era 9-11 flat yields became building-conditioned with amount-preserving sizes, so the
  // 'maximal' profile (every building built; the one RESEARCH_OUTPUT_BY_ERA targets) is exactly unchanged. The
  // 'bounded' profile loses 2-7 science at eras 10-13 because older buildings are not built there, and the 60%
  // representative cohort moves by -1.4% to +1.5% science and -1.0% to -1.6% production (era 12: 932 -> 941 science,
  // 607 -> 600 production). RESEARCH_OUTPUT_BY_ERA is deliberately not edited.
  // #1340 (#420/#1311): mass-production (+10% production) and parliamentary-reform (+5% production) became
  // +4 production in cities with a Factory and +2 production per forum or courthouse. Science and every persisted tech
  // cost are untouched. The 'maximal' profile (every building built) loses 2-10 production (about 4%) at eras 8-13; the
  // 'bounded' profile moves -4..+2; the 60% representative cohort builds no Factory (its efficiency-ordered
  // infrastructure never reaches a 155-cost building) so it loses about 10.5% production at eras 10-13
  // (496 -> 444, 582 -> 520, 600 -> 536, 678 -> 604). That is the deliberate cost of making the bonus a building
  // decision: an empire that builds Factories earns at least what the percentage gave it, one that does not earns less.
  // #1341 (#420/#1311): rationalism (+5% science) and pragmatism (+5% all) became +1 science per science building and
  // +5 science/+4 production/+3 gold/+3 food in cities with 12 or more buildings. A flat per-building row cannot follow
  // the percentage's growth, and a per-category row can: the 'maximal' profile moves +2 to +3 science at eras 8-13, which
  // stays inside the era 10-13 tolerance below (137/171/200/238 against 135/170/198/236), so RESEARCH_OUTPUT_BY_ERA, every
  // recommended tech cost and every persisted Tech.cost are unchanged (no migration). 'bounded' gains 1-4 science from
  // era 6; the 60% representative cohort gains +3.8%/+3.5%/+2.0%/+1.8% science at eras 10-13 and loses at most 1.5%
  // production (551 -> 572, 715 -> 740, 941 -> 960, 1194 -> 1215; production 444 -> 443, 520 -> 515, 536 -> 530,
  // 604 -> 595) because few of its cities reach 12 buildings. Cities that do reach 12 gain far more than the old 5%.
  // #1315 (#420 follow-up): research-institute, temple/monastery science techs moved to distinct buildings
  // (rocket program, signals bureau, semiconductor fabricator, monastery, shrine) with unchanged amounts, so the
  // 'maximal' profile is exactly unchanged. 'bounded' moves -1 science at eras 10-12 and +8 at era 13 (the newest
  // buildings are inside its recency window there, the research institute is not); the 60% representative cohort
  // moves only at era 10 (570 -> 551, -3.3%). RESEARCH_OUTPUT_BY_ERA is deliberately not edited.
  const expectedBoundedByEra: Record<number, number> = {
    1: 2, 2: 6, 3: 8, 4: 9, 5: 9, 6: 26, 7: 38, 8: 49, 9: 66, 10: 69, 11: 96, 12: 104, 13: 115,
  };
  const expectedMaximalByEra: Record<number, number> = {
    1: 2, 2: 6, 3: 8, 4: 9, 5: 13, 6: 37, 7: 53, 8: 82, 9: 120, 10: 137, 11: 171, 12: 200, 13: 238,
  };

  it.each(Object.entries(expectedBoundedByEra))('era %s bounded-profile reference economy produces the pinned science output', (era, expected) => {
    const output = getReferenceEconomyOutput(Number(era), 'bounded');
    expect(output.science).toBe(expected);
  });

  it.each(Object.entries(expectedMaximalByEra))('era %s maximal-profile reference economy produces the pinned science output', (era, expected) => {
    const output = getReferenceEconomyOutput(Number(era), 'maximal');
    expect(output.science).toBe(expected);
  });

  it('maximal profile output is never lower than bounded profile output at any era (sanity)', () => {
    for (let era = 1; era <= 13; era++) {
      const bounded = getReferenceEconomyOutput(era, 'bounded').science;
      const maximal = getReferenceEconomyOutput(era, 'maximal').science;
      expect(maximal).toBeGreaterThanOrEqual(bounded);
    }
  });

  it('reference economy science output stays monotonic across every era', () => {
    for (const profile of ['bounded', 'maximal'] as const) {
    const outputs = Array.from({ length: 13 }, (_, i) => getReferenceEconomyOutput(i + 1, profile).science);
      for (let i = 1; i < outputs.length; i++) {
        expect(outputs[i], `${profile} era ${i + 2} drops below era ${i + 1}`).toBeGreaterThanOrEqual(fixtureValue(outputs[i - 1]));
      }
    }
  });

  // Guardrail added post-MR13 review: this fixture's building-eligibility logic determines
  // RESEARCH_OUTPUT_BY_ERA, which determines tech costs across an entire era. A logic bug here
  // (e.g. accidentally re-counting buildings, or removing the bounded/maximal distinction) can
  // silently blow up era-over-era growth without any single number looking obviously wrong in
  // isolation — this is exactly what happened during MR13 review (era 12 output was ~2x higher
  // than intended before the two-profile split existed). Cap the era-over-era growth ratio so a
  // future fixture change that produces runaway output fails loudly here, before it cascades
  // into a silent multi-hundred-tech cost retune.
  it('era-over-era output growth ratio stays bounded (regression guardrail)', () => {
    const MAX_GROWTH_RATIO = 3;
    for (const profile of ['bounded', 'maximal'] as const) {
      for (let era = 2; era <= 13; era++) {
        const previous = getReferenceEconomyOutput(era - 1, profile).science;
        const current = getReferenceEconomyOutput(era, profile).science;
        if (previous <= 0) continue;
        const ratio = current / previous;
        expect(ratio, `${profile} era ${era - 1}->${era} growth ratio ${ratio.toFixed(2)}x exceeds ${MAX_GROWTH_RATIO}x`).toBeLessThanOrEqual(MAX_GROWTH_RATIO);
      }
    }
  });

  // Scope note (documented deviation, see PR description): eras 1-9's RESEARCH_OUTPUT_BY_ERA
  // constants predate this fixture and are already load-bearing across many other pinned
  // tests (build-pacing.queries.test.ts, pacing-audit.test.ts). Re-grounding them to this fixture's
  // numbers would require a much larger Part E retune across eras 1-9's tech costs, which is
  // out of MR13/#481's stated non-goal ("not a blanket re-tune of all ~368 tech costs").
  // Eras 10-12 did not exist before this MR (F2), so they get a tight fixture-derived pin;
  // eras 1-9 only get a sanity floor (must still be positive and non-decreasing, already
  // covered by the monotonic test above).
  //
  // Era 10-12 constants target the 'maximal' profile, not 'bounded': tuning against the lower
  // bounded output would let a completionist player (who builds every available building, a
  // real playstyle) blow through late-game tech far faster than the target window — the exact
  // "feels automatic" failure mode the pacing design doc warns against. See the fixture's own
  // top-of-file comment for the full reasoning.
  it('era 10-13 profile constants are tightly derived from the maximal reference economy', () => {
    for (const era of [10, 11, 12, 13]) {
      const profile = getResearchOutputProfileForEra(era);
      const reference = getReferenceEconomyOutput(era, 'maximal');
      expect(Math.abs(profile.outputPerTurn - reference.science)).toBeLessThanOrEqual(3);
    }
  });
});

describe('representative multi-city reference economy', () => {
  // Timeouts below are widened from vitest's 5s/30s defaults (#608): this
  // machine routinely runs several Claude Code worktree agents concurrently,
  // each invoking `yarn test` independently, and this describe block's cohort
  // simulation is CPU-heavy enough to blow past the defaults under that
  // contention even with no code regression. Measured worst observed
  // durations across two contended runs: cohort count 19.1s, empire-flat
  // yields 31.7s, unrounded averages 40.6s, infrastructure ordering 84.9s.
  // Each timeout below is either sized from a loaded full-suite profile by
  // scripts/test-budget.mjs (#2085) or carries roughly 2x headroom over the
  // worst observed value, so it tolerates 2-3 concurrent agents on this hardware.
  // 20.5 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('uses the documented 1/3/5/7/9 cohort count', () => {
    expect(getRepresentativeEmpireOutput(1).cityCount).toBe(1);
    expect(getRepresentativeEmpireOutput(3).cityCount).toBe(2);
    expect(getRepresentativeEmpireOutput(5).cityCount).toBe(3);
    expect(getRepresentativeEmpireOutput(7).cityCount).toBe(4);
    expect(getRepresentativeEmpireOutput(9).cityCount).toBe(5);
  }, simTimeout(10_245));

  it('applies empire-flat yields once after city aggregation', () => {
    const output = getRepresentativeEmpireOutput(10);
    const cityTotals = output.cities.reduce((total, city) => ({
      science: total.science + city.yieldsBeforeEmpireFlat.science,
      production: total.production + city.yieldsBeforeEmpireFlat.production,
    }), { science: 0, production: 0 });
    const flat = getEmpireFlatTechYields(output.completedTechIds);

    expect(output.total).toEqual({
      science: Math.round(cityTotals.science + flat.science),
      production: Math.round(cityTotals.production + flat.production),
    });
  }, 60_000);

  it('derives averages from unrounded empire totals', () => {
    const output = getRepresentativeEmpireOutput(10);
    const cityTotals = output.cities.reduce((total, city) => ({
      science: total.science + city.yieldsBeforeEmpireFlat.science,
      production: total.production + city.yieldsBeforeEmpireFlat.production,
    }), { science: 0, production: 0 });
    const flat = getEmpireFlatTechYields(output.completedTechIds);

    expect(output.averagePerCity).toEqual({
      science: Number(((cityTotals.science + flat.science) / output.cityCount).toFixed(2)),
      production: Number(((cityTotals.production + flat.production) / output.cityCount).toFixed(2)),
    });
  }, 75_000);

  it('orders infrastructure allocation across sensitivity shares', () => {
    const light = getRepresentativeEmpireOutput(10, { infrastructureShare: 0.5 });
    const canonical = getRepresentativeEmpireOutput(10, { infrastructureShare: 0.6 });
    const heavy = getRepresentativeEmpireOutput(10, { infrastructureShare: 0.7 });
    const allocated = (output: typeof canonical) => output.cities
      .reduce((sum, city) => sum + city.infrastructureProductionAllocated, 0);

    expect(allocated(light)).toBeLessThan(allocated(canonical));
    expect(allocated(canonical)).toBeLessThan(allocated(heavy));
  }, 150_000);

  // 58.8 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  // 77.3 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('pins the canonical 60% representative profile for eras 10-13', () => {
    const outputs = [10, 11, 12, 13].map(era => {
      const output = getRepresentativeEmpireOutput(era);
      return {
        era,
        cityCount: output.cityCount,
        total: output.total,
        averagePerCity: output.averagePerCity,
      };
    });

    expect(outputs).toEqual([
      // MR3's deterministic all-era cost table changes when representative
      // infrastructure becomes available, so this timeline-derived diagnostic
      // is deliberately repinned alongside the report's scenario gates.
      { era: 10, cityCount: 5, total: { science: 558, production: 500 }, averagePerCity: { science: 111.6, production: 100 } },
      { era: 11, cityCount: 5, total: { science: 700, production: 530 }, averagePerCity: { science: 140, production: 106 } },
      { era: 12, cityCount: 5, total: { science: 960, production: 565 }, averagePerCity: { science: 192, production: 113 } },
      { era: 13, cityCount: 5, total: { science: 1215, production: 630 }, averagePerCity: { science: 243, production: 126 } },
    ]);
    // Runs the representative multi-city simulation for four eras; ~21s locally
    // but exceeds the old 60s ceiling on a loaded CI runner (times out on main
    // too). Matches the 150s override its sibling infra-sensitivity test above
    // already carries. Assertions are unchanged.
  }, simTimeout(38_643));

  it('keeps maximal as the era 10-13 target while representative is diagnostic', () => {
    for (const era of [10, 11, 12, 13]) {
      const profile = getResearchOutputProfileForEra(era);
      const maximal = getReferenceEconomyOutput(era, 'maximal');

      expect(Math.abs(profile.outputPerTurn - maximal.science)).toBeLessThanOrEqual(3);
    }
  });
});
