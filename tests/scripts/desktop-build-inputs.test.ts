import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkMacosApp } from '../../scripts/macos-app-check.mjs';
import { simTimeout } from '../helpers/sim-timeout';

const REPO_ROOT = resolve(process.cwd());

describe('the macOS app is built only when a packaging input changed', () => {
  let dir: string;
  let root: string;
  let builds: number;
  let said: string[];
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'pipe' });
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  const packageJson = (extra: Record<string, string> = {}) =>
    JSON.stringify({ scripts: { 'tauri:build:mac-app': 'tauri build --bundles app', ...extra } });
  const lock = (tauri: string, react = '19.0.0') =>
    `"@tauri-apps/cli@npm:^2":\n  version: ${tauri}\n\n"react@npm:^19":\n  version: ${react}\n`;

  /** A build that leaves output behind, as cargo does. */
  const fakeBuild = (outcome: string | null) => async (_root: string, target: string) => {
    builds += 1;
    mkdirSync(join(target, 'release'), { recursive: true });
    writeFileSync(join(target, 'release/two-gigabytes'), 'x');
    return outcome;
  };
  const check = (options: Partial<Parameters<typeof checkMacosApp>[0]> = {}) =>
    checkMacosApp({ root, platform: 'darwin', build: fakeBuild(null), log: message => { said.push(message); }, ...options });
  const outputLeft = () => existsSync(join(root, '.verification/macos-app-target'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'macos-app-check-'));
    root = join(dir, 'repo');
    builds = 0;
    said = [];
    mkdirSync(join(root, 'src-tauri/src'), { recursive: true });
    write('src-tauri/tauri.conf.json', '{}');
    write('src-tauri/src/main.rs', 'fn main() {}');
    write('.gitignore', '/src-tauri/target/\n.verification/\n');
    write('package.json', packageJson());
    write('yarn.lock', lock('2.11.2'));
    write('mise.toml', 'node = "26"\nrust = "1.95.0"\n');
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'initial');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('builds once, then not again, in this worktree or another', async () => {
    expect(await check()).toBe(0);
    expect(await check()).toBe(0);
    const other = join(dir, 'other');
    git(root, 'worktree', 'add', '-q', other);
    expect(await check({ root: other })).toBe(0);

    expect(builds).toBe(1);
    expect(said.at(-1)).toContain('Not building');
  });

  it.each([
    ['an unrelated package script', () => write('package.json', packageJson({ lint: 'eslint .' }))],
    ['an unrelated dependency', () => write('yarn.lock', lock('2.11.2', '19.1.0'))],
    ['the Node version', () => write('mise.toml', 'node = "27"\nrust = "1.95.0"\n')],
    ['old build output', () => { mkdirSync(join(root, 'src-tauri/target')); write('src-tauri/target/junk', 'x'); }],
  ])('does not build again for %s', async (_name, change) => {
    await check();
    change();
    expect(await check()).toBe(0);
    expect(builds).toBe(1);
  });

  it.each([
    ['the Tauri config', () => write('src-tauri/tauri.conf.json', '{"version":"2"}')],
    ['a new, uncommitted native file', () => write('src-tauri/src/menu.rs', '// new')],
    ['a deleted native file', () => rmSync(join(root, 'src-tauri/src/main.rs'))],
    ['a Tauri package version', () => write('yarn.lock', lock('2.12.0'))],
    ['the Rust version', () => write('mise.toml', 'node = "26"\nrust = "1.96.0"\n')],
    ['the build command', () => write('package.json', packageJson({ 'tauri:build:mac-app': 'tauri build --debug' }))],
  ])('builds again for %s', async (_name, change) => {
    await check();
    change();
    expect(await check()).toBe(0);
    expect(builds).toBe(2);
  });

  it('deletes its output after a good build, a failed build and a crash, and records only the good one', async () => {
    expect(await check({ build: fakeBuild('the build') })).toBe(1);
    expect(outputLeft()).toBe(false);
    await expect(check({ build: async (...args) => { await fakeBuild(null)(...args); throw new Error('crashed'); } })).rejects.toThrow('crashed');
    expect(outputLeft()).toBe(false);
    expect(await check()).toBe(0);
    expect(outputLeft()).toBe(false);
    expect(builds, 'neither failure was remembered as a success').toBe(3);
  });

  it('does not trust a build whose inputs changed while it ran', async () => {
    const build = async (...args: [string, string]) => { write('src-tauri/src/main.rs', '// edited meanwhile'); return fakeBuild(null)(...args); };
    expect(await check({ build })).toBe(1);
    expect(await check()).toBe(0);
    expect(builds).toBe(2);
  });

  it('refuses on a host that is not a Mac, unless a Mac build already covers these inputs', async () => {
    expect(await check({ platform: 'linux' })).toBe(1);
    expect(said.at(-1)).toContain('needs a Mac');
    await check();
    expect(await check({ platform: 'linux' })).toBe(0);
    expect(builds).toBe(1);
  });
});

describe('verify:impact asks for the macOS app check', () => {
  const requiredFor = (path: string) => {
    const result = spawnSync(process.execPath, [resolve(REPO_ROOT, 'scripts/verification-impact.mjs'), path], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.includes('./scripts/dev.sh macos-app');
  };

  it('for the files that can hold a packaging input, and no other', () => {
    expect(['src-tauri/Cargo.lock', 'package.json', 'yarn.lock', 'mise.toml', 'scripts/macos-app-check.mjs'].filter(path => !requiredFor(path))).toEqual([]);
    expect(['.github/workflows/deploy.yml', 'src/adapters/ui/city-panel.ts', 'src/adapters/platform/distribution.ts', 'public/sw.js', 'docs/roadmap.md'].filter(requiredFor)).toEqual([]);
  }, simTimeout(1095)); // ten process starts: 2.2 s in the default-suite profile, above the 5 s default's headroom

  it('because no CI job builds the app', () => {
    expect(readFileSync(resolve(REPO_ROOT, '.github/workflows/deploy.yml'), 'utf8')).not.toMatch(/runs-on: *macos/);
  });
});
