import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * #2005 — the agent rule context budget.
 *
 * Claude Code loads `CLAUDE.md` and every `.claude/rules/*.md` file WITHOUT `paths:` frontmatter into every
 * session, before the agent reads any code. A rule WITH `paths:` loads only when the agent reads or edits a
 * matching file. Every always-loaded byte is paid on every turn, and a rule buried in a large always-loaded
 * file is as easy to miss as an absent one, so:
 *
 * 1. the always-loaded set stays under a fixed budget;
 * 2. every rule file stays under a per-file budget (the files already over it when it was added may only shrink);
 * 3. every `paths:` glob matches at least one file, so a typo or a rename cannot silently stop a rule loading.
 *
 * When you scope a rule, its globs must cover every file the rule governs: the files it names and the files whose
 * comments cite it as the reason for their behaviour. A rule that never loads where it applies is worse than a
 * large one.
 */

const ROOT = resolve(__dirname, '../..');
const RULES_DIR = join(ROOT, '.claude/rules');

/** Bytes of CLAUDE.md plus every unscoped rule. Raise it only with a reason in the PR. */
const ALWAYS_LOADED_BUDGET_BYTES = 40_000;

/**
 * A rule file is imperative bullets plus links (≤ ~8 KB); rationale and history live in `docs/rules-rationale/`.
 * New rule files stay under this size.
 */
const RULE_FILE_BUDGET_BYTES = 8_192;

/**
 * Rules that were already over `RULE_FILE_BUDGET_BYTES` when the per-file budget was added (#2005), each capped at
 * its size then plus at least 512 bytes of headroom, rounded up to the next KB. These caps only go down: when you shrink one of these files, lower its
 * cap, and delete the entry once the file fits the budget. Raise a cap only with a reason in the PR.
 */
const OVERSIZED_RULE_CAPS_BYTES: Record<string, number> = {
  'ai-simulation': 27_648,
  'balance-city-state-graduation': 12_288,
  'balance-logistics': 9_216,
  'balance-minor-civ-economy': 23_552,
  'balance-unrest-and-governance': 13_312,
  'caller-discipline': 21_504,
  'end-to-end-wiring': 11_264,
  'game-systems': 12_288,
  'great-general-content': 17_408,
  'hooks-and-tooling': 13_312,
  invariants: 19_456,
  'movement-actions': 20_480,
  'performance-budgets': 16_384,
  sprites: 25_600,
  'start-placement': 15_360,
  'ui-panels': 17_408,
  'verification-scheduler': 14_336,
  'wonder-content': 13_312,
};

const SKIPPED_DIRS = new Set([
  'node_modules', '.git', '.yarn', '.vite', '.verification', 'dist', 'test-results', 'playwright-report',
]);
const SKIPPED_PATHS = new Set(['.claude/worktrees', 'src-tauri/target', 'src-tauri/gen']);

function listRepoFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      const path = relative(ROOT, absolute);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || SKIPPED_PATHS.has(path)) continue;
        walk(absolute);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  walk(ROOT);
  return files;
}

/** Glob semantics used by rule `paths:`: `**` spans directories (including none), `*` and `?` stay within one. */
export function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

interface RuleFile {
  name: string;
  file: string;
  bytes: number;
  /** null when the file has no `paths:` frontmatter (always loaded). */
  paths: string[] | null;
}

function parsePaths(text: string): string[] | null {
  if (!text.startsWith('---\n')) return null;
  const end = text.indexOf('\n---', 4);
  if (end < 0) return null;
  const lines = text.slice(4, end).split('\n');
  const start = lines.findIndex(line => /^paths:\s*$/.test(line));
  if (start < 0) return null;
  const globs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s+-\s+["']?([^"']+?)["']?\s*$/.exec(line);
    if (!match) break;
    globs.push(match[1]);
  }
  return globs;
}

function readRules(): RuleFile[] {
  return readdirSync(RULES_DIR)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(fileName => {
      const file = join(RULES_DIR, fileName);
      const text = readFileSync(file, 'utf8');
      return { name: fileName.replace(/\.md$/, ''), file: `.claude/rules/${fileName}`, bytes: statSync(file).size, paths: parsePaths(text) };
    });
}

const rules = readRules();
const repoFiles = listRepoFiles();

describe('#2005 — agent rule context budget', () => {
  it('keeps CLAUDE.md plus every rule without paths: frontmatter under the always-loaded budget', () => {
    const alwaysLoaded = [
      { file: 'CLAUDE.md', bytes: statSync(join(ROOT, 'CLAUDE.md')).size },
      ...rules.filter(rule => rule.paths === null).map(({ file, bytes }) => ({ file, bytes })),
    ];
    const total = alwaysLoaded.reduce((sum, entry) => sum + entry.bytes, 0);
    const listing = alwaysLoaded.map(entry => `${entry.file} (${entry.bytes} bytes)`).join(', ');
    expect(
      total,
      `Always-loaded agent context is ${total} bytes (${listing}). Give the rule paths: frontmatter matching the ` +
        `files it governs, or move rationale and history to docs/.`,
    ).toBeLessThanOrEqual(ALWAYS_LOADED_BUDGET_BYTES);
  });

  it('keeps every rule file under the per-file budget, and the pre-existing oversized rules under their caps', () => {
    const over: string[] = [];
    for (const rule of rules) {
      const cap = OVERSIZED_RULE_CAPS_BYTES[rule.name] ?? RULE_FILE_BUDGET_BYTES;
      if (rule.bytes > cap) over.push(`${rule.file}: ${rule.bytes} bytes > ${cap}`);
    }
    expect(
      over,
      'Keep a rule to imperative bullets that name their enforcer; move rationale and history to ' +
        'docs/rules-rationale/, and split a file that covers several topics into narrow rules with paths: frontmatter.',
    ).toEqual([]);
  });

  it('lists only oversized caps that are still needed and still name a rule', () => {
    const stale: string[] = [];
    for (const [name, cap] of Object.entries(OVERSIZED_RULE_CAPS_BYTES)) {
      const rule = rules.find(candidate => candidate.name === name);
      if (!rule) stale.push(`${name}: no such rule`);
      else if (rule.bytes <= RULE_FILE_BUDGET_BYTES) stale.push(`${name}: fits the budget now; delete its cap`);
      else if (cap <= RULE_FILE_BUDGET_BYTES) stale.push(`${name}: cap ${cap} is not above the budget`);
    }
    expect(stale).toEqual([]);
  });

  it('gives every rule with frontmatter at least one path glob', () => {
    const empty = rules.filter(rule => rule.paths !== null && rule.paths.length === 0).map(rule => rule.file);
    expect(empty).toEqual([]);
  });

  it('matches at least one file with every paths: glob', () => {
    const dead: string[] = [];
    for (const rule of rules) {
      for (const glob of rule.paths ?? []) {
        const pattern = globToRegExp(glob);
        if (!repoFiles.some(path => pattern.test(path))) dead.push(`${rule.file}: ${glob}`);
      }
    }
    expect(dead, 'A glob that matches nothing never loads its rule; fix or remove it').toEqual([]);
  });

  it('matches globs the way rule loading does', () => {
    expect(globToRegExp('src/**').test('src/systems/a.ts')).toBe(true);
    expect(globToRegExp('tests/**/*general*').test('tests/general.test.ts')).toBe(true);
    expect(globToRegExp('tests/**/*general*').test('tests/ui/general-portrait.test.ts')).toBe(true);
    expect(globToRegExp('src/systems/*wonder*').test('src/systems/wonder-codex/sources.ts')).toBe(false);
    expect(globToRegExp('scripts/*sfx*').test('scripts/generate-unit-sfx.sh')).toBe(true);
  });
});
