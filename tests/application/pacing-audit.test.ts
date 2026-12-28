import { describe, expect, it } from 'vitest';
import { buildPacingAudit } from '@/application/pacing-audit';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { getUnitUsefulLifetimeWarnings } from '@/domain/production/research-pacing.queries';

describe('pacing-audit', () => {
  it('returns audit rows for current techs, units, and buildings', () => {
    const rows = buildPacingAudit();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some(row => row.id === 'warrior')).toBe(true);
    expect(rows.some(row => row.id === 'fire')).toBe(true);
    expect(rows.some(row => row.id === 'workshop')).toBe(true);
  });

  it('derives later unlock eras from the unlocking tech definitions', () => {
    const rows = buildPacingAudit();
    expect(rows.find(row => row.id === 'walls')?.era).toBe(3);
    expect(rows.find(row => row.id === 'observatory')?.era).toBe(4);
    expect(rows.find(row => row.id === 'musketeer')?.era).toBe(5);
  });

  it('reports recommended cost and outlier signals', () => {
    const row = buildPacingAudit().find(candidate => candidate.id === 'herbalist');
    expect(row?.recommendedCost).toBeGreaterThan(0);
    expect(typeof row?.outlier).toBe('boolean');
    expect(typeof row?.outlierReason).toBe('string');
  });

  it('derives meaningful pacing bands for unannotated catalog items instead of defaulting them all to core', () => {
    const rows = buildPacingAudit();

    expect(rows.find(row => row.id === 'granary')?.band).toBe('infrastructure');
    expect(rows.find(row => row.id === 'settler')?.band).toBe('power-spike');
    expect(rows.find(row => row.id === 'banking')?.band).toBe('power-spike');
  });

  it('audits every current building and trainable unit exactly once', () => {
    const productionRows = buildPacingAudit({ era: 1 })
      .filter(row => row.contentType === 'building' || row.contentType === 'unit');
    const actualIds = productionRows.map(row => row.id).sort();
    const expectedIds = [
      ...Object.keys(BUILDINGS),
      ...TRAINABLE_UNITS.map(unit => unit.type),
    ].sort();

    expect(actualIds).toEqual(expectedIds);
  });

  it('reports Settler cost using the requested audit era', () => {
    const era1Settler = buildPacingAudit({ era: 1 }).find(row => row.id === 'settler');
    const era4Settler = buildPacingAudit({ era: 4 }).find(row => row.id === 'settler');

    expect(era1Settler?.currentCost).toBe(24);
    expect(era1Settler?.estimatedTurns).toBe(6);
    expect(era4Settler?.currentCost).toBe(48);
    expect(era4Settler?.estimatedTurns).toBe(5);
  });

  it('has no slower-than-target building or unit outliers after the catalog audit pass', () => {
    const slowOutliers = buildPacingAudit({ era: 1 })
      .filter(row => row.contentType === 'building' || row.contentType === 'unit')
      .filter(row => row.estimatedTurns > row.target.max)
      .map(row => `${row.id}:${row.estimatedTurns}/${row.target.max}`);

    expect(slowOutliers).toEqual([]);
  });
});

describe('tech pacing audit', () => {
  it('reports the legacy one-city baseline separately from the all-era research report', () => {
    const bronze = buildPacingAudit().find(row => row.id === 'bronze-working');

    expect(bronze?.contentType).toBe('tech');
    expect(bronze?.researchProfile).toBe('opening-baseline');
    expect(bronze?.liveBaselineTurns).toBe(bronze?.estimatedTurns);
    expect(bronze?.liveBaselineTurns).toBe(85);
    expect(bronze?.recommendedCost).toBeGreaterThan(0);
  });

  it('marks a non-representative one-city Bronze Working baseline as informationally slow', () => {
    const bronze = buildPacingAudit().find(row => row.id === 'bronze-working');

    expect(bronze?.estimatedTurns).toBe(85);
    expect(bronze?.target).toEqual({ min: 9, max: 11 });
    expect(bronze?.outlier).toBe(true);
    expect(bronze?.outlierReason).toBe('Slower than target window');
  });

  it('keeps all-era research validation in the scenario-aware pacing report, not the legacy one-city audit', () => {
    const slowOutliers = buildPacingAudit()
      .filter(row => row.contentType === 'tech')
      .filter(row => row.researchProfile === 'opening-baseline')
      .filter(row => row.estimatedTurns > row.target.max)
      .map(row => `${row.id}:${row.estimatedTurns}/${row.target.max}`);

    expect(slowOutliers).toContain('bronze-working:85/11');
  });
});

describe('full-catalog pacing outlier gate (Part D, fixes F4)', () => {
  // buildPacingAudit() is deterministic (no RNG) — a single call suffices; sampling would
  // only be needed if per-play RNG affected estimatedTurns, which it does not.
  it('has no pacing outliers across the full tech/building/unit catalog', () => {
    const outliers = buildPacingAudit()
      .filter(row => row.contentType === 'building' || row.contentType === 'unit')
      .filter(row => row.outlier)
      .map(row => `${row.contentType}:${row.id} era ${row.era} — ${row.estimatedTurns}/${row.target.min}-${row.target.max} turns (${row.outlierReason})`);

    expect(outliers).toEqual([]);
  });
});

describe('research unlock useful-lifetime gate', () => {
  const longEraArrivals = new Map(Array.from({ length: 13 }, (_, index) => [index + 1, index * 100]));

  it('derives lifetime only through explicit typed upgrades and leaves the current catalog usable', () => {
    expect(getUnitUsefulLifetimeWarnings({ arrivalTurnByEra: longEraArrivals })).toEqual([]);
  });

  it('excludes only a typed terminal unit and rejects an unrelated same-era unit as a successor', () => {
    const source = { type: 'source', name: 'Source', cost: 10, techRequired: 'era-one', upgradesTo: 'successor' } as any;
    const successor = { type: 'successor', name: 'Successor', cost: 10, techRequired: 'era-three' } as any;
    const unrelated = { type: 'unrelated', name: 'Unrelated', cost: 10, techRequired: 'era-three' } as any;
    const terminal = { type: 'terminal', name: 'Terminal', cost: 10, techRequired: 'era-one', obsoletedByTech: 'era-three' } as any;
    const techs = [
      { id: 'era-one', era: 1 },
      { id: 'era-three', era: 3 },
    ] as any;

    expect(getUnitUsefulLifetimeWarnings({
      units: [source, successor, unrelated, terminal],
      techs,
      arrivalTurnByEra: new Map([[1, 0], [3, 8]]),
      terminalReasons: { terminal: 'Intentional apex.' },
    })).toEqual([]);

    expect(getUnitUsefulLifetimeWarnings({
      units: [source, successor, unrelated, terminal],
      techs,
      arrivalTurnByEra: new Map([[1, 0], [3, 8]]),
    })).toContain('terminal has no explicit upgrade or terminal reason.');
  });

  it('requires a typed domain-transition reason for an explicitly exempt short lifetime', () => {
    const source = { type: 'source', name: 'Source', cost: 40, techRequired: 'era-one', upgradesTo: 'successor' } as any;
    const successor = { type: 'successor', name: 'Successor', cost: 40, techRequired: 'era-two' } as any;
    const techs = [{ id: 'era-one', era: 1 }, { id: 'era-two', era: 2 }] as any;
    const common = { units: [source, successor], techs, arrivalTurnByEra: new Map([[1, 0], [2, 1]]) };

    expect(getUnitUsefulLifetimeWarnings(common)).toContain('source remains useful for 1 turns; needs 20.');
    expect(getUnitUsefulLifetimeWarnings({ ...common, domainTransitionReasons: { source: 'Replaced by a different domain.' } }))
      .toEqual([]);
  });

  it('uses the supplied technology catalog when classifying a source unit\'s pacing band', () => {
    const source = { type: 'source', name: 'Source', cost: 10, techRequired: 'custom-era-one', upgradesTo: 'successor' } as any;
    const successor = { type: 'successor', name: 'Successor', cost: 10, techRequired: 'custom-era-two' } as any;
    const techs = [
      { id: 'custom-era-one', era: 1, pacing: { band: 'marquee' } },
      { id: 'custom-era-two', era: 2 },
    ] as any;

    expect(getUnitUsefulLifetimeWarnings({
      units: [source, successor],
      techs,
      arrivalTurnByEra: new Map([[1, 0], [2, 5]]),
    })).toContain('source remains useful for 5 turns; needs 9.');
  });
});
