import { describe, expect, it } from 'vitest';
import * as commands from '@/domain/governance/faction-commands.commands';
import * as federalism from '@/domain/governance/faction-federalism.queries';
import * as pressure from '@/domain/governance/faction-pressure.queries';
import * as relief from '@/domain/governance/faction-relief.queries';
import * as system from '@/domain/governance/faction.turn';
import * as model from '@/domain/governance/faction-unrest-model.queries';

const MODULES: Record<string, object> = {
  'faction-unrest-model': model,
  'faction-federalism': federalism,
  'faction-relief': relief,
  'faction-pressure': pressure,
  'faction-commands': commands,
  'faction-system': system,
};

/**
 * #1246: faction-system.ts (918 lines, 49 exports, five responsibilities) was split by responsibility.
 * These pins make the split's public surface explicit: each module's exact runtime export list, so a new
 * export is a deliberate edit here, and nothing quietly grows back into the orchestration module.
 * Dependency direction is pinned separately by the `faction-*` rules in architecture/module-rules.mjs.
 */
const SURFACE: Record<string, string[]> = {
  'faction-unrest-model': [
    'BREAKAWAY_REVOLT_TURNS', 'CONQUEST_UNREST_DURATION', 'MAX_PRESSURE_DISTANCE', 'MAX_PRESSURE_EMPIRE',
    'OVEREXTENSION_FREE_CITIES', 'REVOLT_REBEL_RADIUS', 'REVOLT_UNREST_TURNS', 'UNREST_TRIGGER_PRESSURE', 'canGarrisonCity',
    'createUnrestEvaluationContext',
  ],
  'faction-federalism': [
    'FEDERALISM_LOCK_TURNS', 'FEDERALISM_TECH_ID', 'canToggleFederalism',
    'getFederalismLockedUntilTurn', 'getFederalismRemittanceLoss', 'setFederalismStance',
  ],
  'faction-relief': [
    'BUREAUCRACY_MAX_RELIEF', 'BUREAUCRACY_TECH_ID', 
    'COURTHOUSE_SPRAWL_FLOOR', 
    'RAILWAY_ADMINISTRATION_TECH_ID', 'UNREST_RELIEF_SOURCES',
    'getFederalismReliefAmount',
    'getRegionalCapitalReliefAmount', 'getUnrestReliefRows',
  ],
  'faction-pressure': [
    'computeUnrestPressure', 'getCityHappinessFromBuildings', 'getContagionSpread',
    'getTopUnrestPressureCauses',
    'getUnrestPressureBreakdown',
  ],
  'faction-commands': [
    'CONCESSION_COST_MULTIPLIER', 'CONCESSION_COST_MULTIPLIER_CIVICS', 'CONCESSION_IMMUNITY_TURNS',
    'appeaseFaction', 'concedeToMovement', 'getCityAppeaseCost', 'getConcessionCost',
  ],
  'faction-system': ['processFactionTurn'],
};

/** Helpers that were private before the split and must stay private to their own module. */
const PRIVATE: Array<[module: string, name: string]> = [
  ['faction-relief', 'getOwnedRoadConnectedCities'],
  ['faction-relief', 'getRoadPostNetworkReliefAmount'],
  ['faction-relief', 'getRegionalCapitalCity'],
  ['faction-system', 'spawnRebelUnits'],
  ['faction-system', 'clearEraOneUnrestForCity'],
  ['faction-commands', 'hasCurrentEraCivicsTech'],
];

describe('#1246 — the faction modules keep their audited public surface', () => {
  for (const [module, names] of Object.entries(SURFACE)) {
    it(`${module} exports exactly its responsibility`, () => {
      expect(Object.keys(MODULES[module]!).sort()).toEqual([...names].sort());
    });
  }

  it('no value export is owned by two modules, and the combined surface does not grow unnoticed', () => {
    const values = Object.values(SURFACE).flat();
    expect(new Set(values).size, 'no export is owned by two modules').toBe(values.length);
    expect(values).toHaveLength(37);
  });

  it('helpers that were private before the split stay private', () => {
    for (const [module, name] of PRIVATE) {
      expect(MODULES[module], `${name} must stay private to ${module}`).not.toHaveProperty(name);
    }
  });
});
