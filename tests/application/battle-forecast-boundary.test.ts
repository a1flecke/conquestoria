import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findViewerBoundaryViolations } from '../helpers/viewer-safety-boundaries';

describe('#1135 — player surfaces reach the battle forecast only through its viewer projection', () => {
  const rawImport = "import { forecastCombat } from '@/domain/combat/battle-forecast.queries';\n";

  it('rejects a UI, input or controller module importing the omniscient forecast', () => {
    for (const file of ['src/adapters/ui/some-panel.ts', 'src/adapters/input/tap.ts', 'src/application/controllers/map-interaction-controller.ts']) {
      expect(findViewerBoundaryViolations(file, rawImport).map(v => v.rule)).toContain('raw-battle-forecast');
    }
  });

  it('allows the projection itself and the systems layer', () => {
    expect(findViewerBoundaryViolations('src/application/view-models/battle-forecast-projection.ts', rawImport)).toEqual([]);
    expect(findViewerBoundaryViolations('src/engine/ai/ai-tactics.ts', rawImport).filter(v => v.rule === 'raw-battle-forecast')).toEqual([]);
  });
});

describe('#1213 — the air-strike forecast follows the same boundary and is never an executor', () => {
  const rawImport = "import { forecastAirStrike } from '@/domain/combat/air-strike-forecast.queries';\n";

  it('rejects UI, input or controller modules importing the omniscient air-strike forecast', () => {
    for (const file of ['src/adapters/ui/some-panel.ts', 'src/adapters/input/tap.ts', 'src/application/controllers/map-interaction-controller.ts']) {
      expect(findViewerBoundaryViolations(file, rawImport).map(v => v.rule)).toContain('raw-battle-forecast');
    }
  });

  it('allows only its own viewer projection', () => {
    expect(findViewerBoundaryViolations('src/application/view-models/air-strike-forecast-projection.ts', rawImport)).toEqual([]);
  });

  it('neither the forecast nor its projection can execute or write a strike', () => {
    for (const file of ['src/domain/combat/air-strike-forecast.queries.ts', 'src/application/view-models/air-strike-forecast-projection.ts']) {
      const source = readFileSync(join(process.cwd(), file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(source, file).not.toMatch(/\bresolveAirStrike\s*\(|\bapplyCombatOutcomeToState\b|\bsession\.|\.commit\(|Math\.random|\bcreateRng\b|\bwithAirStrain\b/);
    }
  });

  it('there is exactly one interception ordering: the forecast and the strike share the same helpers', () => {
    const ops = readFileSync(join(process.cwd(), 'src/systems/air-operations-system.ts'), 'utf8');
    const ui = readFileSync(join(process.cwd(), 'src/application/view-models/air-strike-forecast-projection.ts'), 'utf8');
    expect(ops).toMatch(/selectInterceptor[\s\S]*pickStrongestInterceptor/);
    expect(ui).toContain('pickStrongestInterceptor');
    expect(ui).toContain('canInterceptIncomingStrike');
    expect(ui).not.toMatch(/interceptionStrengthMultiplier/);
  });
});

describe('#2464 — combat-forecast-estimate is strictly pure, viewer-safe, and never dispatches commands', () => {
  it('never imports raw battle-forecast, never dispatches commands, and never mutates state or live RNG', () => {
    const file = 'src/application/view-models/combat-forecast-estimate.ts';
    const raw = readFileSync(join(process.cwd(), file), 'utf8');
    expect(findViewerBoundaryViolations(file, raw)).toEqual([]);
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(
      /\bdispatchCommand\b|\bresolveUnitCityBombardment\s*\(|\bresolveCombat\s*\(|\bapplyCombatOutcomeToState\b|\bsession\.|\.commit\(|Math\.random|\bcreateRng\b|\bdrawFromSimulationRngState\b/,
    );
  });
});
