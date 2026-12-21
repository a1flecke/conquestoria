import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { cruise } from 'dependency-cruiser';
import extractDepcruiseOptions from 'dependency-cruiser/config-utl/extract-depcruise-options';
import extractTSConfig from 'dependency-cruiser/config-utl/extract-ts-config';
import {
  ADAPTER_GROUPS,
  EXCLUDED_SOURCE_PATTERN,
  SOURCE_FILE_PATTERN,
  adapterGroupsOf,
  isInGroup,
  layersOf,
} from '../../architecture/layers.mjs';
import { moduleRuleRotProblems, moduleRuleShapeProblems } from '../../architecture/module-rule-compiler.mjs';
import { MODULE_RULES } from '../../architecture/module-rules.mjs';
import { violationKey } from './violation-key.mjs';

export const ROOT = resolve(import.meta.dirname, '../..');
export const CONFIG_PATH = resolve(ROOT, '.dependency-cruiser.mjs');
export const BASELINE_PATH = resolve(ROOT, 'architecture/dependency-known-violations.json');

const toPosix = (path) => path.split('\\').join('/');

export function listSourceFiles(directory = resolve(ROOT, 'src')) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) return listSourceFiles(absolute);
    const file = toPosix(relative(ROOT, absolute));
    return SOURCE_FILE_PATTERN.test(file) && !EXCLUDED_SOURCE_PATTERN.test(file) ? [file] : [];
  });
}

export function layerAssignmentProblems(files) {
  return files.flatMap((file) => {
    const layers = layersOf(file);
    if (layers.length !== 1) {
      return [`${file}: belongs to ${layers.length} layers (${layers.join(', ') || 'none'}); add it to exactly one in architecture/layers.mjs`];
    }
    const groups = adapterGroupsOf(file);
    if (layers[0] === 'adapters' && groups.length !== 1) {
      return [`${file}: belongs to ${groups.length} adapter groups (${groups.join(', ') || 'none'})`];
    }
    return [];
  });
}

export async function loadCruiseOptions() {
  const options = await extractDepcruiseOptions(CONFIG_PATH);
  return { ...options, baseDir: ROOT, tsConfig: { fileName: resolve(ROOT, 'tsconfig.json') } };
}

export async function cruiseSource(options) {
  const cruiseOptions = options ?? (await loadCruiseOptions());
  const tsConfig = extractTSConfig(cruiseOptions.tsConfig.fileName);
  const { output } = await cruise(['src'], cruiseOptions, {}, { tsConfig });
  return output;
}

export const sourceEdges = (result) =>
  result.modules.flatMap((module) =>
    module.dependencies
      .filter((dependency) => dependency.resolved.startsWith('src/') && dependency.resolved !== module.source)
      .map((dependency) => ({ from: module.source, to: dependency.resolved })),
  );

const explained = (rules, violation) => {
  const why = rules.find((rule) => rule.name === violation.rule.name)?.comment;
  return why === undefined ? '' : `\n    why: ${why}`;
};

export function newViolationProblems(violations, baseline, rules = []) {
  const known = new Set(baseline.map(violationKey));
  return violations
    .filter((violation) => !known.has(violationKey(violation)))
    .map((violation) => `new violation ${violationKey(violation)}${explained(rules, violation)}`);
}

export function staleBaselineProblems(violations, baseline) {
  const current = new Set(violations.map(violationKey));
  return baseline
    .filter((violation) => !current.has(violationKey(violation)))
    .map((violation) => `fixed but still in the baseline ${violationKey(violation)}; run ./scripts/dev.sh architecture-prune`);
}

export const baselineProblems = (violations, baseline, rules = []) => [
  ...newViolationProblems(violations, baseline, rules),
  ...staleBaselineProblems(violations, baseline),
];

const selectorMatchesAny = (selector, files) => files.some((file) => isInGroup({ path: [selector.path].flat(), pathNot: [selector.pathNot ?? []].flat() }, file));

export function unusedSelectorProblems(rules, files) {
  return rules.flatMap((rule) => {
    const problems = [];
    if (!selectorMatchesAny(rule.from, files)) problems.push(`${rule.name}: its from matches no source file`);
    if (rule.to.path !== undefined && !selectorMatchesAny(rule.to, files)) problems.push(`${rule.name}: its to matches no source file`);
    return problems;
  });
}

export const emptyAdapterGroups = (files) =>
  ADAPTER_GROUPS.filter((group) => !files.some((file) => isInGroup(group, file))).map((group) => group.name);

export const readBaseline = () => JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));

export function prunedBaseline(violations, baseline) {
  const current = new Set(violations.map(violationKey));
  return baseline.filter((violation) => current.has(violationKey(violation)));
}

/** Every problem, by kind. `shape`, `layers` and `newViolations` judge the imports; the rest is rule hygiene. */
export async function collectArchitectureProblems() {
  const files = listSourceFiles();
  const options = await loadCruiseOptions();
  const result = await cruiseSource(options);
  const forbidden = options.ruleSet.forbidden;
  const reserved = forbidden.slice(0, forbidden.length - MODULE_RULES.length).map((rule) => rule.name);
  const baseline = readBaseline();
  return {
    shape: moduleRuleShapeProblems(MODULE_RULES, reserved),
    layers: layerAssignmentProblems(files),
    newViolations: newViolationProblems(result.summary.violations, baseline, forbidden),
    rot: moduleRuleRotProblems(MODULE_RULES, files, sourceEdges(result)),
    emptyGroups: emptyAdapterGroups(files).map((name) => `adapter group ${name} matches no source file`),
    unusedSelectors: unusedSelectorProblems(forbidden, files),
    staleBaseline: staleBaselineProblems(result.summary.violations, baseline),
  };
}

/**
 * The guard (`--guard`) judges a PR's source with the base's rules, so it reports only what the imports do: rule
 * shape, layer assignment and new violations. Rule hygiene (an allowance nothing uses any more, a pattern or group
 * that matches no file, a fixed violation still listed) compares the rules with the source they were written for; the
 * PR's own CI checks it against the PR's rules. Judged against the base's rules it would fail a PR for removing an
 * import, and would leave no passing way to change an allowance.
 */
export const architectureProblems = (parts, { guard }) => [
  ...parts.shape,
  ...parts.layers,
  ...parts.newViolations,
  ...(guard ? [] : [...parts.rot, ...parts.emptyGroups, ...parts.unusedSelectors, ...parts.staleBaseline]),
];

export async function checkArchitecture({ guard = false } = {}) {
  return architectureProblems(await collectArchitectureProblems(), { guard });
}

async function main(mode) {
  if (mode === '--prune') {
    const result = await cruiseSource();
    const baseline = readBaseline();
    const pruned = prunedBaseline(result.summary.violations, baseline);
    writeFileSync(BASELINE_PATH, `${JSON.stringify(pruned, null, 2)}\n`);
    process.stdout.write(`architecture: removed ${baseline.length - pruned.length} fixed violations, ${pruned.length} remain\n`);
    return 0;
  }
  const guard = mode === '--guard';
  if (mode !== undefined && !guard) throw new Error(`architecture: unknown option ${mode}`);
  const problems = await checkArchitecture({ guard });
  const scope = guard ? ' (guard mode: rule hygiene is the PR\'s own CI)' : '';
  for (const problem of problems) process.stdout.write(`${problem}\n`);
  process.stdout.write(problems.length === 0 ? `architecture: no new dependency violations${scope}\n` : `architecture: ${problems.length} problems${scope}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await main(process.argv[2]);
}
