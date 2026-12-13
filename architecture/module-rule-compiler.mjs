export const MODULE_RULE_KINDS = ['forbidden-import', 'acyclic-group', 'only-imported-by', 'allowed-imports'];

const RULE_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MIN_WHY_LENGTH = 20;

const escapeRegExp = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

export const patternsOf = (matcher) => (typeof matcher === 'string' ? [matcher] : [...matcher]);

export const globToPath = (glob) =>
  `^${glob
    .split('**')
    .map((part) => part.split('*').map(escapeRegExp).join('[^/]*'))
    .join('.*')}\\.tsx?$`;

const paths = (matcher) => patternsOf(matcher).map(globToPath);

export const matchesGlob = (glob, file) => new RegExp(globToPath(glob)).test(file);

export const matchesAny = (matcher, file) => patternsOf(matcher).some((glob) => matchesGlob(glob, file));

const compileSelectors = {
  'forbidden-import': (rule) => ({ from: { path: paths(rule.from) }, to: { path: paths(rule.to) } }),
  'acyclic-group': (rule) => ({
    from: { path: paths(rule.members) },
    to: { path: paths(rule.members), circular: true, viaOnly: { path: paths(rule.members) } },
  }),
  'only-imported-by': (rule) => ({
    from: { path: '^src/', pathNot: [...paths(rule.importers), ...paths(rule.target)] },
    to: { path: paths(rule.target) },
  }),
  'allowed-imports': (rule) => ({
    from: { path: paths(rule.from) },
    to: { pathNot: [...paths(rule.allowed), ...paths(rule.from)] },
  }),
};

export const compileModuleRule = (rule) => ({
  name: rule.id,
  comment: rule.why,
  severity: 'error',
  ...compileSelectors[rule.kind](rule),
});

export function moduleRuleShapeProblems(rules, reservedNames = []) {
  const seen = new Set(reservedNames);
  return rules.flatMap((rule) => {
    const problems = [];
    if (seen.has(rule.id)) problems.push(`${rule.id}: duplicate rule name`);
    seen.add(rule.id);
    if (!RULE_ID_PATTERN.test(rule.id)) problems.push(`${rule.id}: the id must be kebab-case`);
    if (!MODULE_RULE_KINDS.includes(rule.kind)) problems.push(`${rule.id}: unknown kind ${rule.kind}`);
    if (typeof rule.why !== 'string' || rule.why.trim().length < MIN_WHY_LENGTH) {
      problems.push(`${rule.id}: why must state the design reason (at least ${MIN_WHY_LENGTH} characters)`);
    }
    return problems;
  });
}

const ROLES = {
  'forbidden-import': ['from', 'to'],
  'acyclic-group': ['members'],
  'only-imported-by': ['target', 'importers'],
  'allowed-imports': ['from', 'allowed'],
};

const edgeExists = (edges, fromMatcher, toMatcher) =>
  edges.some((edge) => matchesAny(fromMatcher, edge.from) && matchesAny(toMatcher, edge.to));

export function moduleRuleRotProblems(rules, files, edges) {
  return rules.flatMap((rule) => {
    const problems = (ROLES[rule.kind] ?? []).flatMap((role) =>
      patternsOf(rule[role])
        .filter((glob) => !files.some((file) => matchesGlob(glob, file)))
        .map((glob) => `${rule.id}: ${role} pattern "${glob}" matches no source file; update or remove the rule`),
    );
    if (rule.kind === 'only-imported-by') {
      for (const importer of rule.importers) {
        if (!edgeExists(edges, importer, rule.target)) {
          problems.push(`${rule.id}: allowed importer "${importer}" imports none of its targets; delete it`);
        }
      }
    }
    if (rule.kind === 'allowed-imports') {
      for (const allowance of rule.allowed) {
        if (!edgeExists(edges, rule.from, allowance)) {
          problems.push(`${rule.id}: allowance "${allowance}" is imported by none of its modules; delete it`);
        }
      }
    }
    return problems;
  });
}
