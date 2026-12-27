import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { layersOf } from '../../architecture/layers.mjs';
import { ROOT, cruiseSource, listSourceFiles, sourceEdges } from './dependency-check.mjs';

export const CONTEXT_MAP_PATH = resolve(ROOT, 'architecture/context-map.json');
export const CUTS = ['read-down', 'compose-up', 'port'];

export const readContextMap = () => JSON.parse(readFileSync(CONTEXT_MAP_PATH, 'utf8'));

const pairKey = (from, to) => `${from} -> ${to}`;
const importKey = ({ from, to }) => `${from} -> ${to}`;

const duplicates = (values) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

const assignmentsOf = (map) => [
  ...map.contexts.flatMap((context) => context.files.map((file) => ({ file, context: context.name }))),
  ...map.leaving.flatMap((group) => group.files.map((file) => ({ file, context: undefined }))),
];

export function contextMapShapeProblems(map) {
  const rank = new Map(map.contexts.map((context, index) => [context.name, index]));
  const known = (name, where) => (rank.has(name) ? [] : [`${where}: unknown context ${name}`]);
  return [
    ...duplicates(map.contexts.map((context) => context.name)).map((name) => `${name}: declared twice`),
    ...duplicates(assignmentsOf(map).map((entry) => entry.file)).map((file) => `${file}: assigned twice`),
    ...map.contexts.flatMap((context) => context.dependsOn.flatMap((name) => [
      ...known(name, context.name),
      ...(rank.get(name) >= rank.get(context.name) ? [`${context.name}: depends on ${name}, which is not below it`] : []),
    ])),
    ...duplicates(map.backlog.map((pair) => pairKey(pair.from, pair.to))).map((key) => `backlog ${key}: listed twice`),
    ...map.backlog.flatMap((pair) => [
      ...known(pair.from, 'backlog'),
      ...known(pair.to, 'backlog'),
      ...(rank.get(pair.to) <= rank.get(pair.from) ? [`backlog ${pairKey(pair.from, pair.to)}: points down, so it belongs in dependsOn`] : []),
      ...pair.imports.filter((entry) => !CUTS.includes(entry.cut)).map((entry) => `backlog ${importKey(entry)}: unknown cut ${entry.cut}`),
    ]),
  ];
}

export function collapseToContexts(map, edges) {
  const contextOf = new Map(assignmentsOf(map).map((entry) => [entry.file, entry.context]));
  const pairs = new Map();
  for (const edge of new Map(edges.map((entry) => [importKey(entry), entry])).values()) {
    const from = contextOf.get(edge.from);
    const to = contextOf.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = pairKey(from, to);
    if (!pairs.has(key)) pairs.set(key, { from, to, imports: [] });
    pairs.get(key).imports.push(edge);
  }
  return [...pairs.values()];
}

export function contextGraphReport(map, domainFiles, edges) {
  const rank = new Map(map.contexts.map((context, index) => [context.name, index]));
  const pairs = collapseToContexts(map, edges);
  const present = new Set(pairs.map((pair) => pairKey(pair.from, pair.to)));
  const upward = pairs.filter((pair) => rank.get(pair.to) > rank.get(pair.from));
  const downward = pairs.filter((pair) => rank.get(pair.to) < rank.get(pair.from));
  const declared = new Set(map.contexts.flatMap((context) => context.dependsOn.map((name) => pairKey(context.name, name))));
  const listed = new Set(map.backlog.flatMap((pair) => pair.imports.map(importKey)));
  const found = new Set(upward.flatMap((pair) => pair.imports.map(importKey)));
  const assigned = new Set(assignmentsOf(map).map((entry) => entry.file));
  return {
    imports: pairs.reduce((sum, pair) => sum + pair.imports.length, 0),
    pairs: pairs.length,
    twoWay: upward.filter((pair) => present.has(pairKey(pair.to, pair.from))),
    upward,
    contexts: map.contexts.map((context) => ({
      name: context.name,
      files: context.files.length,
      dependsOn: downward.filter((pair) => pair.from === context.name).length,
      usedBy: downward.filter((pair) => pair.to === context.name).length,
    })),
    drift: [
      ...domainFiles.filter((file) => !assigned.has(file)).map((file) => `${file}: in no context`),
      ...[...assigned].filter((file) => !domainFiles.includes(file)).map((file) => `${file}: listed but not a domain file`),
      ...downward.filter((pair) => !declared.has(pairKey(pair.from, pair.to))).map((pair) => `${pairKey(pair.from, pair.to)}: undeclared dependency`),
      ...[...declared].filter((key) => !present.has(key)).map((key) => `${key}: declared but unused`),
      ...[...found].filter((key) => !listed.has(key)).map((key) => `${key}: upward import missing from the backlog`),
      ...[...listed].filter((key) => !found.has(key)).map((key) => `${key}: backlog import no longer exists`),
    ],
  };
}

const isSharedState = (map, file) => file.startsWith(map.sharedState);

async function main() {
  const map = readContextMap();
  const domainFiles = listSourceFiles().filter((file) => layersOf(file)[0] === 'domain' && !isSharedState(map, file));
  const report = contextGraphReport(map, domainFiles, sourceEdges(await cruiseSource()));
  const upwardImports = report.upward.reduce((sum, pair) => sum + pair.imports.length, 0);
  const problems = [...contextMapShapeProblems(map), ...report.drift];
  const lines = [
    'context              files  depends on  used by',
    ...report.contexts.map((context) =>
      [context.name.padEnd(20), String(context.files).padStart(5), String(context.dependsOn).padStart(11), String(context.usedBy).padStart(8)].join(' '),
    ),
    `${report.imports} imports across ${report.pairs} directed context pairs; ${report.twoWay.length} two-way pairs`,
    `${upwardImports} imports in ${report.upward.length} pairs point up the map`,
    ...problems,
    problems.length === 0 ? 'context map: matches the source' : `context map: ${problems.length} differences from the source`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await main();
}
