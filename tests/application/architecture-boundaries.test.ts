import { fixtureValue } from '../helpers/fixture-value';
import { beforeEach, describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync as spawnProcess } from 'node:child_process';
import { rawImportsOf } from './architecture/import-graph';
import * as crisisSystem from '@/systems/crisis-system';
import * as cities from '@/domain/cities';
import * as productionCost from '@/domain/production/production-cost.queries';
import * as espionageSystem from '@/systems/espionage-system';
import * as diplomacySystem from '@/domain/diplomacy/diplomacy.commands';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  findAttackContractViolations,
  findResolveCombatStateArgViolations,
  EXPECTED_EXEMPTIONS,
} from '../helpers/attack-contract-boundaries';
import {
  VIEWER_BOUNDARY_RULES,
  findViewerBoundaryViolations,
} from '../helpers/viewer-safety-boundaries';
import { simTimeout } from '../helpers/sim-timeout';

// Bound the work inside a single test independently of CPU contention. The
// determinism check needs two independent processes to compare their output.
let launches = 0;
beforeEach(() => { launches = 0; });
function spawnSync(command: string, args: string[], options: { cwd?: string; encoding: 'utf8' }) {
  expect(++launches, 'Separate independent CLI scenarios into individual cases').toBeLessThanOrEqual(2);
  return spawnProcess(command, args, options);
}

it('loads runtime export surfaces during collection, outside individual test deadlines', () => {
  const path = resolve(__dirname, 'architecture-boundaries.test.ts');
  const imports = rawImportsOf(path, readFileSync(path, 'utf8'));
  expect(imports.filter(edge => edge.dynamic && !edge.typeOnly).map(edge => edge.specifier)).toEqual([]);
});

const main = readFileSync(resolve(__dirname, '../../src/main.ts'), 'utf8');

describe('composition root boundaries', () => {
  it('main.ts stays a composition root, not an application', () => {
    expect(main.split('\n').length).toBeLessThan(150);
  });

  it('main.ts registers no event handlers and owns no mutable state', () => {
    expect(main).not.toMatch(/\bbus\.on\(/);
    expect(main).not.toMatch(/^let /m);
    expect(main).not.toMatch(/window\.addEventListener\(/);
  });

  it('only main.ts constructs concrete platform services', () => {
    expect(main).toContain('new AudioContext()');
    expect(main).toContain('new RenderLoop(');
  });
});

/**
 * Strips `//` and `/* *​/` comments so the checks below match real code, not
 * prose describing it. Two of the eight controller files (as of #787 phase
 * 11) have a docblock literally explaining "substitutes for N distinct
 * `document.getElementById(...)` calls" -- without stripping, the plan's
 * original raw-text regex would flag that sentence as a violation.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

it('controllers depend on ports, not on RenderLoop/AudioSystem/document', () => {
  // #787 phase 11: the plan's original regex (`.not.toMatch(/from '@\/adapters\/renderer\/render-loop'/)`)
  // also doesn't distinguish `import type { RenderLoop } from ...` from a
  // value import of the same path -- every one of these files legitimately
  // has a *type-only* RenderLoop/AudioSystem import for a narrow `Pick<>`
  // dep (established since Phase 8/9), so the plan's literal regex would
  // have failed on all eight files immediately. This checks per-line
  // instead: any line mentioning either module must start with `import type`.
  const dir = resolve(__dirname, '../../src/application/controllers');
  for (const file of readdirSync(dir).filter(f => f.endsWith('.ts'))) {
    const source = readFileSync(resolve(dir, file), 'utf8');
    for (const line of source.split('\n')) {
      if (line.includes("from '@/adapters/renderer/render-loop'") || line.includes("from '@/adapters/audio/audio-system'")) {
        expect(line, `${file}: ${line}`).toMatch(/^import type /);
      }
    }
    expect(stripComments(source), file).not.toMatch(/\bdocument\.getElementById\(/);
  }
});

it('the movement family has exactly one low-level position executor (#1025)', () => {
  // resolveUnitMoveIntent + executeValidatedUnitMove is the canonical movement
  // contract (see .claude/rules/movement-actions.md). The low-level movers
  // (moveUnitWithZoneOfControl / moveUnit) may only be called from the module
  // that defines them and the module that owns the executor -- anything else is
  // an alternate executor and must either route through the resolver or carry a
  // `movement-contract-exempt: <reason>` marker on the call line.
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.ts') ? [full] : [];
    });
  }
  const srcRoot = resolve(__dirname, '../../src');
  const sanctioned = new Set([
    resolve(srcRoot, 'domain/units/low-level-move.commands.ts'),
    resolve(srcRoot, 'domain/units/movement.commands.ts'),
  ]);
  const callPattern = /moveUnitWithZoneOfControl\(|(^|[^.A-Za-z_])moveUnit\(/;
  const offenders: string[] = [];
  for (const file of walk(srcRoot)) {
    if (sanctioned.has(file)) continue;
    const source = readFileSync(file, 'utf8');
    source.split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      if (!callPattern.test(code)) return;
      if (line.includes('movement-contract-exempt')) return;
      offenders.push(`${file.slice(srcRoot.length + 1)}:${i + 1}  ${line.trim()}`);
    });
  }
  expect(offenders, offenders.join('\n')).toEqual([]);
});

it('#1247 — viewer-scoped tile visibility is queried through fog-of-war helpers', () => {
  // The visibility representation lives in src/domain/visibility
  // (`getVisibility` / `isVisible` / `isFog`). Only the canonical writers the
  // issue names may index `visibility.tiles[...]`; every viewer-scoped query
  // must go through a helper, so changing the representation is no longer a
  // wide, silent edit (#1013 measured the direct reads; #1247 removed them).
  const CANONICAL_WRITERS = new Set([
    'systems/espionage-turn.ts',
    'engine/turn/round-phases/espionage.ts',
  ]);
  const pattern = /\.visibility[!?]?\.tiles[!?]?\s*\[/;
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.ts') ? [full] : [];
    });
  }
  const srcRoot = resolve(__dirname, '../../src');
  const offenders: string[] = [];
  for (const file of walk(srcRoot)) {
    const rel = file.slice(srcRoot.length + 1);
    if (CANONICAL_WRITERS.has(rel)) continue;
    stripComments(readFileSync(file, 'utf8')).split('\n').forEach((line, i) => {
      if (pattern.test(line)) offenders.push(`${rel}:${i + 1}  ${line.trim()}`);
    });
  }
  expect(offenders, offenders.join('\n')).toEqual([]);
});

describe('#1010 — the unit movement files keep one job each', () => {
  const units = resolve(__dirname, '../../src/domain/units');
  const read = (name: string) => readFileSync(resolve(units, name), 'utf8');

  /** All `from '…'` module specifiers in a source file, resolved to a bare basename. */
  function importsOf(name: string): string[] {
    const src = read(name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    return [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)]
      .map(m => m[1]!)
      .map(spec => spec.replace(/^\.\//, '').replace(/\.ts$/, ''));
  }

  const MOVEMENT_FILES = [
    'movement-cost.queries', 'movement-legality.queries', 'pathfinding.queries', 'movement-validation.queries',
    'movement-range.queries', 'movement.commands', 'unit-creation.commands', 'unit-reset.turn', 'healing.queries',
    'healing.commands', 'order-state.queries', 'low-level-move.commands', 'zone-of-control.queries',
  ];

  it('the tap explainer is a view model that asks the resolver: it holds no legality of its own', () => {
    // The layer check keeps every system and domain file from importing it.
    const explainer = readFileSync(resolve(__dirname, '../../src/application/view-models/unit-movement-explainer.ts'), 'utf8');
    expect(explainer).toMatch(/import \{[^}]*\bresolveUnitMoveIntent\b[^}]*\} from '@\/domain\/units';/);
  });

  it('the movement files form an acyclic import graph (incl. zone of control)', () => {
    const graph = new Map(MOVEMENT_FILES.map(n => [n, importsOf(`${n}.ts`).filter(s => MOVEMENT_FILES.includes(s))]));
    expect([...graph.values()].flat().length, 'the graph must have edges to check').toBeGreaterThan(5);
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const visit = (n: string) => {
      if (state.get(n) === 'done') return;
      if (state.get(n) === 'visiting') { cycles.push([...stack.slice(stack.indexOf(n)), n].join(' → ')); return; }
      state.set(n, 'visiting');
      stack.push(n);
      for (const dep of graph.get(n) ?? []) visit(dep);
      stack.pop();
      state.set(n, 'done');
    };
    for (const n of MOVEMENT_FILES) visit(n);
    expect(cycles, cycles.join('\n')).toEqual([]);
  });

  it('layering: cost and legality know no other movement file; pathfinding knows only cost; validation no range', () => {
    const movementImports = (name: string) => importsOf(`${name}.ts`).filter(s => MOVEMENT_FILES.includes(s));
    expect(movementImports('movement-cost.queries')).toEqual([]);
    expect(movementImports('movement-legality.queries')).toEqual([]);
    expect(movementImports('pathfinding.queries')).toEqual(['movement-cost.queries']);
    expect(movementImports('movement-validation.queries')).not.toContain('movement-range.queries');

    // The catalog leaf pulls in no other system module (types + two data leaves only).
    expect(importsOf('../roster/unit-definitions.catalog.ts').filter(s =>
      !['@/core/types', 'pirate-hulls.catalog', 'barbarian-eligibility.catalog'].includes(s))).toEqual([]);
  });

  it('binary-heap is a pure leaf; pathfinding may depend on it', () => {
    // #1042 MR5: findPath's open set. Generic, not part of the #1010 movement decomposition: it must import nothing
    // at all (types are structural). If it ever genuinely needs @/core/types, relax this to
    // `.toEqual(['@/core/types'])` — never to allow a domain or application import.
    expect(rawImportsOf('binary-heap.ts', readFileSync(resolve(__dirname, '../../src/kernel/binary-heap.ts'), 'utf8'))).toEqual([]);
    expect(importsOf('pathfinding.queries.ts')).toContain('@/kernel/binary-heap');
  });

  it('the context makes the resolver and executor public, and never the validated-command executor or the guarded low-level movers', () => {
    const index = read('index.ts');
    for (const name of ['resolveUnitMoveIntent', 'executeUnitMove']) {
      expect(index, `units must export ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(index).not.toMatch(/\bexecuteValidatedUnitMove\b|\bmoveUnit\b|terrainCostForParams|hasRoadMovementDiscount/);
    // The one mover the index does re-export has one caller outside the context: the ocean-only pirate armada.
    const srcRoot = resolve(__dirname, '../../src');
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = resolve(dir, entry.name);
      return entry.isDirectory() ? walk(full) : entry.name.endsWith('.ts') ? [full] : [];
    });
    expect(walk(srcRoot).filter(file => !file.startsWith(units)
      && /\bmoveUnitWithZoneOfControl\b/.test(stripComments(readFileSync(file, 'utf8')))).map(file => file.slice(srcRoot.length + 1)))
      .toEqual(['systems/pirate-behavior.ts']);
  });

  it('the leaf files stay leaves', () => {
    const others = (name: string, allowed: string[]) => importsOf(name).filter(s => !allowed.includes(s));
    const TYPES = ['@/core/types', '@/core/types/unit-type', '@/core/types/resources', '@/kernel/hex', 'unit.types'];
    // Pure data / pure rules: types only.
    for (const leaf of ['../roster/unit-descriptions.catalog.ts', 'healing.queries.ts', 'order-state.queries.ts']) {
      expect(importsOf(leaf).filter(s => !TYPES.includes(s) && !s.startsWith('@/core/types')), `${leaf} must be a types-only leaf`).toEqual([]);
    }
    expect(others('healing.commands.ts', [...TYPES, 'healing.queries'])).toEqual([]);
    // Creation reads the catalog and the owner's movement bonus. `kernel/immutability` is imported for the `Draft`
    // type only: `createUnit` returns a unit its caller may still finish (#1976).
    expect(others('unit-creation.commands.ts',
      [...TYPES, '@/kernel/ids', '@/kernel/immutability', '@/domain/civs', '@/domain/roster', 'movement-bonus.queries'])).toEqual([]);
    // #883: the depleted-fleet movement penalty feeds the one per-turn allowance, so the reset reads the endurance leaf.
    expect(others('unit-reset.turn.ts', [...TYPES, '@/domain/roster', 'naval-endurance.queries'])).toEqual([]);
    // #884: air readiness may read the naval leaf (a carrier's #883 state) and nothing heavier.
    expect(others('air-readiness.queries.ts',
      [...TYPES, '@/kernel/owner-kind', '@/domain/roster', 'naval-endurance.queries'])).toEqual([]);
    expect(others('naval-endurance.queries.ts', [...TYPES, '@/kernel/owner-kind', '@/domain/roster'])).toEqual([]);
    // The guarded movers depend only on zone-of-control (for the ZoC stop) and types.
    expect(others('low-level-move.commands.ts', [...TYPES, 'zone-of-control.queries'])).toEqual([]);
  });

  it('healing never reads a treaty, territory or diplomacy fact: passage and support are different questions (#870)', () => {
    for (const file of ['healing.queries.ts', 'healing.commands.ts', 'rest.queries.ts']) {
      const healing = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(healing, file).not.toMatch(/open_borders|alliance|treat|territorial|diplomacy|classifyLandSupply|\.owner\b/);
    }
  });

  it('exactly one implementation of the blocking predicate and the road-discount predicate', () => {
    function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const full = resolve(dir, e.name);
        return e.isDirectory() ? walk(full) : e.name.endsWith('.ts') ? [full] : [];
      });
    }
    const files = walk(resolve(__dirname, '../../src'));
    const defsOf = (re: RegExp) => files.filter(f => re.test(readFileSync(f, 'utf8')))
      .map(f => f.slice(resolve(__dirname, '../../src').length + 1));
    expect(defsOf(/function getBlockingMapEntityAt\(/)).toEqual(['domain/units/movement-legality.queries.ts']);
    expect(defsOf(/function hasRoadMovementDiscount\(/)).toEqual(['domain/units/movement-cost.queries.ts']);
    // the pre-#1010 dead duplicate is gone
    expect(defsOf(/function getRoadMovementDiscount\(/)).toEqual([]);
  });

  // The only-imported-by guard on low-level-move.commands is enforced declaratively in
  // architecture/module-rules.mjs (unit-low-level-move-only-imported-by-executors, #1981).
});

describe('#1012 — crisis-system decomposition boundaries', () => {
  // The import-direction rules (leaf, acyclic, no UI/renderer reach) are in architecture/module-rules.mjs and the
  // single dispatch seam is in tests/application/architecture/rules.ts (#1241, #2056). Only the barrel's export surface — a runtime-semantic
  // check, not an import-graph fact — stays here.
  it('crisis-system.ts stays a barrel: re-exports the full pre-split public surface', () => {
    const mod = crisisSystem;
    const PRE_SPLIT_PUBLIC = [
      'CRISIS_PRESSURE_FLOOR', 'EXTERNAL_THREAT_RECENCY_TURNS', 'CONTAGION_GROUP_RANGE',
      'OUTBREAK_CURE_IMMUNITY_TURNS', 'OUTBREAK_CURE_IMMUNITY_TURNS_EPIDEMIC_CONTROL', 'cureImmunityWindow',
      'countUnrestGroups', 'countActiveCrisesForCiv', 'AI_CRISIS_WORLD_CAP', 'processCrisisScheduler',
      'getFamineFragility', 'getOutbreakSeverityMultiplier', 'getCatastropheRecoveryMultiplier',
      'getCrisisYieldMultiplier', 'FAMINE_CONTAINMENT_SURPLUS_TURNS', 'processCrisisTurn',
      'applyQuarantine', 'applyRemedy', 'applyEmpireContainment', 'resolveCrisis', 'handleCityLeftCiv',
    ];
    for (const name of PRE_SPLIT_PUBLIC) {
      expect(mod, `crisis-system barrel must re-export ${name}`).toHaveProperty(name);
    }
  });
});

// #990 event-chain engine boundaries (domain-free staged-lifecycle-engine, acyclic graph,
// leaf constraints, no UI/renderer engine imports) live in architecture/module-rules.mjs, and
// event-chain-lifecycle's single dispatch seam lives in tests/application/architecture/rules.ts (#1981).

describe('#993 — big-moment queue engine boundaries', () => {
  // Forbidden-import rules (big-moment-queue-is-domain-free and
  // turn-flow-does-not-bypass-ceremony-for-victory) live in architecture/module-rules.mjs (#1981).
  const root = resolve(__dirname, '../..');
  function read(relPath: string): string {
    return readFileSync(resolve(root, relPath), 'utf8');
  }
  function importsModuleSpecifier(source: string, specifier: string): boolean {
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`from\\s+'${escaped}'`).test(source);
  }

  it('every queue the ceremony coordinator owns consumes the one shared engine', () => {
    for (const file of [
      'src/application/controllers/wonder-discovery-queue.ts',
      'src/application/controllers/legendary-wonder-completion-queue.ts',
      'src/application/controllers/ceremony-coordinator.ts',
    ]) {
      expect(
        importsModuleSpecifier(read(file), '@/application/big-moment-queue'),
        `${file} must import the shared big-moment-queue engine rather than re-implementing its own sequencing loop`,
      ).toBe(true);
    }
  });

  it('turn-presentation routes victory through ceremonies.enqueueVictory', () => {
    expect(read('src/application/controllers/turn-presentation.ts')).toContain('ceremonies.enqueueVictory(');
  });
});

describe('#1002 — player-facing modules stay behind the viewer projection', () => {
  const repoRoot = resolve(__dirname, '../..');

  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.tsx?$/.test(entry.name) ? [full] : [];
    });
  }

  const playerFacingFiles = [
    ...['src/adapters/ui', 'src/application', 'src/adapters/renderer', 'src/adapters/input'].flatMap(dir => walk(resolve(repoRoot, dir))),
    resolve(repoRoot, 'src/main.ts'),
  ].map(file => file.slice(repoRoot.length + 1));

  it('rejects realistic regressions (fixture sources)', () => {
    // A #989-style rival panel reading the AI's private intent straight off state.
    const rivalPanel = [
      "import type { GameState } from '@/core/types';",
      'export function rivalLine(state: GameState, rivalId: string): string {',
      '  const intent = state.opponentAI?.nationalIntentByCiv[rivalId]?.current;',
      "  return intent === 'dominate' ? 'Your rival is pursuing conquest.' : '';",
      '}',
    ].join('\n');
    expect(findViewerBoundaryViolations('src/adapters/ui/rival-panel.ts', rivalPanel))
      .toEqual([expect.objectContaining({ rule: 'ai-internals', line: 3 })]);

    // A renderer importing an AI module to decorate enemy armies.
    const overlay = "import { planTheaterOffensive } from '@/engine/ai/ai-theater-planner';\n";
    expect(findViewerBoundaryViolations('src/adapters/renderer/war-overlay.ts', overlay))
      .toEqual([expect.objectContaining({ rule: 'ai-modules' })]);

    // An input handler surfacing the omniscient movement resolver's copy.
    const tapHandler = [
      "import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';",
      'export const why = (s: never, id: string, to: never) => {',
      "  const r = resolveUnitMoveIntent(s, id, to, { actor: 'player', civId: 'x' });",
      "  return r.ok ? '' : r.message;",
      '};',
    ].join('\n');
    expect(findViewerBoundaryViolations('src/adapters/input/quick-move.ts', tapHandler).map(v => v.rule))
      .toEqual(['raw-movement-resolver', 'raw-movement-resolver']);

    // Comments describing the rule are not violations; systems code is out of scope.
    expect(findViewerBoundaryViolations('src/adapters/ui/notes.ts', '// never read state.opponentAI here\n')).toEqual([]);
    expect(findViewerBoundaryViolations('src/systems/strategic-warning-system.ts', rivalPanel)).toEqual([]);
  });

  it('the current tree has no violations', () => {
    const violations = playerFacingFiles.flatMap(file =>
      findViewerBoundaryViolations(file, readFileSync(resolve(repoRoot, file), 'utf8')));
    expect(violations.map(v => `${v.file}:${v.line} [${v.rule}] ${v.text}`)).toEqual([]);
  });

  it('every allowlist entry is still needed (no stale exemptions)', () => {
    for (const spec of VIEWER_BOUNDARY_RULES) {
      for (const file of Object.keys(spec.allow)) {
        const source = readFileSync(resolve(repoRoot, file), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        expect(spec.pattern.test(source), `${spec.rule}: ${file} no longer needs its exemption`).toBe(true);
      }
    }
  });
});

describe('#1008 — city and production decomposition boundaries', () => {
  const citiesDir = resolve(__dirname, '../../src/domain/cities');
  const read = (name: string) => readFileSync(resolve(citiesDir, name), 'utf8');

  /** All module specifiers a file of `src/domain/cities/` imports, a sibling reduced to its bare name. */
  function importsOf(name: string): string[] {
    const src = read(name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    return [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)]
      .map(m => m[1]!)
      .map(spec => spec.replace(/^\.\//, ''));
  }

  /** The files of `src/domain/production/` a domain file imports, without the `./`. */
  const production = resolve(__dirname, '../../src/domain/production');
  function productionImportsOf(name: string): string[] {
    const src = readFileSync(resolve(production, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    return [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map(m => m[1]!);
  }

  const CITY_MODULES = readdirSync(citiesDir)
    .filter(name => name.endsWith('.ts') && name !== 'index.ts')
    .map(name => name.replace(/\.ts$/, ''));

  it('the building and unit catalogs hold data: they import types and other contexts, never another production file', () => {
    for (const file of ['buildings.catalog.ts', 'trainable-units.catalog.ts']) {
      const siblings = productionImportsOf(file).filter(spec => spec.startsWith('.'));
      expect(siblings, `${file} must import only production types from its own context`).toEqual(['./production.types']);
    }
    // The unit catalog is the only catalog that needs the combat-role metadata, which the roster context holds.
    expect(productionImportsOf('trainable-units.catalog.ts')).toContain('@/domain/roster');
    expect(productionImportsOf('buildings.catalog.ts')).not.toContain('@/domain/roster');
  });

  it('names and icons read the catalogs, never the cost model or city healing', () => {
    const imports = productionImportsOf('production-labels.view.ts');
    for (const forbidden of ['./production-cost.queries', './local-infrastructure.queries']) {
      expect(imports, `labels must not import ${forbidden}`).not.toContain(forbidden);
    }
    expect(imports).toContain('./buildings.catalog');
    expect(imports).toContain('./trainable-units.catalog');
  });

  it('availability does not import the turn, prices or names', () => {
    expect(importsOf('availability.queries.ts')).not.toContain('city.turn');
    expect(importsOf('availability.queries.ts')).toContain('coast.queries');
    for (const forbidden of ['getProductionCostForItem', 'getProductionDisplayName', 'getLocalCityHealingBonus']) {
      expect(read('availability.queries.ts'), `availability must not use ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('the cost model reads the catalogs and does not import names or icons', () => {
    const imports = productionImportsOf('production-cost.queries.ts');
    expect(imports).not.toContain('./production-labels.view');
    expect(imports).toContain('./buildings.catalog');
    expect(imports).toContain('./trainable-units.catalog');
    expect(imports).toContain('./local-infrastructure.queries');
  });

  it('founding and the coast queries are leaf-ward: they import no availability, turn or production code', () => {
    for (const file of ['city-founding.commands.ts', 'coast.queries.ts']) {
      const imports = importsOf(file);
      for (const forbidden of ['city.turn', 'availability.queries', '@/domain/production']) {
        expect(imports, `${file} must not import ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it('turn orchestration may consume the domain transitions but never names or icons', () => {
    // #1934: the coastal check reaches the turn through the availability queries' queue-head rule, which rush-buy shares.
    expect(importsOf('city.turn.ts')).toContain('availability.queries');
    expect(importsOf('city.turn.ts')).toContain('@/domain/production');
    for (const forbidden of ['getProductionDisplayName', 'getProductionIconForItem', 'describeDroppedProductionItem']) {
      expect(read('city.turn.ts'), `the turn must not use ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('the city modules form an acyclic import graph', () => {
    expect(CITY_MODULES).toContain('city.turn');
    const graph = new Map(CITY_MODULES.map(n => [n, importsOf(`${n}.ts`).filter(s => CITY_MODULES.includes(s))]));
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const visit = (n: string) => {
      if (state.get(n) === 'done') return;
      if (state.get(n) === 'visiting') { cycles.push([...stack.slice(stack.indexOf(n)), n].join(' → ')); return; }
      state.set(n, 'visiting');
      stack.push(n);
      for (const dep of graph.get(n) ?? []) visit(dep);
      stack.pop();
      state.set(n, 'done');
    };
    for (const n of CITY_MODULES) visit(n);
    expect(cycles, cycles.join('\n')).toEqual([]);
  });

  it('the city and cost-model internals stay private', () => {
    expect(cities).toHaveProperty('processCity');
    // Helpers that were private before the split must stay private.
    expect(cities).not.toHaveProperty('requiresResource');
    for (const internal of [
      'getBuildingDiscountMultiplier', 'getTechCostDiscountMultiplier',
      'getNationalProjectDiscountMultiplier', 'normalizeProductionEra', 'NP_PRODUCTION_DISCOUNTS',
    ]) {
      expect(productionCost, `${internal} must stay internal to the cost model`).not.toHaveProperty(internal);
    }
  });

  it('pricing has exactly one implementation, and the state-derived context consumes it directly', () => {
    function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const full = resolve(dir, e.name);
        return e.isDirectory() ? walk(full) : e.name.endsWith('.ts') ? [full] : [];
      });
    }
    const srcRoot = resolve(__dirname, '../../src');
    const defsOf = (re: RegExp) => walk(srcRoot).filter(f => re.test(readFileSync(f, 'utf8')))
      .map(f => f.slice(srcRoot.length + 1));
    expect(defsOf(/export function getProductionCostForItem\(/)).toEqual(['domain/production/production-cost.queries.ts']);
    // city-production-cost.queries.ts is the canonical GameState -> context adapter (#984);
    // it must read the pricing core from the production context, not through another context.
    const contextImports = read('city-production-cost.queries.ts');
    expect(contextImports).toContain("from '@/domain/production'");
    expect(importsOf('city-production-cost.queries.ts')).not.toContain('city.turn');
  });

  it('presentation is consumed from the presentation module, not the simulation barrel', () => {
    const repoRoot = resolve(__dirname, '../..');
    const presentationConsumers = [
      'src/application/notification-routes/empire-routes.ts',
      'src/adapters/ui/city-panel-building-icon.ts',
      'src/adapters/ui/city-panel-production.ts',
      'src/application/controllers/city-panel-actions-controller.ts',
    ];
    for (const file of presentationConsumers) {
      const source = readFileSync(resolve(repoRoot, file), 'utf8');
      expect(source, `${file} must import production names and icons from the production context`).toContain("from '@/domain/production'");
    }
  });
});

describe('#1009 — espionage-system decomposition boundaries', () => {
  const sys = resolve(__dirname, '../../src/systems');
  const readSys = (name: string) => readFileSync(resolve(sys, name), 'utf8');

  function importsOf(name: string): string[] {
    const src = readSys(name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    return [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)]
      .map(m => m[1]!)
      .map(spec => spec.replace(/^@\/systems\//, './').replace(/^\.\//, '').replace(/\.ts$/, ''));
  }

  const ESPIONAGE_MODULES = [
    'espionage-catalog',
    'espionage-state',
    'espionage-probability',
    'espionage-spy-lifecycle',
    'espionage-counterintel',
    'espionage-missions',
    'espionage-interrogation',
    'espionage-turn',
    'espionage-presentation',
    'espionage-remote-targets',
  ];

  const siblingsOnly = (name: string) => importsOf(name).filter(s => ESPIONAGE_MODULES.includes(s));

  it('catalog/state/counterintel/interrogation are leaf-ward and reach no app/ui/renderer', () => {
    expect(siblingsOnly('espionage-catalog.ts'), 'catalog must import no sibling').toEqual([]);
    expect(siblingsOnly('espionage-counterintel.ts')).toEqual([]);
    expect(siblingsOnly('espionage-interrogation.ts')).toEqual([]);
    expect(siblingsOnly('espionage-state.ts')).toEqual(['espionage-catalog']);
    for (const name of [
      'espionage-catalog.ts', 'espionage-state.ts', 'espionage-probability.ts',
      'espionage-counterintel.ts', 'espionage-interrogation.ts',
    ]) {
      const imports = importsOf(name);
      expect(
        imports.some(s => s.startsWith('@/app') || s.startsWith('@/ui') || s.startsWith('@/renderer')),
        `${name} must not reach into app/ui/renderer`,
      ).toBe(false);
    }
  });

  it('probability depends only on the catalog', () => {
    expect(siblingsOnly('espionage-probability.ts')).toEqual(['espionage-catalog']);
  });

  it('the spy lifecycle does not import turn, missions, interrogation or state', () => {
    const imports = siblingsOnly('espionage-spy-lifecycle.ts');
    for (const forbidden of ['espionage-turn', 'espionage-missions', 'espionage-interrogation', 'espionage-state']) {
      expect(imports, `lifecycle must not import ${forbidden}`).not.toContain(forbidden);
    }
    expect(imports).toContain('espionage-counterintel');
  });

  it('mission commands do not import the turn loop, lifecycle or counterintel', () => {
    const imports = siblingsOnly('espionage-missions.ts');
    for (const forbidden of [
      'espionage-turn', 'espionage-spy-lifecycle', 'espionage-counterintel',
      'espionage-interrogation', 'espionage-probability', 'espionage-state',
    ]) {
      expect(imports, `missions must not import ${forbidden}`).not.toContain(forbidden);
    }
    expect(imports).toContain('espionage-catalog');
  });

  it('turn orchestration consumes the domain transitions but never presentation or state', () => {
    const imports = siblingsOnly('espionage-turn.ts');
    for (const needed of [
      'espionage-catalog', 'espionage-probability', 'espionage-counterintel',
      'espionage-missions', 'espionage-spy-lifecycle',
    ]) {
      expect(imports, `turn must import ${needed}`).toContain(needed);
    }
    expect(imports).not.toContain('espionage-presentation');
    expect(imports).not.toContain('espionage-state');
  });

  it('presentation re-exports only the read surface (catalog + probability + the attribution and remaining Go public read queries)', () => {
    // #419: `getOperationAttribution` is a pure, viewer-scoped read (it returns a tier, never the actor). It is the single
    // counterintelligence export the UI may reach; every mutation below stays out.
    expect([...new Set(siblingsOnly('espionage-presentation.ts'))].sort())
      .toEqual(['espionage-catalog', 'espionage-counterintel', 'espionage-probability']);
    const src = readSys('espionage-presentation.ts');
    expect(src.match(/export (?:type )?\{[^}]*\} from '\.\/espionage-counterintel'/g)?.join(' ').replace(/\s+/g, ' '))
      .toBe("export { getOperationAttribution, getGoPublicDenial } from './espionage-counterintel'");
    for (const mutation of [
      'processEspionageTurn', 'resolveMissionResult', 'startMission',
      'turnCapturedSpy', 'executeSpy', 'attemptInfiltration',
    ]) {
      expect(src, `presentation must not surface ${mutation}`).not.toContain(mutation);
    }
  });

  it('the espionage-* modules form an acyclic import graph', () => {
    const graph = new Map(ESPIONAGE_MODULES.map(n => [n, siblingsOnly(`${n}.ts`)]));
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const visit = (n: string) => {
      if (state.get(n) === 'done') return;
      if (state.get(n) === 'visiting') { cycles.push([...stack.slice(stack.indexOf(n)), n].join(' → ')); return; }
      state.set(n, 'visiting');
      stack.push(n);
      for (const dep of graph.get(n) ?? []) visit(dep);
      stack.pop();
      state.set(n, 'done');
    };
    for (const n of ESPIONAGE_MODULES) visit(n);
    expect(cycles, cycles.join('\n')).toEqual([]);
  });

  it('#1201: the espionage turn owns its consequence appliers via injected city transfer; classifier consumers stay on the leaf', () => {
    // flip_loyalty/intercept_courier apply transitions inside processEspionageTurn
    // (city ownership transfer is injected from the round phase so espionage stays
    // below conquest). Classifier consumers stay on the roster leaf.
    const turn = importsOf('espionage-turn.ts');
    expect(turn).not.toContain('city-capture-system');
    expect(turn).toContain('@/domain/economy');
    for (const consumer of ['detection-system.ts']) {
      expect(importsOf(consumer), `${consumer} must import the leaf`).toContain('@/domain/roster');
      expect(importsOf(consumer), `${consumer} must not import the barrel`).not.toContain('espionage-system');
    }
  });

  it('espionage-system.ts stays a barrel: the full pre-split public value surface is preserved', () => {
    const mod = espionageSystem;
    const PRE_SPLIT_PUBLIC_VALUES = [
      'MISSION_BASE_SUCCESS', 'createEspionageCivState', 'getSpySuccessChance',
      'getEspionageModifierBreakdown', 'getMissionDuration', 'createSpyFromUnit',
      'setDisguise', 'embedSpy', 'unembedSpy', 'attemptSweep',
      'recallSpy', 'getAvailableMissions', 'missionRequiresPlacedSpy', 'startMission',
      'checkAndApplyPromotion', 'processSpyTurn', 'resolveMissionResult',
      'handleSpyExpelled', 'handleSpyCaptured', 'setCounterIntelligence', 'applyBuildingCI',
      'getSpyCaptureRelationshipPenalty', 'expelSpy', 'executeSpy', 'startInterrogation',
      // verifyAgent (a free, instant clear shown only on a turned spy) was replaced by the debrief.
      'processInterrogation', 'turnCapturedSpy', 'startDebrief', 'finishDebrief', 'ESPIONAGE_TECH_MAX_SPIES',
      'initializeEspionage', 'processEspionageTurn', 'getInfiltrationSuccessChance',
      'attemptInfiltration', 'isSpyUnitType',
    ];
    for (const name of PRE_SPLIT_PUBLIC_VALUES) {
      expect(mod, `espionage-system barrel must re-export ${name}`).toHaveProperty(name);
    }
    for (const internal of [
      'MISSION_DURATIONS', 'XP_PER_MISSION', 'getMissionXp', 'INFILTRATOR_MISSIONS',
      'HANDLER_MISSIONS', 'PROMOTION_XP_THRESHOLD', 'SPY_NAMES', 'INFILTRATION_BASE',
      'EXPULSION_COOLDOWN', 'EXPOSE_SCANDAL_PENALTY', 'resolveInterrogationIntel',
    ]) {
      expect(mod, `${internal} must stay internal to its espionage domain module`).not.toHaveProperty(internal);
    }
  });

  it('each security-relevant computation has exactly one implementation', () => {
    function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const full = resolve(dir, e.name);
        return e.isDirectory() ? walk(full) : e.name.endsWith('.ts') ? [full] : [];
      });
    }
    const srcRoot = resolve(__dirname, '../../src');
    const defsOf = (re: RegExp) => walk(srcRoot).filter(f => re.test(readFileSync(f, 'utf8')))
      .map(f => f.slice(srcRoot.length + 1));
    expect(defsOf(/export function resolveMissionResult\(/)).toEqual(['systems/espionage-missions.ts']);
    expect(defsOf(/export function processEspionageTurn\(/)).toEqual(['systems/espionage-turn.ts']);
    expect(defsOf(/export function getSpySuccessChance\(/)).toEqual(['systems/espionage-probability.ts']);
    expect(defsOf(/export function getAvailableMissions\(/)).toEqual(['systems/espionage-catalog.ts']);
    expect(defsOf(/export function turnCapturedSpy\(/)).toEqual(['systems/espionage-counterintel.ts']);
  });

  it('src/adapters/ui and the notification routes may only reach the viewer-facing espionage read surface', () => {
    const repoRoot = resolve(__dirname, '../..');
    function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const full = resolve(dir, e.name);
        return e.isDirectory() ? walk(full) : /\.tsx?$/.test(e.name) ? [full] : [];
      });
    }
    const offenders: string[] = [];
    for (const file of ['src/adapters/ui', 'src/application/notification-routes'].flatMap(dir => walk(resolve(repoRoot, dir)))) {
      const source = readFileSync(file, 'utf8');
      for (const m of ESPIONAGE_MODULES) {
        if (m === 'espionage-presentation') continue;
        if (new RegExp(`from '(?:@/|(?:\\.\\./)+)systems/${m}'`).test(source)) {
          offenders.push(`${file.slice(repoRoot.length + 1)}: imports ${m} directly`);
        }
      }
      if (/from '(?:@\/|(?:\.\.\/)+)systems\/espionage-system'/.test(source)) {
        offenders.push(`${file.slice(repoRoot.length + 1)}: imports the espionage barrel directly`);
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
    const panel = readFileSync(resolve(repoRoot, 'src/adapters/ui/espionage-panel.ts'), 'utf8');
    expect(panel).toContain("from '@/systems/espionage-presentation'");
  });
});


describe('#1011 — diplomacy decomposition boundaries', () => {
  const srcRoot = resolve(__dirname, '../../src');
  const diplomacyDir = resolve(srcRoot, 'domain/diplomacy');
  const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const readDip = (name: string) => strip(readFileSync(resolve(diplomacyDir, `${name}.ts`), 'utf8'));

  /**
   * Explicit layering: each diplomacy domain module -> the diplomacy modules it
   * may import. Everything below `diplomacy.commands` (the integration layer, which
   * may import all of them) may only point down this table.
   */
  const ALLOWED: Record<string, string[]> = {
    'diplomacy-state.commands': [],
    'diplomacy-leagues.commands': [],
    'diplomacy-embargoes.commands': [],
    'diplomacy-requests.commands': [],
    'diplomacy-treachery.commands': ['diplomacy-state.commands'],
    'diplomacy-vassal.rules': ['diplomacy-state.commands', 'diplomacy-treachery.commands', 'diplomacy-leagues.commands'],
    'diplomacy-war.commands': ['diplomacy-state.commands', 'diplomacy-treachery.commands', 'diplomacy-vassal.rules'],
    'diplomacy-treaties.commands': ['diplomacy-state.commands'],
    // #1334: the tribute rule sits above queries/state/requests/treaties and below the offer table, which only needs its typed denials.
    'diplomacy-tribute.commands': ['diplomacy-state.commands', 'diplomacy-requests.commands', 'diplomacy-treaties.commands'],
    'diplomacy-actions.rules': ['diplomacy-vassal.rules', 'diplomacy-tribute.commands'],
    'diplomacy-vassalage.commands': [
      'diplomacy-state.commands', 'diplomacy-treachery.commands', 'diplomacy-requests.commands',
      'diplomacy-vassal.rules', 'diplomacy-war.commands',
    ],
  };
  const DOMAIN_MODULES = Object.keys(ALLOWED);

  /** Every diplomacy-* module a file imports. */
  function diplomacyImportsOf(name: string): string[] {
    return [...readDip(name).matchAll(/from\s+'(?:@\/domain\/diplomacy\/|\.\/)(diplomacy(?:\.commands|-[a-z-]+\.(?:commands|rules|queries)))'/g)].map(m => fixtureValue(m[1]));
  }

  it('each domain module only imports diplomacy modules that sit below it', () => {
    for (const mod of DOMAIN_MODULES) {
      const bad = diplomacyImportsOf(mod).filter(dep => !fixtureValue(ALLOWED[mod]).includes(dep));
      expect(bad, `${mod} imports ${bad.join(', ')}`).toEqual([]);
    }
  });

  it('no domain module imports the diplomacy-system integration layer', () => {
    for (const mod of DOMAIN_MODULES) {
      expect(diplomacyImportsOf(mod), `${mod} must not import the integration module`).not.toContain('diplomacy.commands');
    }
  });

  it('the domain modules (plus the integration layer) form an acyclic import graph', () => {
    const graph = new Map<string, string[]>([
      ...DOMAIN_MODULES.map(m => [m, diplomacyImportsOf(m)] as [string, string[]]),
      ['diplomacy.commands', diplomacyImportsOf('diplomacy.commands')],
    ]);
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const visit = (n: string) => {
      if (state.get(n) === 'done') return;
      if (state.get(n) === 'visiting') { cycles.push([...stack.slice(stack.indexOf(n)), n].join(' → ')); return; }
      state.set(n, 'visiting');
      stack.push(n);
      for (const dep of graph.get(n) ?? []) visit(dep);
      stack.pop();
      state.set(n, 'done');
    };
    for (const n of graph.keys()) visit(n);
    expect(cycles, cycles.join('\n')).toEqual([]);
  });

  it('the read-only query seam is a types-only leaf (movement/supply/AI consume it without the integration graph)', () => {
    const src = strip(readFileSync(resolve(srcRoot, 'domain/civs/diplomacy.queries.ts'), 'utf8'));
    const runtimeImports = [...src.matchAll(/^import\s+(?!type\b)[^;]*from\s+'([^']+)'/gm)].map(m => fixtureValue(m[1]));
    expect(runtimeImports).toEqual([]);
    // No state-writing function belongs in the query seam.
    expect(src).not.toMatch(/\bexport function (modify|declare|make|sign|break|commit|enqueue|apply)\w*/);
  });

  it('diplomacy-system.ts keeps exactly the audited public surface (single-side building blocks and every read are excluded)', () => {
    const mod = diplomacySystem;
    expect(Object.keys(mod).sort()).toEqual([
      'DIPLOMATIC_ACTION_DENIAL_MESSAGES',
      'DIPLOMATIC_REQUEST_DENIAL_MESSAGES',
      'acceptDiplomaticRequest',
      'applyDiplomaticAction',
      'applyVassalageWarConsequences',
      'declareMajorWar',
      'getAvailableActions',
      'getAvailableDiplomaticActions',
      'makeMajorPeace',
      'proposeTreatyAgreement',
      'rejectDiplomaticRequest',
      'resolveDiplomaticAction',
    ]);
  });

  /** Names a src file (outside domain/diplomacy) imports from `@/domain/diplomacy`. */
  function externalDiplomacyNamedImports(): Map<string, string[]> {
    const byName = new Map<string, string[]>();
    const walkTs = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) return walkTs(full);
      return /\.tsx?$/.test(entry.name) ? [full] : [];
    });
    const re = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'@\/domain\/diplomacy'/g;
    for (const file of walkTs(srcRoot)) {
      const rel = file.slice(srcRoot.length + 1);
      if (rel.startsWith('domain/diplomacy/')) continue;
      const source = strip(readFileSync(file, 'utf8'));
      for (const m of source.matchAll(re)) {
        for (const raw of fixtureValue(m[1]).split(',')) {
          const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
          if (!name) continue;
          byName.set(name, [...(byName.get(name) ?? []), rel]);
        }
      }
    }
    return byName;
  }

  it('single-side war/peace/treaty building blocks are imported only by their sanctioned callers (#995 / #1003, structural)', () => {
    const imported = externalDiplomacyNamedImports();
    const sanctionedMinorCivWar = ['domain/minor-civs/minor-civ-actions.commands.ts', 'domain/minor-civs/minor-civ-coalition.queries.ts'];
    for (const name of ['declareWar', 'makePeace']) {
      const importers = (imported.get(name) ?? []).sort();
      for (const importer of importers) expect(sanctionedMinorCivWar, `${name} imported by ${importer}`).toContain(importer);
    }
    expect(imported.get('addWarPair') ?? [], 'addWarPair is diplomacy-internal').toEqual([]);
    for (const importer of imported.get('signTreaty') ?? []) {
      expect(importer).toBe('engine/setup/scenario-steps/diplomacy-step.ts');
    }
  });

  it('only the integration layer and diplomacy-vassalage import addWarPair', () => {
    for (const mod of DOMAIN_MODULES) {
      const src = readDip(mod);
      const importsIt = /import\s*\{[^}]*\baddWarPair\b[^}]*\}\s*from/.test(src);
      if (mod !== 'diplomacy-vassalage.commands') expect(importsIt, `${mod} must not import addWarPair`).toBe(false);
    }
    expect(/\baddWarPair\b/.test(readDip('diplomacy.commands'))).toBe(false);
  });
});

describe('#871 — territorial access is one peer rule, consumed everywhere movement lands', () => {
  const readSrc = (rel: string) =>
    readFileSync(resolve(__dirname, '../../src', rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  // Inside the context the rule is its own file; outside, one of its names comes from the context index.
  const RULE_NAMES = /\b(?:getTerritorialAccessDenial|getDeniedTerritoryOwners|classifyTerritorialRelation|isTileDeniedBy|TERRITORIAL_ACCESS_MESSAGE)\b/;
  const importsTerritorial = (rel: string) => /from\s+'\.\/territorial-access\.queries'/.test(readSrc(rel))
    || [...readSrc(rel).matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'@\/domain\/units'/g)].some(m => RULE_NAMES.test(fixtureValue(m[1])));

  it('the layering holds: pathfinding takes plain data, legality stays about map entities', () => {
    // findPath receives `deniedOwnerIds` as a plain set (like `blockedHexKeys`); it never imports the rule.
    expect(importsTerritorial('domain/units/pathfinding.queries.ts')).toBe(false);
    expect(importsTerritorial('domain/units/movement-legality.queries.ts')).toBe(false);
    expect(importsTerritorial('domain/units/movement-cost.queries.ts')).toBe(false);
  });

  it('territorial-access.queries.ts is a leaf: no movement-subsystem, integration-layer or UI import', () => {
    const imports = [...readSrc('domain/units/territorial-access.queries.ts').matchAll(/from\s+'([^']+)'/g)].map(m => fixtureValue(m[1]));
    const allowed = new Set([
      '@/core/types', './unit.types', '@/kernel/hex', '@/kernel/owner-kind', '@/kernel/hex-utils',
      '@/domain/civs', '@/domain/roster', '@/domain/world',
    ]);
    expect(imports.filter(spec => !allowed.has(fixtureValue(spec))), 'unexpected import in territorial-access.queries.ts').toEqual([]);
  });

  it('every consumer of "may this land here?" asks it: resolver, range, unload, airborne, auto-explore, tap intent', () => {
    for (const rel of [
      'domain/units/movement-validation.queries.ts',
      'domain/units/movement-range.queries.ts',
      'domain/units/transport.queries.ts',
      'systems/airborne-system.ts',
      'domain/units/auto-explore.queries.ts',
      'application/map-intents/selected-unit-tap-intent.ts',
    ]) {
      expect(importsTerritorial(rel), `${rel} must consume territorial-access`).toBe(true);
    }
  });

  it('no movement module re-derives access from treaties: only territorial-access reads open_borders', () => {
    for (const rel of [
      'domain/units/movement-validation.queries.ts', 'domain/units/movement-range.queries.ts', 'domain/units/pathfinding.queries.ts',
      'domain/units/movement-cost.queries.ts', 'application/view-models/unit-movement-explainer.ts', 'domain/units/transport.queries.ts',
      'systems/airborne-system.ts', 'domain/units/auto-explore.queries.ts', 'application/map-intents/selected-unit-tap-intent.ts',
    ]) {
      expect(readSrc(rel), `${rel} must not read treaty types itself`).not.toMatch(/open_borders|['"]alliance['"]/);
    }
    expect(readSrc('domain/units/territorial-access.queries.ts')).toMatch(/open_borders/);
  });
});

describe('#870 — sovereignty, passage and logistical support stay three separate answers', () => {
  const readSrc = (rel: string) =>
    readFileSync(resolve(__dirname, '../../src', rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const SUPPORT_LEAKS = /open_borders|hasAllianceTreaty|hasTreatyBetween|territorial-access|classifyTerritorialRelation|classifyLandSupplyTerritory|vassalage/;

  it('land supply derives its territory class from the one relation vocabulary, and only there', () => {
    const territory = readSrc('domain/logistics/supply-territory.queries.ts');
    expect(territory).toMatch(/import \{ classifyTerritorialRelation \} from '@\/domain\/units';/);
    // No second treaty read: the class is a mapping of `TerritorialRelation`, nothing else.
    expect(territory).not.toMatch(/open_borders|hasAllianceTreaty|hasTreatyBetween|diplomacy-/);
    for (const rel of ['domain/logistics/supply.turn.ts', 'domain/logistics/supply-progression.queries.ts', 'domain/logistics/supply-sources.queries.ts']) {
      expect(readSrc(rel), `${rel} must not read treaties itself`).not.toMatch(/open_borders|hasAllianceTreaty|hasTreatyBetween|diplomacy-/);
    }
  });

  it('support rights other than attrition remain own-territory only: Open Borders promotes none of them', () => {
    // Supply SOURCES are the civ's own cities/forts; air basing requires the same owner.
    expect(readSrc('domain/logistics/supply-sources.queries.ts')).not.toMatch(SUPPORT_LEAKS);
    expect(readSrc('systems/air-operations-system.ts')).not.toMatch(SUPPORT_LEAKS);
    expect(readSrc('domain/logistics/supply-naval.queries.ts')).not.toMatch(SUPPORT_LEAKS);
    // Healing derives "friendly" only from the civ's own tile owner.
    const healingBonus = readSrc('domain/units/healing.turn.ts');
    const start = healingBonus.indexOf('export function healUnitForTurn');
    expect(start).toBeGreaterThan(-1);
    const healBlock = healingBonus.slice(start).replace(/\/\/.*$/gm, '');
    expect(healBlock).toMatch(/inFriendlyTerritory = !inFriendlyCity && \(tile\?\.owner === civId\)/);
    expect(healBlock).not.toMatch(SUPPORT_LEAKS);
  });

  it('the AI\'s border signal is built from its own visibility only', () => {
    const borders = readSrc('engine/ai/ai-known-borders.ts');
    expect(borders).toMatch(/getVisibility\(visibility, neighbor\) !== 'visible'/);
    expect(borders).not.toMatch(/\.civilizations\[(?!civId)/);
  });
});

describe('#1015 — GameSession publication boundary', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const srcFiles = walkTs(resolve(root, 'src'));
  const rel = (file: string) => file.slice(root.length + 1);

  it('the removed silent write never comes back: no code in src/ or tests/ calls setStateWithoutRefresh', () => {
    const offenders = [...srcFiles, ...walkTs(resolve(root, 'tests'))]
      // These three name the removed API only to assert (or check the rule for) its absence.
      .filter(file => !['tests/application/architecture-boundaries.test.ts', 'tests/application/game-session.test.ts', 'tests/scripts/check-src-rule-violations.test.ts']
        .some(allowed => file.endsWith(allowed)))
      .filter(file => stripComments(readFileSync(file, 'utf8')).includes('setStateWithoutRefresh'))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('the controller-facing GameSession port exposes only state reads and publishing operations', () => {
    const ports = stripComments(readFileSync(resolve(root, 'src/application/ports.ts'), 'utf8'));
    const membersOf = (name: string) => {
      const start = ports.indexOf(`export interface ${name} {`);
      expect(start, `${name} is declared in src/application/ports.ts`).toBeGreaterThanOrEqual(0);
      const body = ports.slice(start);
      const iface = body.slice(0, body.indexOf('\n}\n'));
      return [...iface.matchAll(/^  (\w+)[<(]/gm)].map(m => fixtureValue(m[1])).sort();
    };
    // #1976: the session is a reader (state reads) plus a writer (publishing), and nothing else.
    expect(membersOf('GameStateReader')).toEqual(['getState', 'getStateIfPresent', 'subscribe']);
    expect(membersOf('GameStateWriter')).toEqual(['batch', 'commit', 'update']);
    expect(ports).toContain('export interface GameSession extends GameStateReader, GameStateWriter {}');
  });

  it('the set of reasons a transition may be silent is closed and reviewed here', () => {
    const ports = stripComments(readFileSync(resolve(root, 'src/application/ports.ts'), 'utf8'));
    const union = ports.slice(ports.indexOf('export type UnpublishedReason ='), ports.indexOf('export interface UnpublishedStateWriter'));
    expect([...union.matchAll(/'([a-z-]+)'/g)].map(m => fixtureValue(m[1])).sort()).toEqual([
      'derived-bookkeeping', 'pre-world-entry', 'presentation-bookkeeping', 'presentation-deferred', 'viewer-not-yet-revealed',
    ]);
  });

  it('every silent transition in src/ is one of the pinned (owner, reason) pairs', () => {
    const found: Record<string, string[]> = {};
    for (const file of srcFiles) {
      if (file.endsWith('src/application/game-session.ts')) continue; // defines adopt()
      const code = stripComments(readFileSync(file, 'utf8'));
      const reasons = [...code.matchAll(/unpublished\.adopt\([\s\S]*?,\s*'([a-z-]+)'\)/g)].map(m => fixtureValue(m[1]));
      if (reasons.length > 0) found[rel(file)] = reasons.sort();
    }
    // Adding a row is a design decision: name the reason, and say in the PR why publishing is wrong.
    expect(found).toEqual({
      // #1996: the notifier's and the advisor Council's bookkeeping; see `UnpublishedReason`.
      'src/application/bootstrap.ts': ['presentation-bookkeeping'],
      'src/application/controllers/campaign-entry-controller.ts': [
        'pre-world-entry', 'pre-world-entry', 'pre-world-entry', 'viewer-not-yet-revealed',
      ],
      'src/application/controllers/turn-flow-controller.ts': [
        'presentation-deferred', 'presentation-deferred',
        'viewer-not-yet-revealed', 'viewer-not-yet-revealed', 'viewer-not-yet-revealed', 'viewer-not-yet-revealed',
      ],
      'src/application/cross-cutting-helpers.ts': ['derived-bookkeeping'],
    });
  });

  it('the wide session handle (with the silent writer) is only ever named by its factory', () => {
    const importers = srcFiles
      .filter(file => !file.endsWith('src/application/game-session.ts'))
      .filter(file => stripComments(readFileSync(file, 'utf8')).includes('GameSessionHandle'))
      .map(rel);
    expect(importers).toEqual([]);
  });

});

describe('#1014 — caller-discipline contracts are structural, not remembered', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const srcFiles = walkTs(resolve(root, 'src'));
  const rel = (file: string) => file.slice(root.length + 1);
  /** src files whose (comment-stripped) code mentions `symbol` as an identifier. */
  const filesMentioning = (symbol: string): string[] => srcFiles
    .filter(file => new RegExp(`\\b${symbol}\\b`).test(stripComments(readFileSync(file, 'utf8'))))
    .map(rel)
    .sort();

  it('a beast slay is applied only by applyCombatOutcomeToState, for every executor', () => {
    // Defined in beast-system.ts, applied in combat-reward-system.ts. Any other src file naming it is
    // a second executor re-implementing the consequence (or forgetting it: the pre-#1014 state).
    expect(filesMentioning('recordBeastSlain')).toEqual([
      'src/systems/beast-system.ts',
      'src/systems/combat-reward-system.ts',
    ]);
  });

  it('every combat executor that announces the fight reads beastsSlain from the shared result, never re-derives it', () => {
    const combatReward = stripComments(readFileSync(resolve(root, 'src/systems/combat-reward-system.ts'), 'utf8'));
    expect(combatReward).toMatch(/beastsSlain: BeastSlainPayload\[\]/);
    // The event is owned by the same function, alongside the liveness transitions it already owned.
    expect(combatReward).toMatch(/if \(bus\) for \(const slain of beastsSlain\) bus\.emit\('beast:slain', slain\)/);
    // ...so no executor emits it a second time.
    const emitters = srcFiles
      .filter(file => /emit\(\s*'beast:slain'/.test(stripComments(readFileSync(file, 'utf8'))))
      .map(rel);
    expect(emitters).toEqual(['src/systems/combat-reward-system.ts']);
  });

  it('a strategic strike is launched only through executeStrategicLaunch: resolveStrategicStrike has one caller', () => {
    expect(filesMentioning('resolveStrategicStrike')).toEqual([
      'src/systems/strategic-launch-execution-system.ts',
      'src/systems/strategic-strike-system.ts',
    ]);
  });

  it('single-side vassalage mutators are reachable only through diplomacy-vassalage (the bilateral committer)', () => {
    for (const symbol of ['acceptVassalage', 'endVassalage', 'endVassalageUnilateral']) {
      expect(filesMentioning(symbol), symbol).toEqual([
        'src/domain/diplomacy/diplomacy-vassal.rules.ts',
        'src/domain/diplomacy/diplomacy-vassalage.commands.ts',
      ]);
    }
  });

  it('the settlement event cannot be written out of order: war-history exposes only the ordering-owning function', () => {
    expect(filesMentioning('recordSettlementSigned')).toEqual([]);
    expect(filesMentioning('withSettlementSigned')).toEqual([
      'src/domain/diplomacy/index.ts',
      'src/domain/diplomacy/war-history.commands.ts',
      'src/systems/settlement-system.ts',
    ]);
  });

  it('a unit upgrade cannot be applied without paying: the unpaid primitive has no importers and is not exported', () => {
    const upgrade = stripComments(readFileSync(resolve(root, 'src/systems/unit-upgrade-system.ts'), 'utf8'));
    expect(upgrade).not.toMatch(/export function applyUpgrade\b/);
    expect(filesMentioning('applyUpgrade')).toEqual(['src/systems/unit-upgrade-system.ts']);
  });
});

describe('#1198 — a unit leaves GameState through exactly one transition', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const srcFiles = walkTs(resolve(root, 'src'));
  const rel = (file: string) => file.slice(root.length + 1);
  const code = (file: string) => stripComments(readFileSync(file, 'utf8'));
  const filesMentioning = (symbol: string): string[] => srcFiles
    .filter(file => new RegExp(`\\b${symbol}\\b`).test(code(file)))
    .map(rel)
    .sort();

  it('the two helpers that used to disagree are gone, and a dead spy is cleaned only by the canonical removal', () => {
    expect(filesMentioning('removeUnitFromCopies')).toEqual([]);
    expect(filesMentioning('destroyCarrierBasedAircraft')).toEqual([]);
    // Private to the canonical removal (#2056): ending the record is part of removing the unit.
    expect(filesMentioning('cleanupDeadSpyUnit')).toEqual(['src/domain/units/unit-removal.commands.ts']);
  });

  it('removal does not reconcile civilization liveness: that stays with the orchestrator that owns the whole transition', () => {
    expect(code(resolve(root, 'src/domain/units/unit-removal.commands.ts'))).not.toMatch(/reconcileCivilizationLiveness/);
  });
});

describe('#1200 — the consequences of a kill belong to the shared combat outcome, not to each executor', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const srcFiles = walkTs(resolve(root, 'src'));
  const rel = (file: string) => file.slice(root.length + 1);
  const filesMentioning = (symbol: string): string[] => srcFiles
    .filter(file => new RegExp(`\\b${symbol}\\b`).test(stripComments(readFileSync(file, 'utf8'))))
    .map(rel)
    .sort();

  // Every code path that applies a real fight. #2462 (M2.3) consolidated all unit-target
  // human, AI, and world-actor combat into `unit-attack-execution.ts` (called via `dispatchCommand`),
  // leaving only hypothetical lookahead (`ai-tactics-prediction.ts`) and air missions alongside it.
  const EXECUTORS = [
    'src/engine/ai/ai-tactics-prediction.ts',
    'src/systems/air-operations-system.ts',
    'src/systems/airborne-system.ts',
    'src/systems/unit-attack-execution.ts',
  ];

  it('the executor list is exactly the set of files that apply a fight', () => {
    const appliers = filesMentioning('applyCombatOutcomeToState').filter(file => file !== 'src/systems/combat-reward-system.ts');
    // Files that merely name it in a doc string are not executors.
    const real = appliers.filter(file => /applyCombatOutcomeToState\(/.test(stripComments(readFileSync(resolve(root, file), 'utf8'))));
    expect(real).toEqual(EXECUTORS);
  });

  it('no executor re-applies the combat record or route cleanup for a fight result', () => {
    expect(filesMentioning('recordCombatForCiv')).toEqual([
      'src/systems/combat-reward-system.ts',
      'src/systems/threat-pressure-system.ts',
    ]);
    // trade-route-lifecycle defines it and unit-movement/etc. never call it for a fight; nothing else may name it.
    expect(filesMentioning('removeRouteForUnit').filter(file => EXECUTORS.includes(file))).toEqual([]);
  });

  it('a camp under a defeated unit is destroyed only by the shared outcome; the remaining callers occupy an EMPTY camp', () => {
    expect(filesMentioning('applyCampDestructionAtTarget')).toEqual([
      'src/engine/ai/ai-major-turn.ts',          // occupy-an-undefended-camp, not a fight result
      'src/engine/ai/ai-tactics-prediction.ts',  // same, as a tactical action
      'src/engine/commands/unit-action-reducers.ts', // #2467: player camp assault via unit:action
      'src/systems/barbarian-system.ts',
      'src/systems/combat-reward-system.ts',
    ]);
  });
});

describe('#1202 — a finished trainable unit enters GameState through one completion', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const srcFiles = walkTs(resolve(root, 'src'));
  const rel = (file: string) => file.slice(root.length + 1);
  const filesMentioning = (symbol: string): string[] => srcFiles
    .filter(file => new RegExp(`\\b${symbol}\\b`).test(stripComments(readFileSync(file, 'utf8'))))
    .map(rel)
    .sort();

  it('the turn path and the gold rush-buy both complete units through completeUnitProduction, and nothing else does', () => {
    expect(filesMentioning('completeUnitProduction')).toEqual([
      'src/engine/turn/round-phases/per-civ/city-production.ts',
      'src/systems/rush-buy-system.ts',
      'src/systems/unit-production-completion.ts',
    ]);
  });

  it('the completion side effects have one owner: missionary charges and the spy record are applied only there', () => {
    expect(filesMentioning('MISSIONARY_BASE_CHARGES')).toEqual([
      'src/domain/governance/index.ts',
      'src/domain/governance/religion.catalog.ts',
      'src/systems/unit-production-completion.ts',
    ]);
    expect(filesMentioning('createSpyFromUnit')).toEqual([
      'src/systems/espionage-spy-lifecycle.ts',
      'src/systems/espionage-system.ts',
      'src/systems/unit-production-completion.ts',
    ]);
  });
});

describe('unit placement — every createUnit call site is reviewed against the placement rules', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const rel = (file: string) => file.slice(root.length + 1);

  /**
   * Every module that conjures a unit, and why the tile it uses is legal. A new caller fails here
   * until it is added with its reason: place through `spawn-placement.queries.ts`, through the
   * owner-keyed blocker set (`getBlockingMapEntityKeysForOwner`) for a world actor, or show why
   * neither is needed. Units entering the map without the checks movement uses were the bug class
   * behind the arms-smuggling, revolt, quest-reward, returning-spy and stampede fixes.
   */
  const REVIEWED_CREATE_UNIT_CALLERS: Record<string, string> = {
    'src/engine/ai/ai-capture-force.ts': 'a forecast attacker and the seen garrison, priced and never placed (#1934)',
    'src/engine/ai/ai-known-foes.ts': 'an enemy it remembers, for a forecast only and never placed (#2308)',
    'src/engine/ai/ai-production-scoring.ts': 'a forecast unit in a projected copy of the state, never committed',
    'src/engine/commands/espionage-action-reducers.ts': 'exfiltrated, unembedded, and expelled spies return through findSpyReturnTile',
    'src/engine/setup/game-state.ts': 'starting units on the generated start positions',
    'src/engine/turn/round-phases/barbarians.ts': 'raiders on tiles barbarian-system chose with the barbarian blocker set',
    'src/engine/turn/round-phases/beasts.ts': 'beasts on lair tiles chosen with the beast blocker set',
    'src/systems/crisis-progression.ts': 'hunt beasts on unowned passable empty tiles away from cities',
    'src/systems/espionage-turn.ts': 'arms-smuggled rebels through ARMS_SMUGGLING_SPAWN and isLegalSpawnTile',
    'src/domain/governance/faction.turn.ts': 'revolt rebels through filterLegalSpawnTiles',
    'src/domain/generals/great-general.queries.ts': 'a General through findCityUnitSpawnTile (capital centre, then a legal neighbour)',
    'src/domain/minor-civs/minor-civ-economy.queries.ts': 'city-state production through legalSpawnPositions (terrain + blocker set)',
    'src/domain/minor-civs/minor-civ.turn.ts': 'city-state garrisons, and ally free-unit gifts through findCityUnitSpawnTile',
    'src/systems/pirate-ecology.ts': 'pirate fleets and corsair-armada hunt flotillas on empty water around a chosen habitat or target landmass',
    'src/systems/pirate-system.ts': 'pirate reinforcements on water tiles next to their own headquarters',
    'src/domain/minor-civs/quest-chain.queries.ts': 'quest rewards through findLegalSpawnTile',
    'src/systems/rogue-elephant-host-system.ts': 'the Host on empty land in stable neighbour order next to a target city, minus the crisis-force blocker set',
    'src/systems/stampede-system.ts': 'herds on empty plains in stable neighbour order next to a target city, minus the crisis-force blocker set',
    'src/domain/units/unit-creation.commands.ts': 'defines createUnit and createUnitForCiv; their callers are listed here with their own reasons',
    'src/domain/units/index.ts': 're-exports both; importers are listed here with their own reasons',
    'src/systems/unit-production-completion.ts': 'trained units through findCityUnitSpawnTile (city centre, then a legal neighbour)',
    'src/domain/units/villages.commands.ts': 'a village gift on the tile its own visitor stands on; village raiders through the barbarian blocker set',
    'src/engine/setup/scenario-steps/unit-step.ts': 'shared scenario seeding; authored starts validate placements through isLegalSpawnTile after each step',
  };

  it('lists exactly the modules that call createUnit or createUnitForCiv', () => {
    const callers = walkTs(resolve(root, 'src'))
      .filter(file => /\bcreateUnit(ForCiv)?\b/.test(stripComments(readFileSync(file, 'utf8'))))
      .map(rel)
      .sort();
    expect(callers).toEqual(Object.keys(REVIEWED_CREATE_UNIT_CALLERS).sort());
  });

  /**
   * #1698: the twin of the list above, for a unit that changes owner where it stands. Creation was guarded, an
   * in-place handover was not, so a camp that became a city-state handed it a raider standing on another camp, a
   * secession left a loyal spy stacked with a unit that seceded, and a rejoining city kept an ally's unit inside
   * it. A new caller fails here until it is added with why every unit it touches ends on a tile it may hold:
   * through `settleStrandedUnits` (`spawn-placement.queries.ts`), by excluding blocked tiles up front, or because
   * the unit leaves the map.
   */
  const REVIEWED_OWNER_TRANSFER_CALLERS: Record<string, string> = {
    'src/domain/units/air-base-loss.commands.ts': 'a captured aircraft is based at the captured city, not a map occupant',
    'src/systems/breakaway-system.ts': 'secession and reabsorption both finish with settleStrandedUnits over every unit that changed hands or stayed in the territory',
    'src/systems/combat-reward-system.ts': 'a captured unit and its stack mates are settled by settleCapturedStack (nearest legal tile)',
    'src/domain/minor-civs/minor-civ-graduation-conversion.commands.ts': 'the graduated garrison is settled with settleStrandedUnits',
    'src/domain/minor-civs/minor-civ.turn.ts': 'camp evolution excludes raiders on tiles the city-state is blocked by; a conquered garrison is settled with settleStrandedUnits',
    'src/domain/units/unit-handover.commands.ts': 'defines withNewOwner; its callers are listed here with their own reasons',
    'src/domain/units/index.ts': 're-exports withNewOwner; importers are listed here with their own reasons',
  };

  it('lists exactly the modules that hand a unit to a new owner in place (withNewOwner)', () => {
    const callers = walkTs(resolve(root, 'src'))
      .filter(file => /\bwithNewOwner\b/.test(stripComments(readFileSync(file, 'utf8'))))
      .map(rel)
      .sort();
    expect(callers).toEqual(Object.keys(REVIEWED_OWNER_TRANSFER_CALLERS).sort());
  });
});

describe('#1025 — the action-contract inventory is complete and every gap has an owner', () => {
  const root = resolve(__dirname, '../..');
  const inventory = readFileSync(resolve(root, 'docs/action-contract-inventory.md'), 'utf8');
  const rows = inventory.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| Action family') && !line.startsWith('|---') && !line.startsWith('| Status') && !line.startsWith('| **'));
  const STATUSES = ['canonical-exempt', 'canonical', 'partially-structural', 'caller-discipline'] as const;
  const statusOf = (row: string) => STATUSES.find(status => new RegExp(`\\*\\*${status}\\*\\*`).test(row));

  it('lists every action family the audit covers, each with a defined status', () => {
    expect(rows.length).toBeGreaterThanOrEqual(18);
    for (const row of rows) expect(statusOf(row), row.slice(0, 80)).toBeDefined();
    for (const family of ['Ordinary movement', 'Unit attack', 'City assault', 'Pillage', 'Production queue', 'Rush-buy', 'Diplomatic actions', 'Great General', 'Air strike', 'Auto-explore', 'Governance policy', 'Governor assignment', 'Espionage missions', 'Unit upgrade']) {
      expect(rows.some(row => row.startsWith(`| ${family}`)), family).toBe(true);
    }
  });

  it('every partially-structural or caller-discipline row names an issue that owns the gap', () => {
    const open = rows.filter(row => ['partially-structural', 'caller-discipline'].includes(statusOf(row) ?? ''));
    // Since #1223 no row is open; a future gap is allowed, but only with an owning issue on its row.
    for (const row of open) expect(row, row.slice(0, 80)).toMatch(/→ #\d{3,5}/);
  });

  it('movement stays the branded-command exemplar and the generalised rule exists', () => {
    expect(rows.find(row => row.startsWith('| Ordinary movement'))).toMatch(/ValidatedUnitMove/);
    const rule = readFileSync(resolve(root, '.claude/rules/action-contracts.md'), 'utf8');
    expect(rule).toContain('docs/action-contract-inventory.md');
    expect(readFileSync(resolve(root, 'CLAUDE.md'), 'utf8')).toContain('.claude/rules/action-contracts.md');
  });
});

describe('#1013 — the import graph cannot drift silently', () => {
  const root = resolve(__dirname, '../..');
  const script = resolve(root, 'scripts/maintainability-audit.mjs');
  const runAudit = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });

  // 1.9 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('matches the checked-in runtime-cycle / cross-layer baseline', () => {
    const result = runAudit('--check');
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }, simTimeout(933));

  // 2.4 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('is deterministic: two runs of --json are byte-identical', () => {
    const first = runAudit('--json');
    const second = runAudit('--json');
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    // A payload that does not parse was cut short by the process exiting before stdout flushed (it did, on Linux CI).
    expect(() => JSON.parse(first.stdout), 'first --json output is truncated').not.toThrow();
    expect(() => JSON.parse(second.stdout), 'second --json output is truncated').not.toThrow();
    expect(first.stdout).toBe(second.stdout);
  }, simTimeout(1_185));

  it('--json writes its whole payload through a pipe, not just the first 64 KB the pipe buffers', () => {
    // `console.log(big) ; process.exit(0)` is cut off at the pipe buffer when the reader is not already draining
    // (65,536 bytes of ~340,000 here). That is how it truncated on Linux CI.
    const piped = spawnSync('sh', ['-c', '"$0" "$1" --json | wc -c', process.execPath, script], { cwd: root, encoding: 'utf8' });
    expect(piped.status, piped.stderr).toBe(0);
    expect(Number(piped.stdout.trim())).toBeGreaterThan(200_000);
  });

  describe('the drift check bites (run against synthetic source trees, so the proof does not depend on the real graph)', () => {
    // The audit derives its root from its own location, so each case copies the script into a temp tree that
    // holds a tiny `src/` and a baseline, and runs `--check` there.
    const runAuditIn = (files: Record<string, string>, baseline: { runtimeCycles: string[][]; allEdgeCycles: string[][]; crossLayerEdges: Array<{ pair: string; count: number }> }) => {
      const dir = mkdtempSync(join(tmpdir(), 'maintainability-audit-'));
      try {
        mkdirSync(join(dir, 'scripts'), { recursive: true });
        mkdirSync(join(dir, 'docs'), { recursive: true });
        writeFileSync(join(dir, 'scripts/maintainability-audit.mjs'), readFileSync(script, 'utf8'));
        for (const [path, source] of Object.entries(files)) {
          mkdirSync(join(dir, path, '..'), { recursive: true });
          writeFileSync(join(dir, path), source);
        }
        writeFileSync(join(dir, 'docs/maintainability-audit-baseline.json'), JSON.stringify({ schema: 1, ...baseline }));
        writeFileSync(join(dir, 'docs/source-size-ratchet.json'), JSON.stringify({ limit: 2000, exceptions: {} }));
        return spawnSync(process.execPath, [join(dir, 'scripts/maintainability-audit.mjs'), '--check'], { cwd: dir, encoding: 'utf8' });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const none = { runtimeCycles: [], allEdgeCycles: [], crossLayerEdges: [] };
    it('rejects a new source file above the size ceiling', () => {
      const dir = mkdtempSync(join(tmpdir(), 'source-size-'));
      try {
        mkdirSync(join(dir, 'scripts'), { recursive: true });
        mkdirSync(join(dir, 'docs'), { recursive: true });
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'scripts/maintainability-audit.mjs'), readFileSync(script, 'utf8'));
        writeFileSync(join(dir, 'docs/source-size-ratchet.json'), JSON.stringify({ limit: 2, exceptions: {} }));
        writeFileSync(join(dir, 'src/large.ts'), 'a\nb\nc\n');
        const result = spawnSync(process.execPath, [join(dir, 'scripts/maintainability-audit.mjs'), '--source-size-check'], { encoding: 'utf8' });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('src/large.ts');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    // Each scenario starts from the same three-line exception and gets its own
    // directory. No case inherits another case's source files or policy.
    it.each([
      { name: 'unchanged policy', lines: 3, allowance: 3, previous: true },
      { name: 'missing previous path', lines: 3, allowance: 3, missing: true, error: 'requires a path' },
      { name: 'source grew', lines: 4, allowance: 3, error: 'exceeds' },
      { name: 'exception raised', lines: 4, allowance: 4, previous: true, error: 'exception increased' },
      { name: 'limit raised', lines: 4, allowance: 4, limit: 3, previous: true, error: 'limit increased' },
      { name: 'obsolete exception', lines: 2, allowance: 4, limit: 3, error: 'tighten or remove' },
      { name: 'exception removed', lines: 2 },
      { name: 'declaration excluded', lines: 2, extra: 'ambient.d.ts' },
      { name: 'TSX without trailing newline', lines: 2, extra: 'panel.tsx', error: 'src/panel.tsx: 3 lines exceeds 2' },
      { name: 'map data checked', lines: 2, extra: 'world-map-data.ts', error: 'src/world-map-data.ts: 3 lines exceeds 2' },
    ])('source-size policy: $name', scenario => {
      const dir = mkdtempSync(join(tmpdir(), 'source-size-ratchet-'));
      try {
        for (const folder of ['scripts', 'docs', 'src']) mkdirSync(join(dir, folder));
        const audit = join(dir, 'scripts/maintainability-audit.mjs');
        writeFileSync(audit, readFileSync(script));
        const previous = join(dir, 'previous.json');
        writeFileSync(previous, JSON.stringify({ limit: 2, exceptions: { 'src/large.ts': 3 } }));
        writeFileSync(join(dir, 'docs/source-size-ratchet.json'), JSON.stringify({
          limit: scenario.limit ?? 2,
          exceptions: scenario.allowance ? { 'src/large.ts': scenario.allowance } : {},
        }));
        writeFileSync(join(dir, 'src/large.ts'), 'a\n'.repeat(scenario.lines));
        if (scenario.extra) {
          writeFileSync(join(dir, 'src', scenario.extra), scenario.extra.endsWith('.tsx') ? 'a\nb\nc' : 'a\nb\nc\n');
        }
        const args = [audit, '--source-size-check'];
        if (scenario.previous || scenario.missing) args.push('--previous-source-size-policy');
        if (scenario.previous) args.push(previous);
        const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
        if (scenario.error) {
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain(scenario.error);
        } else {
          expect(result.status, result.stderr).toBe(0);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it.each([
      { name: 'a moved file keeps its exception', files: { 'src/moved/large.ts': 3 }, exceptions: { 'src/moved/large.ts': 3 } },
      { name: 'a moved file cannot raise it', files: { 'src/moved/large.ts': 4 }, exceptions: { 'src/moved/large.ts': 4 }, error: 'src/moved/large.ts: exception increased' },
      { name: 'a differently named file cannot inherit it', files: { 'src/moved/other.ts': 3 }, exceptions: { 'src/moved/other.ts': 3 }, error: 'src/moved/other.ts: exception increased' },
      { name: 'the old file must be gone', files: { 'src/large.ts': 1, 'src/moved/large.ts': 3 }, exceptions: { 'src/moved/large.ts': 3 }, error: 'src/moved/large.ts: exception increased' },
      { name: 'an old exception still listed is not inherited', files: { 'src/large.ts': 3, 'src/moved/large.ts': 3 }, exceptions: { 'src/large.ts': 3, 'src/moved/large.ts': 3 }, error: 'src/moved/large.ts: exception increased' },
      { name: 'one exception moves to one file only', files: { 'src/a/large.ts': 3, 'src/b/large.ts': 3 }, exceptions: { 'src/a/large.ts': 3, 'src/b/large.ts': 3 }, error: 'src/b/large.ts: exception increased' },
    ])('source-size policy on a rename: $name', ({ files, exceptions, error }) => {
      const dir = mkdtempSync(join(tmpdir(), 'source-size-rename-'));
      try {
        for (const folder of ['scripts', 'docs', 'src']) mkdirSync(join(dir, folder));
        const audit = join(dir, 'scripts/maintainability-audit.mjs');
        writeFileSync(audit, readFileSync(script));
        const previous = join(dir, 'previous.json');
        writeFileSync(previous, JSON.stringify({ limit: 2, exceptions: { 'src/large.ts': 3 } }));
        writeFileSync(join(dir, 'docs/source-size-ratchet.json'), JSON.stringify({ limit: 2, exceptions }));
        for (const [path, lines] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), 'a\n'.repeat(lines));
        }
        const result = spawnSync(process.execPath, [audit, '--source-size-check', '--previous-source-size-policy', previous], { encoding: 'utf8' });
        if (error) {
          expect(result.status).toBe(1);
          expect(result.stderr).toContain(error);
        } else {
          expect(result.status, result.stderr).toBe(0);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    const ring = {
      'src/systems/a.ts': "import { b } from './b';\nexport const a = b;",
      'src/systems/b.ts': "import { a } from './a';\nexport const b = a;",
    };

    it('a new runtime cycle fails against a cycle-free baseline', () => {
      const result = runAuditIn(ring, { ...none, runtimeCycles: [], allEdgeCycles: [] });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('NEW runtime cycle');
    });

    it('a cycle that gained a member fails and names the member', () => {
      const grown = {
        ...ring,
        'src/systems/b.ts': "import { c } from './c';\nexport const b = c;",
        'src/systems/c.ts': "import { a } from './a';\nexport const c = a;",
        'src/systems/a.ts': "import { b } from './b';\nexport const a = b;",
      };
      const baselineRing = ['src/systems/a.ts', 'src/systems/b.ts'];
      const result = runAuditIn(grown, { ...none, runtimeCycles: [baselineRing], allEdgeCycles: [baselineRing] });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('NEW runtime cycle');
      expect(result.stderr).toContain('gained [src/systems/c.ts]');
    });

    it('a cycle that no longer exists fails too (the baseline ratchets down, never lingers)', () => {
      const dag = { 'src/systems/a.ts': "import { b } from './b';\nexport const a = b;", 'src/systems/b.ts': 'export const b = 1;' };
      const result = runAuditIn(dag, { ...none, runtimeCycles: [['src/systems/a.ts', 'src/systems/b.ts']] });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('REMOVED runtime cycle');
    });

    it('a new edge inside an already-listed layer pair fails (pairs are compared with their counts)', () => {
      const files = {
        'src/adapters/ui/panel.ts': "import { x } from '../../systems/x';\nexport const p = x;",
        'src/adapters/ui/other.ts': "import { x } from '../../systems/x';\nexport const o = x;",
        'src/systems/x.ts': 'export const x = 1;',
      };
      const result = runAuditIn(files, { ...none, crossLayerEdges: [{ pair: 'adapters -> systems', count: 1 }] });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('NEW cross-layer edge: adapters -> systems (2 runtime edges)');
    });

    it('a matching baseline passes', () => {
      const files = { 'src/systems/a.ts': 'export const a = 1;' };
      expect(runAuditIn(files, none).status).toBe(0);
    });
  });
});

describe('#1361 — the core type compatibility barrel is shrink-only', () => {
  const root = resolve(__dirname, '../..');
  const script = resolve(root, 'scripts/maintainability-audit.mjs');
  const audit = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(cwd, 'scripts/maintainability-audit.mjs'), ...args], { cwd, encoding: 'utf8' });

  const inTree = <T>(files: Record<string, string>, maxima: { maxLocalDeclarations: number; maxProductionImporters: number } | null, run: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), 'core-types-ratchet-'));
    try {
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      mkdirSync(join(dir, 'docs'), { recursive: true });
      writeFileSync(join(dir, 'scripts/maintainability-audit.mjs'), readFileSync(script, 'utf8'));
      writeFileSync(join(dir, 'docs/maintainability-audit-baseline.json'), JSON.stringify({ schema: 1, runtimeCycles: [], allEdgeCycles: [], crossLayerEdges: [] }));
      writeFileSync(join(dir, 'docs/source-size-ratchet.json'), JSON.stringify({ limit: 2000, exceptions: {} }));
      if (maxima) writeFileSync(join(dir, 'docs/core-types-barrel-ratchet.json'), JSON.stringify({ schema: 1, ...maxima }));
      for (const [path, source] of Object.entries(files)) {
        mkdirSync(join(dir, path, '..'), { recursive: true });
        writeFileSync(join(dir, path), source);
      }
      return run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const metricsIn = (files: Record<string, string>) =>
    inTree(files, null, dir => JSON.parse(audit(dir, '--core-types').stdout) as Record<string, number>);

  const barrel = 'export interface A { a: number }\nexport type B = string;\n';
  const consumer = (name: string, form = "import type { A } from '../core/types';") => ({ [`src/systems/${name}.ts`]: `${form}\nexport const ${name}: A | null = null;` });

  // 1.7 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('the real repository is within its checked-in maxima', () => {
    const result = spawnSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }, simTimeout(848));

  it('the real maxima are exactly tight or the repo has improved past them (never a loose cushion)', () => {
    const maxima = JSON.parse(readFileSync(resolve(root, 'docs/core-types-barrel-ratchet.json'), 'utf8')) as { maxLocalDeclarations: number; maxProductionImporters: number };
    const measured = JSON.parse(spawnSync(process.execPath, [script, '--core-types'], { cwd: root, encoding: 'utf8' }).stdout) as { localDeclarations: number; productionImporters: number };
    expect(measured.localDeclarations).toBeLessThanOrEqual(maxima.maxLocalDeclarations);
    expect(measured.productionImporters).toBeLessThanOrEqual(maxima.maxProductionImporters);
    expect(maxima.maxLocalDeclarations - measured.localDeclarations, 'tighten maxLocalDeclarations to the measured value').toBe(0);
    expect(maxima.maxProductionImporters - measured.productionImporters, 'tighten maxProductionImporters to the measured value').toBe(0);
  });

  it('type-only importers are visible: type-inclusive fan-in counts what runtime fan-in cannot see', () => {
    const metrics = metricsIn({ 'src/core/types.ts': barrel, ...consumer('one'), ...consumer('two', "import { type A } from '../core/types';") });
    expect(metrics.runtimeFanIn).toBe(0);
    expect(metrics.allEdgeFanIn).toBe(2);
    expect(metrics.productionImporters).toBe(2);
  });

  it('a compatibility re-export is not a locally owned declaration', () => {
    const metrics = metricsIn({
      'src/core/types.ts': `${barrel}export type { Moved } from './types/moved';\nexport { type Moved2 } from './types/moved';\n`,
      'src/core/types/moved.ts': 'export interface Moved { m: number }\nexport type Moved2 = string;\n',
    });
    expect(metrics.localDeclarations).toBe(2);
    expect(metrics.exports).toBe(4);
  });

  it('adding a local domain type beyond the maximum fails', () => {
    const files = { 'src/core/types.ts': `${barrel}export interface C { c: number }\n`, ...consumer('one') };
    const result = inTree(files, { maxLocalDeclarations: 2, maxProductionImporters: 1 }, dir => audit(dir, '--check'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('localDeclarations grew to 3 (maximum 2)');
  });

  it('adding a production barrel importer beyond the maximum fails', () => {
    const files = { 'src/core/types.ts': barrel, ...consumer('one'), ...consumer('two') };
    const result = inTree(files, { maxLocalDeclarations: 2, maxProductionImporters: 1 }, dir => audit(dir, '--check'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('productionImporters grew to 2 (maximum 1)');
  });

  it('removing declarations and migrating importers away passes', () => {
    const files = {
      'src/core/types.ts': "export interface A { a: number }\nexport type { B } from './types/b';\n",
      'src/core/types/b.ts': 'export type B = string;\n',
      ...consumer('one'),
      ...consumer('two', "import type { B } from '../core/types/b';"),
    };
    const result = inTree(files, { maxLocalDeclarations: 2, maxProductionImporters: 2 }, dir => audit(dir, '--check'));
    expect(result.status, result.stderr).toBe(0);
  });

  it('a ratchet at exactly the measured values passes', () => {
    const files = { 'src/core/types.ts': barrel, ...consumer('one') };
    expect(inTree(files, { maxLocalDeclarations: 2, maxProductionImporters: 1 }, dir => audit(dir, '--check')).status).toBe(0);
  });
});

describe('#1220 — a production queue grows through exactly one validated enqueue', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const files = walkTs(resolve(root, 'src')).map(file => ({
    path: file.slice(root.length + 1),
    source: readFileSync(file, 'utf8'),
  }));
  const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  /** `[...something.productionQueue, <item>]`: appending to a queue by hand. Prepends/filters are different shapes. */
  const APPEND = /\[\s*\.\.\.[\w.?!\[\]'"]*productionQueue\s*,/;
  const appenders = (list: Array<{ path: string; source: string }>) =>
    list.filter(file => APPEND.test(strip(file.source))).map(file => file.path);

  it('only production-queue.commands appends to a production queue by hand', () => {
    expect(appenders(files)).toEqual(['src/domain/cities/production-queue.commands.ts']);
  });

  it('every caller of enqueueCityProduction reads the typed result instead of assuming success', () => {
    const callers = files.filter(file => /\benqueueCityProduction\(/.test(strip(file.source))
      && file.path !== 'src/domain/cities/production-queue.commands.ts');
    expect(callers.map(file => file.path).sort()).toEqual([
      'src/engine/commands/city-tech-reducers.ts',
      'src/engine/setup/scenario-steps/freight-replay.ts',
    ]);
    for (const caller of callers) {
      expect(strip(caller.source), caller.path).toMatch(/enqueueCityProduction\([^)]*\)[\s\S]{0,400}\.ok\b|\.ok\b[\s\S]{0,400}enqueueCityProduction\(/);
    }
  });

  it('the Build tab and the idle-city recommendation read the same list the enqueue validates against', () => {
    const enqueue = files.find(file => file.path === 'src/domain/cities/production-queue.commands.ts')!.source;
    const recommendation = files.find(file => file.path === 'src/domain/cities/idle-cities.queries.ts')!.source;
    const panel = files.find(file => file.path === 'src/adapters/ui/city-panel.ts')!.source;
    expect(strip(enqueue)).toMatch(/getQueueableProductionForCity\(/);
    expect(strip(recommendation)).toMatch(/getQueueableProductionForCity\(/);
    expect(strip(panel)).toMatch(/getQueueableProductionForCity\(/);
  });

  describe('the check itself is not vacuous', () => {
    it('catches a hand-appended queue in a new file', () => {
      expect(appenders([{ path: 'src/x.ts', source: 'const c = { ...city, productionQueue: [...city.productionQueue, id] };' }])).toEqual(['src/x.ts']);
      expect(appenders([{ path: 'src/x.ts', source: 'const c = { productionQueue: [...state.cities[id].productionQueue, "a"] };' }])).toEqual(['src/x.ts']);
    });
    it('ignores prepends, filters and comments', () => {
      expect(appenders([{ path: 'src/x.ts', source: 'productionQueue: [id, ...city.productionQueue.filter(i => i !== id)]' }])).toEqual([]);
      expect(appenders([{ path: 'src/x.ts', source: '// productionQueue: [...city.productionQueue, id]' }])).toEqual([]);
    });
  });
});

describe('#1221 — a diplomatic action runs only after the one eligibility the offer surface uses', () => {
  const root = resolve(__dirname, '../..');
  const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
  /** Source of the first function/loop body starting at `start`, up to the next top-level closing brace. */
  const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const callsResolverBefore = (source: string, anchor: RegExp, writer: RegExp): boolean => {
    const clean = stripComments(source);
    const anchorAt = clean.search(anchor);
    if (anchorAt < 0) return false;
    const tail = clean.slice(anchorAt);
    const writerAt = tail.search(writer);
    const resolverAt = tail.search(/\bresolveDiplomaticAction\(/);
    return resolverAt >= 0 && writerAt >= 0 && resolverAt < writerAt;
  };

  it('the player executor revalidates with resolveDiplomaticAction before its first bilateral write', () => {
    expect(callsResolverBefore(
      read('src/domain/diplomacy/diplomacy.commands.ts'),
      /export function applyDiplomaticAction\(/,
      /\b(declareMajorWar|proposeTreatyAgreement|proposeVassalage|proposeIndependence|releaseVassal|defendVassal|reabsorbBreakaway)\(/,
    )).toBe(true);
  });

  it('the AI decision loop revalidates each batched decision before it writes war, peace or a treaty', () => {
    expect(callsResolverBefore(
      read('src/engine/ai/ai-diplomacy-turn.ts'),
      /for \(const decision of decisions\)/,
      /\b(dispatchEngineDiplomacyAction|declareMajorWar|proposeTreatyAgreement)\(/,
    )).toBe(true);
  });

  it('the diplomacy panel shows the executor-derived offer list, not the raw state-less offer table', () => {
    const panel = read('src/adapters/ui/diplomacy-panel.ts');
    expect(panel).toMatch(/getAvailableDiplomaticActions\(/);
    expect(stripComments(panel)).not.toMatch(/\bgetAvailableActions\b/);
  });

  it('the command reducer and controller turn a refusal into player copy instead of swallowing it', () => {
    const reducer = read('src/engine/commands/diplomacy-crisis-reducers.ts');
    expect(reducer).toContain('DIPLOMATIC_ACTION_DENIAL_MESSAGES');
    expect(reducer).toContain('DIPLOMATIC_REQUEST_DENIAL_MESSAGES');
    const controller = read('src/application/controllers/diplomacy-actions-controller.ts');
    expect(controller).toContain('dispatchPlayerDiplomacyCommand(');
    expect(controller).toContain('deps.showNotification(attempt.message');
    expect(controller).toContain('deps.showNotification(accepted.message');
  });

  describe('the check itself is not vacuous', () => {
    const writer = /\bproposeTreatyAgreement\(/;
    it('rejects a path that writes before it asks', () => {
      const source = 'export function applyDiplomaticAction() {\n  proposeTreatyAgreement(a);\n  resolveDiplomaticAction(a);\n}';
      expect(callsResolverBefore(source, /export function applyDiplomaticAction\(/, writer)).toBe(false);
    });
    it('rejects a path that never asks', () => {
      expect(callsResolverBefore('export function applyDiplomaticAction() { proposeTreatyAgreement(a); }', /export function applyDiplomaticAction\(/, writer)).toBe(false);
    });
    it('does not accept the resolver named only in a comment', () => {
      const source = 'export function applyDiplomaticAction() {\n  // resolveDiplomaticAction(a) was run by the caller\n  proposeTreatyAgreement(a);\n}';
      expect(callsResolverBefore(source, /export function applyDiplomaticAction\(/, writer)).toBe(false);
    });
    it('accepts the resolver first', () => {
      const source = 'export function applyDiplomaticAction() {\n  if (!resolveDiplomaticAction(a).ok) return;\n  proposeTreatyAgreement(a);\n}';
      expect(callsResolverBefore(source, /export function applyDiplomaticAction\(/, writer)).toBe(true);
    });
  });
});

describe('#1222 — starting a spy mission is a typed command that revalidates, never a throw', () => {
  const root = resolve(__dirname, '../..');
  const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
  const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  /** Body of `export function <name>(` up to the next top-level `\n}`. */
  const functionBody = (source: string, name: string): string | null => {
    const clean = stripComments(source);
    const start = clean.indexOf(`export function ${name}(`);
    if (start < 0) return null;
    const end = clean.indexOf('\n}', start);
    return end < 0 ? null : clean.slice(start, end);
  };
  const throwsOrSkipsEligibility = (source: string): boolean => {
    const body = functionBody(source, 'startMission');
    return body === null || /\bthrow\b/.test(body) || !/\bgetMissionStartDenial\(/.test(body);
  };

  it('startMission asks getMissionStartDenial and never throws for an invalid command', () => {
    expect(throwsOrSkipsEligibility(read('src/systems/espionage-missions.ts'))).toBe(false);
  });

  const callersOf = (pattern: RegExp) => readdirSync(resolve(root, 'src'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map(entry => resolve(entry.parentPath, entry.name))
    .filter(file => pattern.test(stripComments(readFileSync(file, 'utf8'))))
    .map(file => file.slice(root.length + 1))
    .sort();

  it('#1780: startMission is reached only through startMissionForCiv, which adds the remote-target gate', () => {
    expect(callersOf(/\bstartMission\(/).filter(path => path !== 'src/systems/espionage-missions.ts'))
      .toEqual(['src/systems/espionage-remote-targets.ts']);
    const wrapper = stripComments(read('src/systems/espionage-remote-targets.ts'));
    expect(wrapper).toMatch(/getRemoteMissionTargetDenial\(/);
  });

  it('the only caller is the espionage command reducer, and it inspects the typed result', () => {
    const callers = callersOf(/\bstartMissionForCiv\(/).filter(path => path !== 'src/systems/espionage-remote-targets.ts');
    expect(callers).toEqual(['src/engine/commands/espionage-action-reducers.ts']);
    for (const path of callers) {
      const source = stripComments(read(path));
      const calls = source.match(/\bstartMissionForCiv\(/g)?.length ?? 0;
      const checks = source.match(/\bstarted\.ok\b|!started\.ok\b/g)?.length ?? 0;
      expect(checks, `${path} must inspect every startMissionForCiv result`).toBeGreaterThanOrEqual(calls);
    }
  });

  it('the panel offers a mission only if the same eligibility source would let it start', () => {
    expect(read('src/application/controllers/espionage-panel-actions-controller.ts')).toMatch(/getMissionStartDenial\(/);
    expect(read('src/application/controllers/espionage-panel-actions-controller.ts')).toContain('START_MISSION_FAILURE_MESSAGES');
  });

  describe('the check itself is not vacuous', () => {
    it('rejects a startMission that throws', () => {
      expect(throwsOrSkipsEligibility('export function startMission() {\n  getMissionStartDenial(a);\n  throw new Error("x");\n}')).toBe(true);
    });
    it('rejects a startMission that never asks the eligibility source', () => {
      expect(throwsOrSkipsEligibility('export function startMission() {\n  return { ok: true };\n}')).toBe(true);
    });
    it('does not count a throw that only appears in a comment', () => {
      expect(throwsOrSkipsEligibility('export function startMission() {\n  // used to throw new Error\n  getMissionStartDenial(a);\n}')).toBe(false);
    });
  });
});

describe('#1223 — an air mission failure is a closed typed reason with one copy map', () => {
  const root = resolve(__dirname, '../..');
  const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
  const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  /** True when `source` still declares a free-string failure reason on a result type. */
  const hasFreeStringReason = (source: string): boolean => /\breason:\s*string\b/.test(stripComments(source));
  /** Body of `export function <name>(` up to the next top-level `\n}`. */
  const functionBody = (source: string, name: string): string | null => {
    const clean = stripComments(source);
    const start = clean.indexOf(`export function ${name}(`);
    if (start < 0) return null;
    const end = clean.indexOf('\n}', start);
    return end < 0 ? null : clean.slice(start, end);
  };
  const asksBeforeWriting = (source: string, name: string): boolean => {
    const body = functionBody(source, name);
    if (body === null) return false;
    const asked = body.search(/\bgetAirStrikeDenial\(/);
    const wrote = body.search(/\bresolveCombat\(|\bapplyAirCombatResult\(|\bapplyCitySiegeOutcome\(/);
    return asked >= 0 && wrote >= 0 && asked < wrote;
  };

  it('the air result types carry no free-string reason', () => {
    expect(hasFreeStringReason(read('src/systems/air-operations-system.ts'))).toBe(false);
    expect(hasFreeStringReason(read('src/domain/combat/air-mission-failure.catalog.ts'))).toBe(false);
  });

  it('the executor and the #1213 forecast preflight share one strike eligibility source', () => {
    expect(asksBeforeWriting(read('src/systems/air-operations-system.ts'), 'resolveAirStrike')).toBe(true);
    const forecast = stripComments(read('src/application/view-models/air-strike-forecast-projection.ts'));
    expect(forecast).toMatch(/\bgetAirStrikeDenial\(/);
    // No second, confirm-only vocabulary: the forecast neither re-derives legality nor words its own refusal.
    expect(forecast).not.toMatch(/\bgetLegalAirMissionTargets\b/);
    expect(forecast).not.toMatch(/\bgetAirMissionDenial\b/);
    expect(forecast).toContain('AIR_MISSION_FAILURE_MESSAGES');
  });

  it('every player-facing air executor failure is worded from the one copy map', () => {
    for (const path of [
      'src/application/controllers/map-pending-intent.ts',
      'src/application/controllers/selection-commands-air.ts',
    ]) {
      expect(read(path), path).toContain('AIR_MISSION_FAILURE_MESSAGES[');
    }
  });

  it('the AI never branches on an air failure reason: it only skips a refused action', () => {
    for (const path of ['src/engine/ai/ai-major-turn.ts', 'src/engine/ai/ai-tactics.ts']) {
      expect(stripComments(read(path)), path).not.toMatch(/\.reason\s*[!=]==?\s*'/);
    }
  });

  describe('the checks themselves are not vacuous', () => {
    it('rejects a result type that still allows any string', () => {
      expect(hasFreeStringReason('type R = { ok: false; state: S; reason: string };')).toBe(true);
    });
    it('does not count a free-string reason that only appears in a comment', () => {
      expect(hasFreeStringReason('// the old type was { reason: string }\ntype R = { reason: AirMissionFailureReason };')).toBe(false);
    });
    it('rejects an executor that writes before it asks the eligibility source', () => {
      const source = 'export function resolveAirStrike() {\n  resolveCombat(a);\n  getAirStrikeDenial(a);\n}';
      expect(asksBeforeWriting(source, 'resolveAirStrike')).toBe(false);
    });
    it('rejects an executor that never asks', () => {
      expect(asksBeforeWriting('export function resolveAirStrike() {\n  resolveCombat(a);\n}', 'resolveAirStrike')).toBe(false);
    });
    it('accepts an executor that asks first', () => {
      const source = 'export function resolveAirStrike() {\n  if (getAirStrikeDenial(a)) return;\n  resolveCombat(a);\n}';
      expect(asksBeforeWriting(source, 'resolveAirStrike')).toBe(true);
    });
  });
});

describe('#1219 — a unit-vs-unit exchange only starts through the canonical attack legality', () => {
  function walkTs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = resolve(dir, e.name);
      return e.isDirectory() ? walkTs(full) : /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }
  const root = resolve(__dirname, '../..');
  const files = walkTs(resolve(root, 'src')).map(file => ({
    path: file.slice(root.length + 1),
    source: readFileSync(file, 'utf8'),
  }));

  it('every resolveCombat caller either ran the legality first or is a named, pinned exemption', () => {
    expect(findAttackContractViolations(files)).toEqual([]);
  });

  it('the pinned exemptions are exactly the world actors and air missions that exist', () => {
    expect(Object.keys(EXPECTED_EXEMPTIONS).sort()).toEqual([
      'src/systems/air-operations-system.ts',
      'src/systems/airborne-system.ts',
      'src/systems/unit-attack-execution.ts',
    ]);
  });

  it('AI tactical planning never peeks at combat dice via deterministicCombatSeed or resolveCombat (#1956)', () => {
    for (const path of ['src/engine/ai/ai-tactics.ts', 'src/engine/ai/ai-tactics-prediction.ts']) {
      const code = stripComments(readFileSync(resolve(root, path), 'utf8'));
      expect(code, path).not.toMatch(/\bdeterministicCombatSeed\b/);
      expect(code, path).not.toMatch(/\bresolveCombat\b/);
    }
  });

  describe('the check itself is not vacuous', () => {
    const fighter = (body: string) => `function fightIt(state) {\n${body}\n}\n`;
    const run = (path: string, source: string) => findAttackContractViolations([{ path, source }])
      .filter(violation => violation.line !== 0);

    it('rejects a new executor that resolves a fight with no legality', () => {
      const violations = run('src/engine/ai/new-executor.ts', fighter('  const result = resolveCombat(a, d, map, seed);'));
      expect(violations).toHaveLength(1);
      expect(violations[0]!.message).toMatch(/no canonical attack legality/);
    });

    it('accepts the same executor once it runs the canonical check first', () => {
      for (const token of ['resolveUnitVsUnitAttack', 'canUnitAttackTarget', 'getEmbarkedAssaultTarget']) {
        const source = fighter(`  if (!${token}(state, a, d).ok) return state;\n  const result = resolveCombat(a, d, map, seed);`);
        expect(run('src/engine/ai/new-executor.ts', source)).toEqual([]);
      }
    });

    it('does not accept a legality token that only appears in a comment', () => {
      const source = fighter('  // canUnitAttackTarget(...) was checked by the caller, trust me\n  const result = resolveCombat(a, d, map, seed);');
      expect(run('src/engine/ai/new-executor.ts', source)).toHaveLength(1);
    });

    it('does not accept legality that belongs to a different function', () => {
      const source = 'function other(state) { return canUnitAttackTarget(state, a, c); }\n\n'
        + 'function sneaky(state) {\n  return resolveCombat(a, d, map, seed);\n}\n';
      expect(run('src/engine/ai/new-executor.ts', source)).toHaveLength(1);
    });

    it('rejects an exemption with an unknown category, a throwaway reason, or no call beneath it', () => {
      expect(run('src/x.ts', fighter('  // attack-contract-exempt: because: trust me please\n  resolveCombat(a, d, map, seed);'))[0]!.message)
        .toMatch(/unknown attack-contract-exempt category/);
      expect(run('src/x.ts', fighter('  // attack-contract-exempt: preview: ok\n  resolveCombat(a, d, map, seed);'))
        .some(violation => /real reason/.test(violation.message))).toBe(true);
      expect(run('src/x.ts', fighter('  // attack-contract-exempt: preview: scored only, never applied\n  const nothing = 1;'))
        .some(violation => /stale/.test(violation.message))).toBe(true);
    });

    it('rejects an exemption that is not in the pinned table (no accidental exemptions)', () => {
      const all = findAttackContractViolations([{
        path: 'src/systems/brand-new-world-actor.ts',
        source: fighter('  // attack-contract-exempt: world-actor: a new monster picks its own prey\n  resolveCombat(a, d, map, seed);'),
      }]);
      expect(all.some(violation => /expected 0 "world-actor" exemption\(s\), found 1/.test(violation.message))).toBe(true);
    });
  });

  describe('#1830 — every resolveCombat() caller in src/ passes the 7th state argument', () => {
    it('passes GameState at every production resolveCombat() call site', () => {
      expect(findResolveCombatStateArgViolations(files)).toEqual([]);
    });

    it('is not vacuous: rejects 6-arg or explicit-undefined calls and accepts 7-arg calls', () => {
      expect(findResolveCombatStateArgViolations([{
        path: 'src/engine/ai/bad.ts',
        source: 'const r = resolveCombat(a, d, state.map, seed, ctx, era);',
      }])).toHaveLength(1);
      expect(findResolveCombatStateArgViolations([{
        path: 'src/engine/ai/bad-undef.ts',
        source: 'const r = resolveCombat(a, d, state.map, seed, ctx, era, undefined);',
      }])).toHaveLength(1);
      expect(findResolveCombatStateArgViolations([{
        path: 'src/engine/ai/good.ts',
        source: 'const r = resolveCombat(a, d, state.map, seed, ctx, era, state);',
      }])).toEqual([]);
    });
  });

  describe('#2460 (M2.1) — root LOC and direct mutation budget ratchets (main.ts & turn-manager.ts)', () => {
    const projectRoot = resolve(__dirname, '../..');
    const ratchetScript = resolve(projectRoot, 'scripts/root-budget-ratchet.mjs');
    const baselinePath = resolve(projectRoot, 'scripts/data/root-budget-baseline.json');

    const runSyntheticRatchet = (opts: {
      mainSource: string;
      turnManagerSource: string;
      baseline: {
        schemaVersion: number;
        mainMaxCeiling: number;
        files: Record<string, { maxLines: number; maxDirectMutations: number }>;
      };
      previousBaseline?: {
        schemaVersion: number;
        mainMaxCeiling: number;
        files: Record<string, { maxLines: number; maxDirectMutations: number }>;
      };
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'root-budget-ratchet-'));
      try {
        mkdirSync(join(dir, 'src/engine/turn'), { recursive: true });
        mkdirSync(join(dir, 'scripts/data'), { recursive: true });
        writeFileSync(join(dir, 'src/main.ts'), opts.mainSource);
        writeFileSync(join(dir, 'src/engine/turn/turn-manager.ts'), opts.turnManagerSource);
        writeFileSync(join(dir, 'scripts/data/root-budget-baseline.json'), JSON.stringify(opts.baseline, null, 2));
        const args = [ratchetScript, 'check', '--root', dir];
        if (opts.previousBaseline) {
          const prevPath = join(dir, 'previous-baseline.json');
          writeFileSync(prevPath, JSON.stringify(opts.previousBaseline, null, 2));
          args.push('--previous', prevPath);
        }
        return spawnSync(process.execPath, args, { encoding: 'utf8' });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const sampleMain = 'export const a = 1;\nstate.units[id] = next;\nsession.commit(next);\n';
    const sampleTurnManager = 'export const b = 1;\nstate.cities[id].productionQueue.push("w");\n';
    const matchingBaseline = {
      schemaVersion: 1,
      mainMaxCeiling: 600,
      files: {
        'src/main.ts': { maxLines: 3, maxDirectMutations: 2 },
        'src/engine/turn/turn-manager.ts': { maxLines: 2, maxDirectMutations: 1 },
      },
    };

    it('matches the checked-in root budget baseline with main.ts locked well below 600 LOC and 0 direct mutations', () => {
      const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
        schemaVersion: number;
        mainMaxCeiling: number;
        files: Record<string, { maxLines: number; maxDirectMutations: number }>;
      };
      expect(baseline.schemaVersion).toBe(1);
      expect(baseline.mainMaxCeiling).toBeLessThanOrEqual(600);
      expect(baseline.files['src/main.ts']?.maxLines).toBeLessThanOrEqual(150);
      expect(baseline.files['src/main.ts']?.maxDirectMutations).toBe(0);
      expect(baseline.files['src/engine/turn/turn-manager.ts']?.maxDirectMutations).toBe(0);

      const result = spawnSync(process.execPath, [ratchetScript, 'check'], { encoding: 'utf8' });
      expect(result.status, result.stderr || result.stdout).toBe(0);
    });

    it('passes when measured LOC and direct mutations match the baseline exactly', () => {
      const result = runSyntheticRatchet({
        mainSource: sampleMain,
        turnManagerSource: sampleTurnManager,
        baseline: matchingBaseline,
        previousBaseline: matchingBaseline,
      });
      expect(result.status, result.stderr || result.stdout).toBe(0);
    });

    it('fails on a deliberate LOC increase in main.ts or turn-manager.ts', () => {
      const result = runSyntheticRatchet({
        mainSource: `${sampleMain}export const extra = 2;\n`,
        turnManagerSource: `${sampleTurnManager}export const extra = 2;\n`,
        baseline: matchingBaseline,
        previousBaseline: matchingBaseline,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/main.ts: LOC increased to 4');
      expect(result.stderr).toContain('src/engine/turn/turn-manager.ts: LOC increased to 3');
    });

    it('fails on a deliberate direct gameplay mutation increase in main.ts or turn-manager.ts', () => {
      const result = runSyntheticRatchet({
        mainSource: 'state.turn += 1;\nstate.units[id] = next;\nsession.commit(next);\n',
        turnManagerSource: 'delete state.units[id];\nstate.cities[id].productionQueue.push("w");\n',
        baseline: matchingBaseline,
        previousBaseline: matchingBaseline,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/main.ts: directMutations increased to 3');
      expect(result.stderr).toContain('src/engine/turn/turn-manager.ts: directMutations increased to 2');
    });

    it('fails when the checked-in baseline raises maxLines or maxDirectMutations against the merge base', () => {
      const raised = {
        schemaVersion: 1,
        mainMaxCeiling: 600,
        files: {
          'src/main.ts': { maxLines: 4, maxDirectMutations: 3 },
          'src/engine/turn/turn-manager.ts': { maxLines: 2, maxDirectMutations: 1 },
        },
      };
      const result = runSyntheticRatchet({
        mainSource: `${sampleMain}state.turn += 1;\n`,
        turnManagerSource: sampleTurnManager,
        baseline: raised,
        previousBaseline: matchingBaseline,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/main.ts: maxLines increased from 3 to 4 against merge base');
      expect(result.stderr).toContain('src/main.ts: maxDirectMutations increased from 2 to 3 against merge base');
    });

    it('independently fails on a deliberate LOC decrease until the baseline is tightened', () => {
      const result = runSyntheticRatchet({
        mainSource: 'state.units[id] = next;\nsession.commit(next);\n',
        turnManagerSource: 'state.cities[id].productionQueue.push("w");\n',
        baseline: matchingBaseline,
        previousBaseline: matchingBaseline,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/main.ts: LOC decreased to 2');
      expect(result.stderr).toContain('src/engine/turn/turn-manager.ts: LOC decreased to 1');
    });

    it('independently fails on a deliberate direct mutation decrease until the baseline is tightened', () => {
      const result = runSyntheticRatchet({
        mainSource: 'export const a = 1;\nexport const c = 2;\nsession.commit(next);\n',
        turnManagerSource: 'export const b = 1;\nexport const d = 2;\n',
        baseline: matchingBaseline,
        previousBaseline: matchingBaseline,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/main.ts: directMutations decreased to 1');
      expect(result.stderr).toContain('src/engine/turn/turn-manager.ts: directMutations decreased to 0');
    });
  });

  describe('#2461 (M2.2) — every actor movement, embarkation, and disembarkation routes through commands', () => {
    const projectRoot = resolve(__dirname, '../..');
    const srcRootDir = resolve(projectRoot, 'src');

    function collectTsFiles(dir: string): string[] {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectTsFiles(full));
        else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
      }
      return out;
    }

    it('restricts direct executeUnitMove / executeValidatedUnitMove calls to the reducer, canonical movement system, and port fallback', () => {
      const allowed = new Set([
        'src/engine/commands/dispatch.ts',
        'src/domain/units/movement.commands.ts',
        'src/domain/units/movement-command-port.commands.ts',
      ]);
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (allowed.has(rel)) continue;
        const src = readFileSync(file, 'utf8');
        if (/\b(executeUnitMove|executeValidatedUnitMove)\s*\(/.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);
    });

    it('restricts direct loadUnitOntoTransport / unloadUnitFromTransport calls to the command reducer and transport system', () => {
      const allowed = new Set([
        'src/engine/commands/dispatch.ts',
        'src/domain/units/transport.commands.ts',
      ]);
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (allowed.has(rel)) continue;
        const src = readFileSync(file, 'utf8');
        if (/\b(loadUnitOntoTransport|unloadUnitFromTransport)\s*\(/.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);
    });

    it('routes beast phase movement through dispatchEngineBeastMove and injects engineMovementCommandPort across world/standing-order phases', () => {
      const beastsSource = readFileSync(resolve(srcRootDir, 'engine/turn/round-phases/beasts.ts'), 'utf8');
      expect(beastsSource).toContain('dispatchEngineBeastMove(');
      expect(beastsSource).not.toMatch(/position:\s*\{\s*\.\.\.move\.toCoord/);

      const phaseFiles = [
        'engine/turn/round-phases/barbarians.ts',
        'engine/turn/round-phases/minor-civs.ts',
        'engine/turn/round-phases/rebels.ts',
        'engine/turn/round-phases/pirates.ts',
        'engine/turn/round-phases/diplomacy-trade.ts',
        'engine/turn/round-phases/per-civ/standing-orders.ts',
        'engine/turn/round-phases/per-civ/start-civ-turn.ts',
      ];
      for (const rel of phaseFiles) {
        const content = readFileSync(resolve(srcRootDir, rel), 'utf8');
        expect(content, `${rel} must inject engineMovementCommandPort`).toContain('engineMovementCommandPort');
      }
    });

    it('restricts direct resolveCombat and applyCombatOutcomeToState calls to canonical combat execution and air missions (#2462)', () => {
      const allowedResolveCombat = new Set([
        'src/domain/combat/combat.queries.ts',
        'src/systems/unit-attack-execution.ts',
        'src/systems/air-operations-system.ts',
        'src/systems/airborne-system.ts',
      ]);
      const allowedApplyOutcome = new Set([
        'src/engine/ai/ai-tactics-prediction.ts',
        'src/systems/air-operations-system.ts',
        'src/systems/airborne-system.ts',
        'src/systems/combat-reward-system.ts',
        'src/systems/unit-attack-execution.ts',
      ]);
      const resolveViolators: string[] = [];
      const applyViolators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        const src = stripComments(readFileSync(file, 'utf8'));
        if (!allowedResolveCombat.has(rel) && /\bresolveCombat\s*\(/.test(src)) {
          resolveViolators.push(rel);
        }
        if (!allowedApplyOutcome.has(rel) && /\bapplyCombatOutcomeToState\s*\(/.test(src)) {
          applyViolators.push(rel);
        }
      }
      expect(resolveViolators).toEqual([]);
      expect(applyViolators).toEqual([]);
    });

    it('routes human, AI, and world-actor unit attacks through dispatchCommand / engineCombatCommandPort (#2462)', () => {
      const playerCombat = readFileSync(resolve(srcRootDir, 'application/controllers/player-combat-actions.ts'), 'utf8');
      expect(playerCombat).toContain('dispatchPlayerAttackCommand(');

      for (const rel of [
        'engine/ai/ai-unit-attack-execution.ts',
        'engine/ai/ai-pirate-response.ts',
        'engine/turn/round-phases/beasts.ts',
      ]) {
        const content = readFileSync(resolve(srcRootDir, rel), 'utf8');
        expect(content, `${rel} must route attacks through dispatchEngineAttackTarget`).toContain('dispatchEngineAttackTarget(');
      }

      for (const rel of [
        'engine/turn/round-phases/barbarians.ts',
        'engine/turn/round-phases/minor-civs.ts',
        'engine/turn/round-phases/rebels.ts',
        'engine/turn/round-phases/pirates.ts',
        'engine/turn/round-phases/per-civ/start-civ-turn.ts',
      ]) {
        const content = readFileSync(resolve(srcRootDir, rel), 'utf8');
        expect(content, `${rel} must inject engineCombatCommandPort`).toContain('engineCombatCommandPort');
      }
    });

    it('restricts direct resolveUnitCityBombardment calls to the command reducer, its defining system, and hypothetical AI lookahead (#2464)', () => {
      const allowedBombardmentCallers = new Set([
        'src/domain/combat/city-bombardment.commands.ts',
        'src/engine/commands/dispatch.ts',
        'src/engine/ai/ai-tactics-prediction.ts',
      ]);
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (allowedBombardmentCallers.has(rel)) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (/\bresolveUnitCityBombardment\s*\(/.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);

      expect(readFileSync(resolve(srcRootDir, 'application/controllers/player-combat-actions.ts'), 'utf8'))
        .toContain('dispatchPlayerBombardCityCommand(');
      for (const rel of [
        'engine/turn/round-phases/per-civ/standing-orders.ts',
        'engine/ai/ai-major-turn.ts',
        'engine/ai/ai-general-command.ts',
      ]) {
        expect(readFileSync(resolve(srcRootDir, rel), 'utf8'), `${rel} must route city bombardment through dispatchEngineBombardCity`)
          .toContain('dispatchEngineBombardCity(');
      }
    });

    it('restricts direct foundCityInState calls to the command reducer and its defining system (#2465)', () => {
      const allowedFounders = new Set([
        'src/systems/city-founding-system.ts',
        'src/engine/commands/city-tech-reducers.ts',
      ]);
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (allowedFounders.has(rel)) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (/\bfoundCityInState\s*\(/.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);

      expect(readFileSync(resolve(srcRootDir, 'application/controllers/player-unit-actions.ts'), 'utf8'))
        .toContain('dispatchPlayerFoundCityCommand(');
      for (const rel of [
        'engine/ai/ai-founding-turn.ts',
        'engine/ai/ai-major-turn.ts',
        'engine/ai/ai-resettlement.ts',
      ]) {
        expect(readFileSync(resolve(srcRootDir, rel), 'utf8'), `${rel} must route city founding through dispatchEngineFoundCity`)
          .toContain('dispatchEngineFoundCity(');
      }
    });

    it('restricts direct production queue and rush-buy mutations to the command reducer and defining modules (#2465)', () => {
      const allowedQueueEditors = new Set([
        'src/domain/cities/production-queue.commands.ts',
        'src/engine/commands/city-tech-reducers.ts',
      ]);
      const allowedRushBuy = new Set([
        'src/systems/rush-buy-system.ts',
        'src/engine/commands/city-tech-reducers.ts',
        'src/engine/setup/scenario-steps/freight-capital.ts',
        'src/engine/setup/scenario-steps/freight-replay.ts',
      ]);
      const queueViolators: string[] = [];
      const rushViolators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        const src = stripComments(readFileSync(file, 'utf8'));
        if (!allowedQueueEditors.has(rel) && /\b(?:reorderCityProductionCommand|removeCityProductionCommand|setIdleProduction)\s*\(/.test(src)) {
          queueViolators.push(rel);
        }
        if (!allowedRushBuy.has(rel) && /\brushBuyActiveProduction\s*\(/.test(src)) {
          rushViolators.push(rel);
        }
      }
      expect(queueViolators).toEqual([]);
      expect(rushViolators).toEqual([]);

      expect(readFileSync(resolve(srcRootDir, 'application/controllers/city-panel-actions-controller.ts'), 'utf8'))
        .toContain('dispatchPlayerRushBuyCommand(');
      expect(readFileSync(resolve(srcRootDir, 'engine/ai/ai-production.ts'), 'utf8'))
        .toContain('dispatchEngineCityProduction(');
      expect(readFileSync(resolve(srcRootDir, 'engine/ai/ai-treasury.ts'), 'utf8'))
        .toContain('dispatchEngineRushBuy(');
    });

    it('restricts direct research queue mutations to the command reducer and defining module (#2465)', () => {
      const allowedResearchMutators = new Set([
        'src/domain/cities/research-queue.commands.ts',
        'src/engine/commands/city-tech-reducers.ts',
      ]);
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (allowedResearchMutators.has(rel)) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (/\b(?:enqueueResearch|moveQueuedResearch|removeQueuedResearch|activateNextQueuedResearch)\s*\(/.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);

      expect(readFileSync(resolve(srcRootDir, 'application/controllers/knowledge-panel-actions-controller.ts'), 'utf8'))
        .toContain('dispatchPlayerSelectTechCommand(');
      expect(readFileSync(resolve(srcRootDir, 'application/controllers/turn-required-choices.ts'), 'utf8'))
        .toContain('dispatchPlayerSelectTechCommand(');
      expect(readFileSync(resolve(srcRootDir, 'engine/ai/ai-research.ts'), 'utf8'))
        .toContain('dispatchEngineSelectTech(');
    });

    it('restricts direct crisis, concession, appeasement, boon, homeland, and pirate-deal mutations in controllers and AI to dispatchCommand (#2466)', () => {
      const guardedDirs = ['src/application/controllers/', 'src/engine/ai/'];
      const directCrisisPattern = /\b(?:applySendAid|applyQuarantine|applyRemedy|applyEmpireContainment|appeaseFaction|concedeToMovement|payPirateTribute|hirePirateFlotilla|chooseBoon|confirmHomeland)\s*\(/;
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (!guardedDirs.some(prefix => rel.startsWith(prefix))) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (directCrisisPattern.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);

      for (const rel of [
        'application/controllers/diplomacy-actions-controller.ts',
        'application/controllers/city-panel-actions-controller.ts',
        'application/controllers/world-threat-panel-actions-controller.ts',
        'application/controllers/turn-required-choices.ts',
        'application/controllers/homeland-panel-controller.ts',
      ]) {
        expect(readFileSync(resolve(srcRootDir, rel), 'utf8'), `${rel} must route crisis/choice mutations through dispatchPlayerCrisisChoiceCommand`)
          .toContain('dispatchPlayerCrisisChoiceCommand(');
      }
      for (const rel of [
        'engine/ai/ai-crisis-response.ts',
        'engine/ai/ai-governance-turn.ts',
        'engine/ai/ai-pirate-response.ts',
        'engine/ai/ai-civil-units.ts',
      ]) {
        expect(readFileSync(resolve(srcRootDir, rel), 'utf8'), `${rel} must route AI crisis/choice mutations through dispatchEngineCrisisChoice`)
          .toContain('dispatchEngineCrisisChoice(');
      }
    });

    it('restricts direct bilateral and city-state diplomacy mutations in controllers and AI to dispatchCommand (#2466)', () => {
      const guardedDirs = ['src/application/controllers/', 'src/engine/ai/'];
      const directDiplomacyPattern = /\b(?:applyDiplomaticAction|acceptDiplomaticRequest|rejectDiplomaticRequest|proposeTreatyAgreement|proposeVassalage|breakTreaty|declareWarGoal|proposeSettlement|acceptSettlementOffer|performMinorCivGift|performMinorCivFestival|performMinorCivReparations|setMinorCivWarState)\s*\(/;
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (!guardedDirs.some(prefix => rel.startsWith(prefix))) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (directDiplomacyPattern.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);

      for (const rel of [
        'application/controllers/diplomacy-actions-controller.ts',
        'application/controllers/border-confrontation-actions-controller.ts',
        'application/controllers/map-engagements.ts',
        'application/controllers/player-unit-actions.ts',
      ]) {
        expect(readFileSync(resolve(srcRootDir, rel), 'utf8'), `${rel} must route diplomacy mutations through dispatchPlayerDiplomacyCommand`)
          .toContain('dispatchPlayerDiplomacyCommand(');
      }
      for (const rel of [
        'engine/ai/ai-diplomacy-turn.ts',
        'engine/ai/ai-diplomacy.ts',
      ]) {
        expect(readFileSync(resolve(srcRootDir, rel), 'utf8'), `${rel} must route AI diplomacy mutations through dispatchEngineDiplomacyAction`)
          .toContain('dispatchEngineDiplomacyAction(');
      }
    });

    it('restricts direct unit, empire, espionage, and strategic mutations in controllers, bootstrap, adapters, main, and AI to dispatchCommand (#2467)', () => {
      const guardedPrefixes = [
        'src/application/controllers/',
        'src/application/bootstrap.ts',
        'src/adapters/',
        'src/main.ts',
        'src/engine/ai/',
      ];
      const directMutatorPattern = /\b(?:applyUnitUpgrade|removePlayerUnitFromState|fortifyUnitInState|setGovernancePolicy|assignGovernor|removeGovernor|moveGovernor|setFederalismStance|setCityLevy|chooseCircularManufacturingMaterial|chooseEventChainOption|applyHoardChoice|spawnGeneralForCiv|donateToContest|establishQuestAwareRoute|applyRouteControl|setCommerceResourcePolicy|setFuelConservationPolicy|runCounterIntelSweep|goPublicAboutIncident|executeStrategicLaunch)\s*\(/;
      const violators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (!guardedPrefixes.some(prefix => rel === prefix || rel.startsWith(prefix))) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (directMutatorPattern.test(src)) {
          violators.push(rel);
        }
      }
      expect(violators).toEqual([]);

      // Canonical round pipeline runs through dispatchCommand('round:advance')
      expect(readFileSync(resolve(srcRootDir, 'application/controllers/turn-round-replay.ts'), 'utf8'))
        .toContain('createRoundAdvanceCommand(');
    });

    it('guarantees zero DOM or adapter/application dependencies enter simulation code (#2467)', () => {
      const simulationRoots = ['src/engine/', 'src/domain/', 'src/systems/', 'src/core/', 'src/kernel/'];
      const forbiddenImportPattern = /\bfrom\s+['"]@\/(?:adapters|application)\//;
      const forbiddenDomPattern = /\b(?:HTMLElement|HTMLCanvasElement|HTMLDivElement|HTMLButtonElement|CanvasRenderingContext2D|MutationObserver|document\.(?:getElementById|querySelector|createElement|body|addEventListener)|window\.(?:addEventListener|prompt|confirm|alert|location))\b/;
      const importViolators: string[] = [];
      const domViolators: string[] = [];
      for (const file of collectTsFiles(srcRootDir)) {
        const rel = file.slice(projectRoot.length + 1).replace(/\\/g, '/');
        if (!simulationRoots.some(prefix => rel.startsWith(prefix))) continue;
        const src = stripComments(readFileSync(file, 'utf8'));
        if (forbiddenImportPattern.test(src)) importViolators.push(rel);
        if (forbiddenDomPattern.test(src)) domViolators.push(rel);
      }
      expect(importViolators).toEqual([]);
      expect(domViolators).toEqual([]);
    });
  });
});

