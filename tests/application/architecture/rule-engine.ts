import { inScope, type EdgeScope, type ImportGraph } from './import-graph';

export type ModuleMatcher = string | readonly string[];

export interface ImportSeamRule {
  readonly id: string;
  readonly why: string;
  readonly kind: 'import-seam';
  readonly from: ModuleMatcher;
  readonly to: string;
  readonly names: readonly string[];
  readonly edges: EdgeScope;
}

export type ArchitectureRule = ImportSeamRule;

export interface RuleViolation {
  readonly ruleId: string;
  readonly why: string;
  readonly message: string;
}

export const formatViolation = (violation: RuleViolation): string =>
  `[${violation.ruleId}] ${violation.message}\n    why: ${violation.why}`;

const escapeRegExp = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const patternCache = new Map<string, RegExp>();

export function matchesModule(pattern: string, id: string): boolean {
  let regex = patternCache.get(pattern);
  if (!regex) {
    regex = new RegExp(`^${pattern.split('**').map(part => part.split('*').map(escapeRegExp).join('[^/]*')).join('.*')}$`);
    patternCache.set(pattern, regex);
  }
  return regex.test(id);
}

const patternsOf = (matcher: ModuleMatcher): readonly string[] => (typeof matcher === 'string' ? [matcher] : matcher);

export function evaluateRules(graph: ImportGraph, rules: readonly ArchitectureRule[]): RuleViolation[] {
  const violations: RuleViolation[] = [];
  const seenIds = new Set<string>();

  for (const rule of rules) {
    const report = (message: string) => violations.push({ ruleId: rule.id, why: rule.why, message });
    if (seenIds.has(rule.id)) report('duplicate rule id');
    seenIds.add(rule.id);
    if (rule.why.trim().length < 20) report('`why` must state the design reason (at least 20 characters)');

    const select = (matcher: ModuleMatcher, role: string): Set<string> => {
      const selected = new Set<string>();
      for (const pattern of patternsOf(matcher)) {
        const matched = graph.modules.filter(id => matchesModule(pattern, id));
        if (matched.length === 0) report(`${role} pattern "${pattern}" matches no module (renamed or deleted? update or remove the rule)`);
        for (const id of matched) selected.add(id);
      }
      return selected;
    };

    const from = select(rule.from, 'from');
    const to = select(rule.to, 'to');
    const expected = [...new Set(rule.names)].sort();
    for (const source of [...from].sort()) {
      for (const target of [...to].sort()) {
        const taken = new Set<string>();
        for (const edge of graph.edgesFrom(source)) {
          if (edge.to === target && inScope(edge, rule.edges)) for (const name of edge.names) taken.add(name);
        }
        const actual = [...taken].sort();
        if (actual.length === 0) report(`${source} no longer imports ${target}; the seam is gone — update or remove the rule`);
        else if (actual.join(',') !== expected.join(',')) {
          report(`${source} takes {${actual.join(', ')}} from ${target}; the only allowed seam is {${expected.join(', ')}}`);
        }
      }
    }
  }
  return violations;
}
