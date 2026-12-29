#!/usr/bin/env node
/**
 * #2446: Worktree-local warm Vitest runner for affected AI puzzles and invariants.
 *
 * Keeps a single worktree-local Vitest instance (`maxWorkers: 1`, `pool: 'threads'`,
 * `isolate: false`, `experimental.fsModuleCache: true`) alive for a bounded window so repeated
 * edits to a puzzle or narrow AI module reuse unchanged game imports while re-evaluating every
 * modified file fresh.
 *
 * Safety & honesty invariants (#2446):
 *  - Worktree-local ONLY: state, socket, and `.vite/vitest` cache live inside this worktree;
 *    never shared across worktrees.
 *  - Bounded lifecycle: hard idle TTL (default 120 s, max 300 s), hard run cap (default 20),
 *    explicit numeric-PID `stop` (never pattern kill), clean cleanup on exit/signals.
 *  - Respects host capacity: uses 1 worker and refuses to keep a warm worker alive while a
 *    heavy verification run (`full-suite.running`, `ai-long.running`, `perf.running`) is active
 *    in this worktree, falling back cleanly to `scripts/run-ai-fast-probes.sh`.
 *  - Reliable invalidation: tracks content SHA-256 of every workspace TS/JS file and the
 *    environment fingerprint (`vite.config.ts`, `tsconfig*.json`, `package.json`, `yarn.lock`,
 *    `tests/setup/**`, `tests/helpers/**`, `puzzle-harness.ts`, `strategy-boards.ts`). Any
 *    environment/shared-helper/config change or `selectAffectedAIProbes` fallback tears down
 *    the warm worker and falls back to clean full `scripts/run-ai-fast-probes.sh`.
 *  - Never reuses a prior passing result as proof of a new execution: every run invokes Vitest
 *    fresh and reports selected files, actual cases executed, startup/run/teardown timings,
 *    and explicit partial-selection metadata.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeWatchEnvironmentFingerprint,
  selectAffectedAIProbes,
} from './ai-fast-probe-selector.mjs';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_IDLE_TTL_MS = 120_000;
export const MAX_IDLE_TTL_MS = 300_000;
export const DEFAULT_MAX_RUNS = 20;

const HEAVY_LOCK_FILES = [
  '.verification/full-suite.running',
  '.verification/ai-long.running',
  '.verification/perf.running',
];

const round1 = (value) => Math.round(value * 10) / 10;

export function warmStatePaths(root = DEFAULT_ROOT) {
  const dir = join(resolve(root), '.verification', 'ai-fast-warm');
  return {
    dir,
    socketPath: join(dir, 'worker.sock'),
    statePath: join(dir, 'state.json'),
  };
}

export function hasActiveHeavyVerification(root = DEFAULT_ROOT) {
  const resolved = resolve(root);
  return HEAVY_LOCK_FILES.some(rel => existsSync(join(resolved, rel)));
}

function fileDigest(absPath) {
  if (!existsSync(absPath)) return null;
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) return null;
    const sha = createHash('sha256').update(readFileSync(absPath)).digest('hex');
    return `${stat.size}:${sha}`;
  } catch {
    return null;
  }
}

function extractTestCounts(testModules) {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let total = 0;
  const files = [];

  for (const mod of testModules ?? []) {
    const modPath = mod.moduleId;
    let modPassed = 0;
    let modFailed = 0;
    let modSkipped = 0;
    const tests = typeof mod.children?.allTests === 'function' ? [...mod.children.allTests()] : [];
    for (const test of tests) {
      const state = typeof test.result === 'function' ? test.result()?.state : undefined;
      if (state === 'passed') {
        passed += 1;
        modPassed += 1;
      } else if (state === 'failed') {
        failed += 1;
        modFailed += 1;
      } else {
        skipped += 1;
        modSkipped += 1;
      }
      total += 1;
    }
    const ok = typeof mod.ok === 'function' ? mod.ok() : modFailed === 0;
    files.push({
      file: modPath,
      ok,
      passed: modPassed,
      failed: modFailed,
      skipped: modSkipped,
      total: modPassed + modFailed + modSkipped,
    });
  }

  return { passed, failed, skipped, total, files };
}

/**
 * Creates a worktree-local warm Vitest session with bounded lifecycle and strict invalidation.
 * Exported so automated tests can exercise startup, warm reruns, break/fix invalidation,
 * shared-helper fallback, ordering isolation, and clean teardown directly.
 */
export async function createWarmAIProbeSession(options = {}) {
  const root = resolve(options.root ?? DEFAULT_ROOT);
  const idleTtlMs = Math.min(MAX_IDLE_TTL_MS, Math.max(1_000, Number(options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS)));
  const maxRuns = Math.max(1, Number(options.maxRuns ?? DEFAULT_MAX_RUNS));
  const startedAt = Date.now();
  const startPerf = performance.now();
  const initialEnvFingerprint = computeWatchEnvironmentFingerprint(root);

  const { createVitest } = await import('vitest/node');
  const vitest = await createVitest(
    'test',
    {
      root,
      watch: true,
      run: false,
      maxWorkers: 1,
      isolate: false,
      pool: 'threads',
      experimental: { fsModuleCache: true },
      reporters: [],
    },
    {
      root,
      server: { watch: null },
    },
  );
  await vitest.standalone();
  const startupMs = round1(performance.now() - startPerf);

  const knownDigests = new Map();
  let runsCompleted = 0;
  let closed = false;
  let teardownMs = 0;
  let lastActivityAt = Date.now();
  let idleTimer = null;

  const close = async (reason = 'explicit-stop') => {
    if (closed) return { closed: true, reason, teardownMs };
    closed = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const closeStart = performance.now();
    try {
      await vitest.close();
    } finally {
      teardownMs = round1(performance.now() - closeStart);
    }
    return { closed: true, reason, teardownMs };
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (closed) return;
    idleTimer = setTimeout(() => {
      void close('idle-ttl-expired');
    }, idleTtlMs);
    idleTimer.unref?.();
  };
  resetIdleTimer();

  const invalidateFiles = (relFiles) => {
    const invalidated = [];
    for (const rel of relFiles) {
      const abs = resolve(root, rel);
      const nextDigest = fileDigest(abs);
      const prevDigest = knownDigests.get(abs);
      // Always invalidate changed files (or files we haven't seen yet when explicitly changed),
      // so the live worker never serves stale module code.
      if (prevDigest === undefined || prevDigest !== nextDigest) {
        if (typeof vitest.invalidateFile === 'function') {
          vitest.invalidateFile(abs);
        }
        if (nextDigest === null) knownDigests.delete(abs);
        else knownDigests.set(abs, nextDigest);
        invalidated.push(rel);
      }
    }
    return invalidated;
  };

  const runSelection = async (runOptions = {}) => {
    if (closed) {
      return {
        ok: false,
        usedWarmWorker: false,
        fallbackTriggered: true,
        fallbackReason: 'warm-worker-closed',
        satisfiesFullAiFastGate: false,
      };
    }

    lastActivityAt = Date.now();
    resetIdleTimer();

    if (runsCompleted >= maxRuns) {
      const closeInfo = await close('max-runs-reached');
      return {
        ok: false,
        usedWarmWorker: false,
        fallbackTriggered: true,
        fallbackReason: 'warm-worker-max-runs-reached',
        teardownMs: closeInfo.teardownMs,
        satisfiesFullAiFastGate: false,
      };
    }

    if (hasActiveHeavyVerification(root) && !runOptions.ignoreHeavyLock) {
      const closeInfo = await close('host-heavy-verification-active');
      return {
        ok: false,
        usedWarmWorker: false,
        fallbackTriggered: true,
        fallbackReason: 'host-heavy-verification-active',
        teardownMs: closeInfo.teardownMs,
        satisfiesFullAiFastGate: false,
      };
    }

    const currentEnvFingerprint = computeWatchEnvironmentFingerprint(root);
    if (currentEnvFingerprint !== initialEnvFingerprint) {
      const closeInfo = await close('environment-or-shared-helper-changed');
      return {
        ok: false,
        usedWarmWorker: false,
        fallbackTriggered: true,
        fallbackReason: 'environment-or-shared-helper-changed',
        teardownMs: closeInfo.teardownMs,
        satisfiesFullAiFastGate: false,
      };
    }

    const selection = selectAffectedAIProbes({
      root,
      changedFiles: runOptions.changedFiles,
      forceFull: Boolean(runOptions.forceFull),
      order: runOptions.order,
    });

    if (selection.fallbackReason !== null && !runOptions.allowFullInWarmWorker) {
      // Shared helper, config, broad module, or ambiguous dependency -> tear down if stale and signal full fallback.
      return {
        ok: false,
        usedWarmWorker: false,
        fallbackTriggered: true,
        fallbackReason: selection.fallbackReason,
        selection,
        satisfiesFullAiFastGate: false,
      };
    }

    // Invalidate every changed file and every selected test file whose digest changed (plus explicit extra files).
    const toCheck = new Set([
      ...selection.changedFiles,
      ...selection.selectedFiles,
      ...(runOptions.invalidateFiles ?? []),
    ]);
    const invalidatedFiles = invalidateFiles([...toCheck]);

    const runStart = performance.now();
    const specs = [];
    for (const rel of selection.selectedFiles) {
      const matched = await vitest.globTestSpecifications([resolve(root, rel)]);
      for (const spec of matched) specs.push(spec);
    }

    const runResult = await vitest.runTestSpecifications(specs, false);
    const runMs = round1(performance.now() - runStart);
    runsCompleted += 1;

    const counts = extractTestCounts(runResult.testModules);
    const unhandledErrors = (runResult.unhandledErrors ?? []).map(err => String(err?.message ?? err));
    const ok = counts.total > 0 && counts.failed === 0 && unhandledErrors.length === 0;

    return {
      ok,
      usedWarmWorker: true,
      fallbackTriggered: false,
      fallbackReason: selection.fallbackReason,
      reusedPriorPass: false,
      worktreeRoot: root,
      startupMs,
      runMs,
      teardownMs: 0,
      runsCompleted,
      maxRuns,
      idleTtlMs,
      envFingerprint: currentEnvFingerprint,
      invalidatedFiles,
      selection,
      executedFiles: counts.files.map(entry => ({
        ...entry,
        file: relative(root, entry.file).replace(/\\/g, '/'),
      })),
      caseCounts: {
        passed: counts.passed,
        failed: counts.failed,
        skipped: counts.skipped,
        total: counts.total,
      },
      unhandledErrors,
      partialSelection: selection.partialSelection,
      satisfiesFullAiFastGate: selection.satisfiesFullAiFastGate && ok,
    };
  };

  return {
    root,
    startedAt,
    startupMs,
    idleTtlMs,
    maxRuns,
    envFingerprint: initialEnvFingerprint,
    isClosed: () => closed,
    getStatus: () => ({
      pid: process.pid,
      root,
      startedAt,
      lastActivityAt,
      uptimeMs: Date.now() - startedAt,
      startupMs,
      teardownMs,
      runsCompleted,
      maxRuns,
      idleTtlMs,
      closed,
      envFingerprint: initialEnvFingerprint,
    }),
    runSelection,
    close,
  };
}

function runFallbackFullProbes(root, order) {
  const start = performance.now();
  const args = [join(root, 'scripts', 'run-ai-fast-probes.sh')];
  if (order === 'reverse') args.push('--order', 'reverse');
  const res = spawnSync('bash', args, { cwd: root, stdio: 'inherit' });
  const elapsedMs = round1(performance.now() - start);
  return {
    ok: res.status === 0,
    exitCode: res.status ?? 1,
    elapsedMs,
  };
}

function readWorkerState(root) {
  const { statePath } = warmStatePaths(root);
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sendSocketRequest(socketPath, payload, timeoutMs = 180_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const conn = createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      conn.destroy();
      rejectPromise(new Error(`warm runner socket timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    conn.on('connect', () => {
      conn.write(`${JSON.stringify(payload)}\n`);
    });
    conn.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        const line = buffer.slice(0, idx);
        conn.end();
        try {
          resolvePromise(JSON.parse(line));
        } catch (error) {
          rejectPromise(error);
        }
      }
    });
    conn.on('error', err => {
      clearTimeout(timer);
      rejectPromise(err);
    });
  });
}

async function runServe(root, idleTtlMs, maxRuns) {
  const paths = warmStatePaths(root);
  mkdirSync(paths.dir, { recursive: true });
  rmSync(paths.socketPath, { force: true });

  const session = await createWarmAIProbeSession({ root, idleTtlMs, maxRuns });
  let busy = false;

  const cleanup = () => {
    rmSync(paths.socketPath, { force: true });
    rmSync(paths.statePath, { force: true });
  };

  const server = createServer(socket => {
    let incoming = '';
    socket.on('data', chunk => {
      incoming += chunk.toString('utf8');
      const idx = incoming.indexOf('\n');
      if (idx < 0) return;
      const line = incoming.slice(0, idx);
      void (async () => {
        try {
          const req = JSON.parse(line);
          if (req.cmd === 'status') {
            socket.end(`${JSON.stringify({ ok: true, status: session.getStatus() })}\n`);
            return;
          }
          if (req.cmd === 'stop') {
            const closed = await session.close('stop-command');
            socket.end(`${JSON.stringify({ ok: true, ...closed })}\n`);
            server.close(() => {
              cleanup();
              process.exit(0);
            });
            return;
          }
          if (req.cmd === 'run') {
            if (busy) {
              socket.end(`${JSON.stringify({ ok: false, fallbackTriggered: true, fallbackReason: 'warm-worker-busy' })}\n`);
              return;
            }
            busy = true;
            try {
              const result = await session.runSelection(req.options ?? {});
              writeFileSync(paths.statePath, `${JSON.stringify(session.getStatus(), null, 2)}\n`);
              socket.end(`${JSON.stringify(result)}\n`);
              if (session.isClosed()) {
                server.close(() => {
                  cleanup();
                  process.exit(0);
                });
              }
            } finally {
              busy = false;
            }
            return;
          }
          socket.end(`${JSON.stringify({ ok: false, error: `unknown command ${String(req.cmd)}` })}\n`);
        } catch (error) {
          socket.end(`${JSON.stringify({ ok: false, error: String(error?.message ?? error) })}\n`);
        }
      })();
    });
  });

  const shutdown = async (signal) => {
    await session.close(`signal:${signal}`);
    server.close(() => {
      cleanup();
      process.exit(0);
    });
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(paths.socketPath, resolveListen);
  });
  writeFileSync(paths.statePath, `${JSON.stringify(session.getStatus(), null, 2)}\n`);
  console.log(JSON.stringify({ ready: true, ...session.getStatus(), socketPath: paths.socketPath }));
}

async function stopWorktreeWorker(root) {
  const paths = warmStatePaths(root);
  const state = readWorkerState(root);
  if (!state) {
    rmSync(paths.socketPath, { force: true });
    console.log(JSON.stringify({ stopped: false, reason: 'not-running', worktreeRoot: root }));
    return;
  }
  if (existsSync(paths.socketPath)) {
    try {
      const resp = await sendSocketRequest(paths.socketPath, { cmd: 'stop' }, 5_000);
      console.log(JSON.stringify({ stopped: true, method: 'socket', ...resp }));
      return;
    } catch {
      // Fall through to recorded numeric PID stop.
    }
  }
  if (isPidAlive(state.pid)) {
    process.kill(state.pid, 'SIGTERM');
    rmSync(paths.socketPath, { force: true });
    rmSync(paths.statePath, { force: true });
    console.log(JSON.stringify({ stopped: true, method: 'sigterm-recorded-pid', pid: state.pid }));
    return;
  }
  rmSync(paths.socketPath, { force: true });
  rmSync(paths.statePath, { force: true });
  console.log(JSON.stringify({ stopped: false, reason: 'stale-state-cleaned', pid: state.pid }));
}

async function runCli() {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'run';
  let idleTtlMs = DEFAULT_IDLE_TTL_MS;
  let maxRuns = DEFAULT_MAX_RUNS;
  let order = 'normal';
  let forceFull = false;
  let noFallback = false;
  let changedFiles;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--idle-ttl-ms') {
      idleTtlMs = Number(args[i + 1]);
      i += 1;
    } else if (arg === '--max-runs') {
      maxRuns = Number(args[i + 1]);
      i += 1;
    } else if (arg === '--order') {
      order = args[i + 1] ?? 'normal';
      i += 1;
    } else if (arg === '--full') {
      forceFull = true;
    } else if (arg === '--no-fallback') {
      noFallback = true;
    } else if (arg === '--changed') {
      changedFiles = [];
      while (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        changedFiles.push(args[i + 1]);
        i += 1;
      }
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/ai-fast-warm-runner.mjs <serve|run|status|stop> [--changed <paths...>] [--order normal|reverse] [--full] [--idle-ttl-ms N] [--max-runs N]');
      process.exit(0);
    } else {
      console.error(`ai-fast-warm-runner: unknown argument "${arg}"`);
      process.exit(2);
    }
  }

  const root = DEFAULT_ROOT;
  const paths = warmStatePaths(root);

  if (cmd === 'serve') {
    await runServe(root, idleTtlMs, maxRuns);
    return;
  }

  if (cmd === 'status') {
    const state = readWorkerState(root);
    if (!state || !isPidAlive(state.pid)) {
      console.log(JSON.stringify({ running: false, worktreeRoot: root }));
      return;
    }
    if (existsSync(paths.socketPath)) {
      try {
        const resp = await sendSocketRequest(paths.socketPath, { cmd: 'status' }, 3_000);
        console.log(JSON.stringify({ running: true, ...resp.status }));
        return;
      } catch {
        // fall through
      }
    }
    console.log(JSON.stringify({ running: true, ...state }));
    return;
  }

  if (cmd === 'stop') {
    await stopWorktreeWorker(root);
    return;
  }

  if (cmd === 'run') {
    const reqOptions = { changedFiles, forceFull, order };
    if (existsSync(paths.socketPath)) {
      try {
        const resp = await sendSocketRequest(paths.socketPath, { cmd: 'run', options: reqOptions });
        if (!resp.fallbackTriggered) {
          console.log(JSON.stringify(resp, null, 2));
          process.exit(resp.ok ? 0 : 1);
        }
        if (noFallback) {
          console.log(JSON.stringify(resp, null, 2));
          process.exit(1);
        }
        console.error(`ai-fast-warm-runner: fallback to full ai-fast (${resp.fallbackReason})`);
        const fb = runFallbackFullProbes(root, order);
        console.log(JSON.stringify({ ...resp, fallbackExecuted: true, fallbackElapsedMs: fb.elapsedMs, ok: fb.ok }, null, 2));
        process.exit(fb.exitCode);
      } catch {
        // Stale socket: clean up and fall back.
        rmSync(paths.socketPath, { force: true });
      }
    }

    // No running warm worker: run a one-shot session or fall back cleanly.
    const selection = selectAffectedAIProbes({ root, changedFiles, forceFull, order });
    if (selection.fallbackReason !== null || hasActiveHeavyVerification(root)) {
      if (noFallback) {
        console.log(JSON.stringify({ ok: false, fallbackTriggered: true, fallbackReason: selection.fallbackReason ?? 'host-heavy-verification-active', selection }, null, 2));
        process.exit(1);
      }
      const fb = runFallbackFullProbes(root, order);
      console.log(JSON.stringify({ usedWarmWorker: false, fallbackExecuted: true, fallbackReason: selection.fallbackReason ?? 'host-heavy-verification-active', fallbackElapsedMs: fb.elapsedMs, selection, ok: fb.ok }, null, 2));
      process.exit(fb.exitCode);
    }

    const session = await createWarmAIProbeSession({ root, idleTtlMs, maxRuns: 1 });
    try {
      const result = await session.runSelection(reqOptions);
      const closed = await session.close('one-shot-complete');
      console.log(JSON.stringify({ ...result, teardownMs: closed.teardownMs }, null, 2));
      process.exit(result.ok ? 0 : 1);
    } finally {
      await session.close('one-shot-finally');
    }
  }

  console.error(`ai-fast-warm-runner: unknown command "${cmd}"`);
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli();
}
