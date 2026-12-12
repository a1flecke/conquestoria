import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve(process.cwd(), 'scripts/check-src-rule-violations.sh');
const worktrees: string[] = [];

function run(...args: string[]) {
  const worktree = mkdtempSync(join(tmpdir(), 'check-src-rule-violations-'));
  worktrees.push(worktree);
  const scripts = join(worktree, 'scripts');
  mkdirSync(scripts);
  const entry = join(scripts, 'check-src-rule-violations.sh');
  writeFileSync(entry, readFileSync(script, 'utf8'));
  writeFileSync(join(scripts, 'run-with-mise.sh'), [
    '#!/bin/sh',
    'printf "%s\\n" "$@"',
    'if [ "${3:-}" = src/violation.ts ]; then',
    '  printf "src/violation.ts:1:1 conquestoria/source-ownership Use a canonical owner.\\n" >&2',
    '  exit 1',
    'fi',
  ].join('\n'), { mode: 0o755 });
  return spawnSync('bash', [entry, ...args], { cwd: worktree, encoding: 'utf8' });
}

afterEach(() => {
  for (const worktree of worktrees.splice(0)) rmSync(worktree, { recursive: true, force: true });
});

describe('check-src-rule-violations.sh', () => {
  it('passes named TS and TSX paths through to the shared worktree linter', () => {
    const result = run('src/main.ts', 'src/file with spaces.tsx');
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['yarn', 'lint:src', 'src/main.ts', 'src/file with spaces.tsx']);
  });

  it('requests a full source sweep with --all', () => {
    const result = run('--all');
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['yarn', 'lint:src']);
  });

  it('passes through lint diagnostics and retains the exit-2 contract', () => {
    const result = run('src/violation.ts');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('src/violation.ts:1:1 conquestoria/source-ownership');
  });

  it('reports usage for missing arguments or --all with explicit paths', () => {
    for (const result of [run(), run('--all', 'src/main.ts')]) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Usage:');
    }
  });
});
