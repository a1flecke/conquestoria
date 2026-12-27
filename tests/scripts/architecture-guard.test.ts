import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  commitProblems,
  GUARD_PATHS_FILE,
  parseGuardPaths,
  runGuard,
  symlinkProblems,
  violationSetProblems,
} from '../../scripts/architecture/guard.mjs';

const GUARD_TEXT = ['data src/', 'baseline architecture/known.json violation-set'].join('\n');

const entry = (from: string) => ({ rule: { name: 'layer', severity: 'error' }, from, to: 'src/adapters/ui/x.ts' });

describe('#2056 G0: the architecture guard', () => {
  describe('guard paths', () => {
    it('parses data and baseline entries and rejects anything else, including the retired signed kind', () => {
      expect(parseGuardPaths(GUARD_TEXT)).toEqual({
        data: ['src/'],
        baseline: [{ path: 'architecture/known.json', format: 'violation-set' }],
      });
      expect(() => parseGuardPaths('trusted src/')).toThrow(/unknown entry/);
      expect(() => parseGuardPaths('signed architecture/')).toThrow(/unknown entry/);
      expect(() => parseGuardPaths('baseline a.json grows')).toThrow(/unknown baseline format/);
    });
  });

  it('the workflow judges the PR in guard mode: rule hygiene is the PR\'s own CI, not the guard\'s', () => {
    const workflow = readFileSync(join(__dirname, '../../.github/workflows/architecture-guard.yml'), 'utf8');
    expect(workflow).toContain('run: yarn architecture --guard');
  });

  it('refuses a merge commit and accepts a linear one', () => {
    expect(commitProblems([{ sha: 'abc', parents: 2 }])).toEqual([expect.stringMatching(/^abc: merge commits/)]);
    expect(commitProblems([{ sha: 'abc', parents: 1 }])).toEqual([]);
  });

  it('refuses a baseline entry the base does not have, and accepts a shrink', () => {
    expect(violationSetProblems('known.json', [entry('src/a.ts'), entry('src/b.ts')], [entry('src/a.ts')])).toEqual([
      expect.stringMatching(/^known\.json: adds layer \| src\/b\.ts/),
    ]);
    expect(violationSetProblems('known.json', [], [entry('src/a.ts')])).toEqual([]);
  });

  describe('against real git history', () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    const write = (root: string, file: string, text: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    };
    const git = (repo: string, ...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.test', ...args], {
        encoding: 'utf8',
      }).trim();

    function setUp() {
      const root = mkdtempSync(join(tmpdir(), 'architecture-guard-'));
      roots.push(root);
      const repo = join(root, 'pr');
      mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      write(repo, GUARD_PATHS_FILE, GUARD_TEXT);
      write(repo, 'architecture/known.json', JSON.stringify([entry('src/a.ts'), entry('src/b.ts')]));
      write(repo, 'architecture/layers.mjs', 'export const layers = \'base\';\n');
      write(repo, 'src/a.ts', 'export const a = 1;\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'base');
      const baseSha = git(repo, 'rev-parse', 'HEAD');
      const base = join(root, 'base');
      git(repo, 'worktree', 'add', '-q', '--detach', base, baseSha);
      return { repo, base, baseSha };
    }

    function mergeInto(repo: string, baseSha: string) {
      const headSha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', '--detach', baseSha);
      git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', headSha);
      return headSha;
    }

    it('imports src and a shrunk baseline from the PR into the base tree', () => {
      const { repo, base, baseSha } = setUp();
      git(repo, 'checkout', '-q', '-b', 'feature');
      write(repo, 'src/a.ts', 'export const a = 2;\n');
      write(repo, 'architecture/known.json', JSON.stringify([entry('src/a.ts')]));
      git(repo, 'commit', '-q', '-am', 'feature');
      const headSha = mergeInto(repo, baseSha);
      expect(runGuard({ baseDir: base, prDir: repo, baseSha, headSha })).toEqual([]);
      expect(readFileSync(join(base, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
      expect(JSON.parse(readFileSync(join(base, 'architecture/known.json'), 'utf8'))).toHaveLength(1);
    });

    it('judges a PR that edits the guard and the layer config by the base copies, refusing its grown baseline', () => {
      const { repo, base, baseSha } = setUp();
      git(repo, 'checkout', '-q', '-b', 'feature');
      write(repo, GUARD_PATHS_FILE, 'data src/\ndata architecture/\n');
      write(repo, 'architecture/layers.mjs', 'export const layers = \'weakened\';\n');
      write(repo, 'architecture/known.json', JSON.stringify([entry('src/a.ts'), entry('src/b.ts'), entry('src/c.ts')]));
      write(repo, 'src/a.ts', 'export const a = 3;\n');
      git(repo, 'commit', '-q', '-am', 'weaken');
      const headSha = mergeInto(repo, baseSha);
      expect(runGuard({ baseDir: base, prDir: repo, baseSha, headSha })).toEqual([
        expect.stringMatching(/^architecture\/known\.json: adds layer \| src\/c\.ts/),
      ]);
      expect(readFileSync(join(base, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
      expect(readFileSync(join(base, GUARD_PATHS_FILE), 'utf8')).toBe(GUARD_TEXT);
    });

    it('never imports the PR\'s guard or layer config, even when the rest of the PR is accepted', () => {
      const { repo, base, baseSha } = setUp();
      git(repo, 'checkout', '-q', '-b', 'feature');
      write(repo, GUARD_PATHS_FILE, 'data src/\ndata architecture/\n');
      write(repo, 'architecture/layers.mjs', 'export const layers = \'weakened\';\n');
      write(repo, 'src/a.ts', 'export const a = 4;\n');
      git(repo, 'commit', '-q', '-am', 'edit the config');
      const headSha = mergeInto(repo, baseSha);
      expect(runGuard({ baseDir: base, prDir: repo, baseSha, headSha })).toEqual([]);
      expect(readFileSync(join(base, 'src/a.ts'), 'utf8')).toBe('export const a = 4;\n');
      expect(readFileSync(join(base, 'architecture/layers.mjs'), 'utf8')).toBe('export const layers = \'base\';\n');
      expect(readFileSync(join(base, GUARD_PATHS_FILE), 'utf8')).toBe(GUARD_TEXT);
    });

    it('refuses a symbolic link in the imported data and a stale merge ref', () => {
      const { repo, base, baseSha } = setUp();
      git(repo, 'checkout', '-q', '-b', 'feature');
      symlinkSync('../architecture/guard-paths.txt', join(repo, 'src/link.ts'));
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'link');
      const headSha = mergeInto(repo, baseSha);
      expect(symlinkProblems(repo, 'src/')).toEqual([expect.stringMatching(/^src\/link\.ts: symbolic links/)]);
      expect(runGuard({ baseDir: base, prDir: repo, baseSha, headSha: baseSha })).toEqual(
        expect.arrayContaining([expect.stringMatching(/push again to refresh it/)]),
      );
      expect(runGuard({ baseDir: base, prDir: repo, baseSha, headSha })).toEqual([
        expect.stringMatching(/symbolic links/),
      ]);
    });
  });
});
