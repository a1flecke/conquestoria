#!/usr/bin/env node
/**
 * Builds the real macOS app once per set of packaging inputs, checks it, and leaves nothing behind
 * (`./scripts/dev.sh macos-app`). No CI job builds the app, so this is its only check.
 *
 * - A build takes about six minutes and 2 GB. It runs only when something that goes into the package changed:
 *   `src-tauri/`, a `@tauri-apps` package, the Rust version or the build command. The game itself is not an input; the
 *   Tauri frontend build (`yarn build:tauri`) covers it.
 * - A successful build is recorded in the shared git directory, so it counts for every worktree on this machine.
 * - The build uses its own target directory and always deletes it, also after a failure or an interrupt. To keep an app
 *   to use, run `mise run macos:run`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const read = (root, path) => readFileSync(join(root, path), 'utf8');

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** Every input that decides whether the app packages, by name. */
export function packagingInputs(root) {
  const inputs = {};
  const files = git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '--', 'src-tauri').split('\n');
  for (const file of files.filter(path => path && existsSync(join(root, path))).sort()) {
    inputs[file] = createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  }
  const lockEntries = read(root, 'yarn.lock').split('\n\n').filter(entry => entry.trimStart().startsWith('"@tauri-apps/'));
  inputs['@tauri-apps packages'] = lockEntries.sort().join('\n\n');
  inputs['rust version'] = read(root, 'mise.toml').match(/^rust = .*$/m)?.[0] ?? '';
  inputs['build command'] = JSON.parse(read(root, 'package.json')).scripts['tauri:build:mac-app'] ?? '';
  return inputs;
}

const fingerprint = inputs => createHash('sha256').update(JSON.stringify(inputs)).digest('hex');

/** Runs the real build and signature check. Resolves to the first failing step's name, or null. */
async function buildAndVerify(root, target, onChild) {
  const run = (command, args) => new Promise(done => {
    const env = { ...process.env, CARGO_TARGET_DIR: target, APPLE_SIGNING_IDENTITY: '-' };
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' });
    onChild(child);
    child.on('error', () => done(1));
    child.on('close', code => done(code ?? 1));
  });
  if (await run('yarn', ['tauri:build:mac-app']) !== 0) return 'the build';
  const app = join(target, 'release/bundle/macos/Conquestoria.app');
  if (!existsSync(app)) return `the build made no app at ${app}: it`;
  if (await run('codesign', ['--verify', '--deep', '--strict', app]) !== 0) return 'the signature check';
  return null;
}

export async function checkMacosApp({
  root, platform = process.platform, force = false, build = buildAndVerify, onChild = () => {}, log = console.log,
}) {
  const inputs = fingerprint(packagingInputs(root));
  const records = join(resolve(root, git(root, 'rev-parse', '--git-common-dir')), 'macos-app-checks');
  const record = join(records, inputs);
  if (existsSync(record) && !force) {
    log(`macOS app: nothing that goes into the package changed since it built here (${readFileSync(record, 'utf8').trim()}). Not building.`);
    return 0;
  }
  if (platform !== 'darwin') {
    log('macOS app: this needs a Mac. Say in the PR that the app was not built.');
    return 1;
  }
  const target = join(root, '.verification/macos-app-target');
  rmSync(target, { recursive: true, force: true });
  log('macOS app: a packaging input changed, so building it (about six minutes, 2 GB while it runs).');
  let failed;
  try {
    failed = await build(root, target, onChild);
  } finally {
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (failed) {
    log(`macOS app: ${failed} failed. The build output was deleted.`);
    return 1;
  }
  if (fingerprint(packagingInputs(root)) !== inputs) {
    log('macOS app: a packaging input changed while it built, so this build proves nothing. Run it again.');
    return 1;
  }
  mkdirSync(records, { recursive: true });
  writeFileSync(record, `${new Date().toISOString()} in ${root}\n`);
  log('macOS app: built, signed and checked. The build output was deleted.');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let child;
  let interrupted = 0;
  // Stop the build and let `finally` delete its output; exiting here would leave 2 GB behind.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, () => { interrupted = code; child?.kill('SIGTERM'); });
  }
  const status = await checkMacosApp({
    root: resolve(fileURLToPath(import.meta.url), '../..'),
    force: process.argv.includes('--force'),
    onChild: started => { child = started; if (interrupted) started.kill('SIGTERM'); },
  });
  process.exit(interrupted || status);
}
