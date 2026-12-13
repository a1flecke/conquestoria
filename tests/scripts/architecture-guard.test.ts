import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  commitProblems,
  GUARD_PATHS_FILE,
  matchesPath,
  parseGuardPaths,
  runGuard,
  SIGNERS_PATH,
  symlinkProblems,
  violationSetProblems,
} from '../../scripts/architecture/guard.mjs';

const GUARD_TEXT = [
  'data src/',
  'baseline architecture/known.json violation-set',
  'signed architecture/',
  'signed tsconfig.json',
].join('\n');

const entry = (from: string) => ({ rule: { name: 'layer', severity: 'error' }, from, to: 'src/ui/x.ts' });

describe('#2056 G0: the architecture guard', () => {
  describe('guard paths', () => {
    it('parses data, baseline and signed entries and rejects anything else', () => {
      expect(parseGuardPaths(GUARD_TEXT)).toEqual({
        data: ['src/'],
        signed: ['architecture/', 'tsconfig.json'],
        baseline: [{ path: 'architecture/known.json', format: 'violation-set' }],
      });
      expect(() => parseGuardPaths('trusted src/')).toThrow(/unknown entry/);
      expect(() => parseGuardPaths('baseline a.json grows')).toThrow(/unknown baseline format/);
    });

    it('matches a trailing-slash entry as a folder and any other entry as one exact file', () => {
      expect(matchesPath('architecture/', 'architecture/layers.mjs')).toBe(true);
      expect(matchesPath('tsconfig.json', 'tsconfig.json')).toBe(true);
      expect(matchesPath('tsconfig.json', 'tests/tsconfig.json')).toBe(false);
    });
  });

  describe('commit checks', () => {
    const guard = parseGuardPaths(GUARD_TEXT);
    const commit = (files: string[], signature = 'N', parents = 1) => ({ sha: 'abc', parents, files, signature });

    it('refuses an unsigned change to a signed path and accepts a signed one', () => {
      expect(commitProblems([commit(['architecture/layers.mjs'])], guard)).toEqual([
        expect.stringMatching(/^abc: changes guard paths \(architecture\/layers\.mjs\) without a signature/),
      ]);
      expect(commitProblems([commit(['architecture/layers.mjs'], 'G')], guard)).toEqual([]);
    });

    it('accepts an unsigned change to data and to a baseline, and refuses a merge commit', () => {
      expect(commitProblems([commit(['src/a.ts', 'architecture/known.json'])], guard)).toEqual([]);
      expect(commitProblems([commit(['src/a.ts'], 'G', 2)], guard)).toEqual([expect.stringMatching(/merge commits/)]);
    });

    it('treats a bad or unknown-key signature like no signature', () => {
      for (const signature of ['B', 'U', 'X', 'Y', 'R', 'E', 'N']) {
        expect(commitProblems([commit(['tsconfig.json'], signature)], guard)).toHaveLength(1);
      }
    });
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
      const key = join(root, 'signing-key');
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'guard', '-f', key]);
      const signers = `guard@example.test ${readFileSync(`${key}.pub`, 'utf8').trim()}\n`;
      mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      write(repo, GUARD_PATHS_FILE, GUARD_TEXT);
      write(repo, 'architecture/known.json', JSON.stringify([entry('src/a.ts'), entry('src/b.ts')]));
      write(repo, SIGNERS_PATH, signers);
      write(repo, 'src/a.ts', 'export const a = 1;\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'base');
      const baseSha = git(repo, 'rev-parse', 'HEAD');
      const base = join(root, 'base');
      git(repo, 'worktree', 'add', '-q', '--detach', base, baseSha);
      return { repo, base, baseSha, key };
    }

    function mergeInto(repo: string, baseSha: string) {
      const headSha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', '--detach', baseSha);
      git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', headSha);
      return headSha;
    }

    it('imports src and a shrunk baseline from an unsigned PR into the base tree', () => {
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

    it('refuses an unsigned guard edit and a grown baseline, and leaves the base tree untouched', () => {
      const { repo, base, baseSha } = setUp();
      git(repo, 'checkout', '-q', '-b', 'feature');
      write(repo, GUARD_PATHS_FILE, 'data src/\n');
      write(repo, 'architecture/known.json', JSON.stringify([entry('src/a.ts'), entry('src/b.ts'), entry('src/c.ts')]));
      write(repo, 'src/a.ts', 'export const a = 3;\n');
      git(repo, 'commit', '-q', '-am', 'weaken');
      const headSha = mergeInto(repo, baseSha);
      const problems = runGuard({ baseDir: base, prDir: repo, baseSha, headSha });
      expect(problems).toEqual([
        expect.stringMatching(/changes guard paths \(architecture\/guard-paths\.txt\) without a signature/),
        expect.stringMatching(/^architecture\/known\.json: adds layer \| src\/c\.ts/),
      ]);
      expect(readFileSync(join(base, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    });

    it('accepts a guard edit signed by a key in the base allowed_signers file', () => {
      const { repo, base, baseSha, key } = setUp();
      git(repo, 'checkout', '-q', '-b', 'feature');
      write(repo, 'tsconfig.json', '{}\n');
      git(repo, 'add', '-A');
      git(repo, '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`, 'commit', '-q', '-S', '-m', 'signed guard change');
      const headSha = mergeInto(repo, baseSha);
      expect(runGuard({ baseDir: base, prDir: repo, baseSha, headSha })).toEqual([]);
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
