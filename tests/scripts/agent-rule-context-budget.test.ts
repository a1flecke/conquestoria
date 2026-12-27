import { fixtureValue } from '../helpers/fixture-value';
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
 * 2. every rule file stays under a per-file budget;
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
 * No exceptions: split a rule that outgrows it.
 */
const RULE_FILE_BUDGET_BYTES = 8_192;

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
      source += fixtureValue(char).replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

interface RuleFile {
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
    globs.push(fixtureValue(match[1]));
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
      return { file: `.claude/rules/${fileName}`, bytes: statSync(file).size, paths: parsePaths(text) };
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

  it('keeps every rule file under the per-file budget', () => {
    const over = rules
      .filter(rule => rule.bytes > RULE_FILE_BUDGET_BYTES)
      .map(rule => `${rule.file}: ${rule.bytes} bytes > ${RULE_FILE_BUDGET_BYTES}`);
    expect(
      over,
      'Keep a rule to imperative bullets that name their enforcer; move rationale and history to ' +
        'docs/rules-rationale/, and split a file that covers several topics into narrow rules with paths: frontmatter.',
    ).toEqual([]);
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
    expect(globToRegExp('tests/**/*general*').test('tests/adapters/ui/general-portrait.test.ts')).toBe(true);
    expect(globToRegExp('src/systems/*wonder*').test('src/systems/wonder-codex/sources.ts')).toBe(false);
    expect(globToRegExp('scripts/*sfx*').test('scripts/generate-unit-sfx.sh')).toBe(true);
  });
});
