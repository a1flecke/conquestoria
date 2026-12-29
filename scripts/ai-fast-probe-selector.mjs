#!/usr/bin/env node
/**
 * #2446: Static affected-probe selector and invalidation fingerprint for AI fast probes.
 *
 * Maps changed files to the minimal affected subset of Layer 1 invariants
 * (`tests/engine/ai/invariants/*.test.ts`) and Layer 2 MicroBoard puzzles
 * (`tests/engine/ai/puzzles/*.test.ts`), falling back explicitly to the full `ai-fast`
 * suite whenever a shared helper, config/setup file, broad core module, deleted/renamed
 * file, dynamic import, or ambiguous dependency changes.
 *
 * Never returns an empty passing set and never reuses a prior passing result as proof.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const INVARIANTS_DIR = 'tests/engine/ai/invariants';
export const PUZZLES_DIR = 'tests/engine/ai/puzzles';

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*(?!['"])|\brequire\s*\(/;

const CONFIG_OR_SETUP_PATHS = new Set([
  'vite.config.ts',
  'tsconfig.json',
  'package.json',
  'yarn.lock',
  'scripts/run-ai-fast-probes.sh',
  'scripts/ai-fast-probe-selector.mjs',
  'scripts/ai-fast-warm-runner.mjs',
  'scripts/run-ai-playability-regressions.sh',
]);

const SHARED_HELPER_PREFIXES = [
  'tests/setup/',
  'tests/helpers/',
  'tests/engine/ai/puzzles/puzzle-harness.ts',
  'tests/engine/ai/puzzles/strategy-boards.ts',
  'tests/simulation/ai-playability-fixture.ts',
];

const BROAD_SRC_PREFIXES = [
  'src/core/',
  'src/kernel/',
  'src/engine/setup/',
  'src/engine/turn/',
  'src/engine/persistence/',
];

const IGNORED_NON_CODE_PREFIXES = [
  'docs/',
  '.claude/rules/',
  '.agents/',
];

const MAX_SELECTIVE_PROBES = 4;

const isTs = (file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts');
const isTestFile = (file) => /\.test\.tsx?$/.test(file);

function normalizeRel(file) {
  return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

function walkTs(root, dir) {
  const absDir = join(root, dir);
  if (!existsSync(absDir)) return [];
  const out = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkTs(root, rel));
    else if (isTs(rel)) out.push(rel);
  }
  return out.sort();
}

export function discoverAIFastProbes(root = DEFAULT_ROOT) {
  const invariants = walkTs(root, INVARIANTS_DIR).filter(isTestFile);
  const puzzles = walkTs(root, PUZZLES_DIR).filter(isTestFile);
  return {
    invariants,
    puzzles,
    all: [...invariants, ...puzzles],
  };
}

function resolveImport(root, fromFile, specifier) {
  let base;
  if (specifier.startsWith('@/')) {
    base = `src/${specifier.slice(2)}`;
  } else if (specifier.startsWith('.')) {
    base = normalizeRel(relative(root, normalize(join(root, dirname(fromFile), specifier))));
  } else {
    return null;
  }
  base = base.replace(/\.(js|ts|tsx)$/, '');
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    const full = join(root, candidate);
    if (existsSync(full) && statSync(full).isFile()) return candidate;
  }
  return null;
}

function isIgnoredNonCode(file) {
  if (/^[^/]+\.md$/.test(file)) return true;
  return IGNORED_NON_CODE_PREFIXES.some(prefix => file.startsWith(prefix));
}

function isConfigOrSetup(file) {
  if (CONFIG_OR_SETUP_PATHS.has(file)) return true;
  if (/^tsconfig.*\.json$/.test(file)) return true;
  if (file.startsWith('tests/setup/')) return true;
  return false;
}

function isSharedHelper(file) {
  return SHARED_HELPER_PREFIXES.some(prefix => file === prefix || file.startsWith(prefix));
}

function isBroadSrc(file) {
  return BROAD_SRC_PREFIXES.some(prefix => file.startsWith(prefix));
}

function buildReverseImportGraph(root, probeFiles) {
  const scanned = [
    ...walkTs(root, 'src'),
    ...walkTs(root, INVARIANTS_DIR),
    ...walkTs(root, PUZZLES_DIR),
  ];
  const uniqueFiles = [...new Set([...scanned, ...probeFiles])].sort();
  const reverseMap = new Map();
  const dynamicImportFiles = new Set();

  for (const file of uniqueFiles) {
    const full = join(root, file);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, 'utf8');
    if (DYNAMIC_IMPORT_RE.test(text)) dynamicImportFiles.add(file);
    for (const match of text.matchAll(IMPORT_RE)) {
      const target = resolveImport(root, file, match[1]);
      if (!target) continue;
      if (!reverseMap.has(target)) reverseMap.set(target, new Set());
      reverseMap.get(target).add(file);
    }
  }
  return { reverseMap, dynamicImportFiles };
}

function reachableProbes(startFile, reverseMap, probeSet) {
  const found = new Set();
  const visited = new Set([startFile]);
  const queue = [startFile];
  while (queue.length > 0) {
    const current = queue.shift();
    if (probeSet.has(current)) found.add(current);
    const importers = reverseMap.get(current);
    if (!importers) continue;
    for (const next of importers) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return found;
}

export function getChangedPathsFromGit(root = DEFAULT_ROOT) {
  const runGit = (...gitArgs) => {
    const res = spawnSync('git', gitArgs, { cwd: root, encoding: 'utf8' });
    return res.status === 0 ? res.stdout : '';
  };
  const lines = (text) => text.split('\n').map(l => l.trim()).filter(Boolean);
  const base = runGit('merge-base', 'HEAD', 'origin/main').trim();
  const changed = new Set([
    ...(base ? lines(runGit('diff', '--name-only', base, 'HEAD')) : []),
    ...lines(runGit('diff', '--name-only', 'HEAD')),
    ...lines(runGit('ls-files', '--others', '--exclude-standard')),
  ]);
  return [...changed].map(normalizeRel).sort();
}

export function computeWatchEnvironmentFingerprint(root = DEFAULT_ROOT) {
  const probes = discoverAIFastProbes(root);
  const files = [
    ...CONFIG_OR_SETUP_PATHS,
    ...walkTs(root, 'tests/setup'),
    ...walkTs(root, 'tests/helpers'),
    'tests/engine/ai/puzzles/puzzle-harness.ts',
    'tests/engine/ai/puzzles/strategy-boards.ts',
    ...probes.all,
  ];
  const unique = [...new Set(files)].filter(f => existsSync(join(root, f))).sort();
  const hash = createHash('sha256').update(`v8=${process.versions.v8}\nroot=${resolve(root)}\n`);
  for (const file of unique) {
    if (probes.all.includes(file)) {
      // Probe test filenames are part of the structural inventory; edits to a single probe file
      // are invalidated per-file in the warm worker rather than triggering a full config restart.
      hash.update(`probe-entry:${file}\n`);
    } else {
      hash.update(`env-file:${file}\n`).update(readFileSync(join(root, file)));
    }
  }
  return hash.digest('hex');
}

export function selectAffectedAIProbes(options = {}) {
  const root = resolve(options.root ?? DEFAULT_ROOT);
  const probes = discoverAIFastProbes(root);
  const probeSet = new Set(probes.all);
  const invariantSet = new Set(probes.invariants);
  const puzzleSet = new Set(probes.puzzles);

  const rawChanged = options.changedFiles ?? getChangedPathsFromGit(root);
  const changedFiles = [...new Set(rawChanged.map(normalizeRel).filter(Boolean))].sort();

  const fullResult = (fallbackReason, extra = {}) => ({
    mode: 'full',
    fallbackReason,
    satisfiesFullAiFastGate: true,
    partialSelection: false,
    changedFiles,
    invariants: [...probes.invariants],
    puzzles: [...probes.puzzles],
    selectedFiles: [...probes.all],
    ...extra,
  });

  if (options.forceFull) return fullResult('forced-full');
  if (changedFiles.length === 0) return fullResult('no-changes-full-fallback');

  const codeChanges = [];
  for (const file of changedFiles) {
    if (isConfigOrSetup(file)) return fullResult(`config-or-setup-changed:${file}`);
    if (isSharedHelper(file)) return fullResult(`shared-helper-changed:${file}`);
    if (isIgnoredNonCode(file)) continue;
    if (!existsSync(join(root, file))) return fullResult(`deleted-or-missing-file:${file}`);
    if (isBroadSrc(file)) return fullResult(`broad-src-module-changed:${file}`);
    if (!isTs(file)) return fullResult(`ambiguous-non-ts-file:${file}`);
    codeChanges.push(file);
  }

  if (codeChanges.length === 0) return fullResult('non-code-changes-full-fallback');

  const { reverseMap, dynamicImportFiles } = buildReverseImportGraph(root, probes.all);
  const selected = new Set();

  for (const file of codeChanges) {
    if (dynamicImportFiles.has(file)) {
      return fullResult(`ambiguous-dynamic-import:${file}`);
    }
    if (probeSet.has(file)) {
      selected.add(file);
      continue;
    }
    const reached = reachableProbes(file, reverseMap, probeSet);
    if (file.startsWith('tests/') && !isTestFile(file)) {
      // A non-test helper under tests/ imported by >=2 probes is a shared helper -> full fallback.
      if (reached.size >= 2) return fullResult(`shared-helper-changed:${file}`);
      if (reached.size === 0) return fullResult(`ambiguous-test-helper:${file}`);
    } else if (file.startsWith('src/')) {
      if (reached.size === 0) {
        return fullResult(`ambiguous-src-dependency:${file}`);
      }
      if (reached.size > MAX_SELECTIVE_PROBES) {
        return fullResult(`shared-src-module-changed:${file}(${reached.size}-probes)`);
      }
    } else if (isTestFile(file)) {
      // Unrelated non-AI test file: if no AI probe was selected yet, fall back cleanly rather than returning 0 tests.
      continue;
    } else {
      return fullResult(`ambiguous-dependency:${file}`);
    }
    for (const probe of reached) selected.add(probe);
  }

  if (selected.size === 0) return fullResult('no-directly-mapped-probes-full-fallback');
  if (selected.size >= probes.all.length) return fullResult('all-probes-affected');

  const order = options.order === 'reverse' ? 'reverse' : 'normal';
  const ordered = (list) => (order === 'reverse' ? [...list].reverse() : list);
  const invariants = ordered([...selected].filter(f => invariantSet.has(f)).sort());
  const puzzles = ordered([...selected].filter(f => puzzleSet.has(f)).sort());
  const selectedFiles = order === 'reverse'
    ? [...puzzles, ...invariants]
    : [...invariants, ...puzzles];

  return {
    mode: 'affected',
    fallbackReason: null,
    satisfiesFullAiFastGate: false,
    partialSelection: true,
    changedFiles,
    invariants,
    puzzles,
    selectedFiles,
  };
}

function runCli() {
  const args = process.argv.slice(2);
  let forceFull = false;
  let order = 'normal';
  let format = 'json';
  let changedFiles;
  let printFingerprint = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--full') {
      forceFull = true;
    } else if (arg === '--fingerprint') {
      printFingerprint = true;
    } else if (arg === '--order') {
      order = args[i + 1] ?? 'normal';
      i += 1;
    } else if (arg === '--format') {
      format = args[i + 1] ?? 'json';
      i += 1;
    } else if (arg === '--changed') {
      changedFiles = [];
      while (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        changedFiles.push(args[i + 1]);
        i += 1;
      }
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/ai-fast-probe-selector.mjs [--full] [--order normal|reverse] [--format json|lines] [--changed <paths...>] [--fingerprint]');
      process.exit(0);
    } else {
      console.error(`ai-fast-probe-selector: unknown argument "${arg}"`);
      process.exit(2);
    }
  }

  if (printFingerprint) {
    console.log(computeWatchEnvironmentFingerprint(DEFAULT_ROOT));
    return;
  }

  const selection = selectAffectedAIProbes({ root: DEFAULT_ROOT, changedFiles, forceFull, order });
  if (format === 'lines') {
    console.log(`MODE\t${selection.mode}`);
    console.log(`FALLBACK\t${selection.fallbackReason ?? ''}`);
    console.log(`PARTIAL\t${selection.partialSelection ? 'true' : 'false'}`);
    for (const file of selection.invariants) console.log(`INVARIANT\t${file}`);
    for (const file of selection.puzzles) console.log(`PUZZLE\t${file}`);
    return;
  }
  console.log(JSON.stringify(selection, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
