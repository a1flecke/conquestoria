#!/usr/bin/env node
// Verification route inventory (#2085): every entry point that starts Vitest or a browser is listed in
// scripts/data/verification-routes.json with how it is admitted on a shared host, and the claim is checked.
//
// A route is a package.json script whose command runs `vitest` or `playwright test`, or a file under scripts/,
// .claude/hooks/ or .githooks/ whose code does. The check fails when a discovered route is not listed, a listed
// route no longer exists, an admission is outside the closed set, or the evidence an admission names is absent.
// It reads files only (no process starts), so it is safe to run anywhere.
//
// Usage: node scripts/check-verification-routes.mjs [--root <repo>] [--list]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const args = process.argv.slice(2);
const rootArg = args.indexOf('--root');
const ROOT = rootArg >= 0 ? args[rootArg + 1] : join(import.meta.dirname, '..');
const LIST = args.includes('--list');
const MANIFEST = 'scripts/data/verification-routes.json';
const SCAN_DIRS = ['scripts', '.claude/hooks', '.githooks'];
const SKIP = new Set([MANIFEST, 'scripts/check-verification-routes.mjs']);

// What counts as starting tests or a browser. Comment lines are ignored; a usage line in a heredoc still counts,
// because the file that prints it is the file that runs it.
const INVOCATION = /\bvitest\s+(run|list)\b|['"]vitest['"]\s*,\s*['"](run|list)['"]|\bplaywright\s+test\b|\b(chromium|firefox|webkit)\.launch\(/;
const PACKAGE_INVOCATION = /(^|[\s;&|(])(yarn\s+)?vitest(\s|$)|\bplaywright\s+test\b/;

// Each admission says why the route cannot overload a shared host, and what in its source proves it.
const ADMISSIONS = {
  // Every heavyweight step is a job of the local scheduler: the script starts the supervisor itself, runs through
  // run-with-capacity-slot.sh, or uses a run-with-timeout.mjs label that run-with-mise.sh admits as a long job.
  scheduler: {
    evidence: /verification-supervisor\.py|run-with-capacity-slot\.sh|run-with-timeout\.mjs \d+ (ai-long-horizon|perf-report)\b/,
    what: 'a scheduler job (verification-supervisor.py, run-with-capacity-slot.sh, or run-with-timeout.mjs with an admitted label)',
  },
  // Bounded by a measured time budget and a worker cap.
  budget: { evidence: /VITEST_MAX_WORKERS/, what: 'a worker cap (VITEST_MAX_WORKERS)' },
  // Runs only as a step of another listed route that is admitted; `via` names it.
  nested: {},
  // Runs only on CI runners; a workflow names it.
  'ci-only': {},
  // Lists test files; starts no test workers.
  listing: { evidence: /\bvitest\s+list\b/, what: '`vitest list`' },
  // Runs the tests a person names on the command line (dev.sh test, watch mode); the person sized it.
  focused: {},
  // A fixed, small set of test files or one browser; `reason` states the size.
  bounded: {},
  // A one-off diagnostic or capture script run by hand; `reason` says what it measures.
  diagnostic: {},
};
// There is deliberately no "unadmitted": a route that can overload the shared host is a scheduler job or has a budget.

function read(path) {
  return readFileSync(join(ROOT, path), 'utf8');
}

function codeLines(text) {
  return text.split('\n').filter((line) => !/^\s*(#|\/\/|\*|\/\*)/.test(line));
}

function walk(dir, out) {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return;
  for (const name of readdirSync(abs).sort()) {
    const rel = join(dir, name);
    const st = statSync(join(ROOT, rel));
    if (st.isDirectory()) {
      if (rel !== 'scripts/data') walk(rel, out);
    } else if (/\.(sh|mjs|cjs|js|ts)$/.test(name) || !name.includes('.')) {
      out.push(rel);
    }
  }
}

function packageScripts() {
  return JSON.parse(read('package.json')).scripts ?? {};
}

export function discoverRoutes() {
  const routes = new Map();
  for (const [name, command] of Object.entries(packageScripts())) {
    if (PACKAGE_INVOCATION.test(command)) routes.set(`package.json#${name}`, command);
  }
  const files = [];
  for (const dir of SCAN_DIRS) walk(dir, files);
  for (const file of files) {
    if (SKIP.has(file)) continue;
    const text = read(file);
    if (codeLines(text).some((line) => INVOCATION.test(line))) routes.set(file, text);
  }
  return routes;
}

function workflowsText() {
  const dir = join(ROOT, '.github/workflows');
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n');
}

export function check() {
  const problems = [];
  const discovered = discoverRoutes();
  let manifest;
  try {
    manifest = JSON.parse(read(MANIFEST));
  } catch (error) {
    return [`${MANIFEST}: cannot be read as JSON (${error.message})`];
  }
  const entries = new Map();
  for (const entry of manifest.routes ?? []) {
    if (entries.has(entry.route)) problems.push(`${entry.route}: listed twice`);
    entries.set(entry.route, entry);
  }
  for (const route of discovered.keys()) {
    if (!entries.has(route)) {
      problems.push(`${route}: starts Vitest or a browser but is not in ${MANIFEST}; add it with its admission (${Object.keys(ADMISSIONS).join(', ')})`);
    }
  }
  const workflows = workflowsText();
  for (const [route, entry] of entries) {
    if (!discovered.has(route)) {
      problems.push(`${route}: listed in ${MANIFEST} but no longer starts Vitest or a browser (or no longer exists); remove the entry`);
      continue;
    }
    const admission = ADMISSIONS[entry.admission];
    if (!admission) {
      problems.push(`${route}: admission "${entry.admission}" is not one of ${Object.keys(ADMISSIONS).join(', ')}`);
      continue;
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 20) {
      problems.push(`${route}: needs a reason (at least 20 characters) saying why it cannot overload the host`);
    }
    const source = discovered.get(route);
    if (admission.evidence && !admission.evidence.test(codeLines(source).join('\n'))) {
      problems.push(`${route}: admission "${entry.admission}" needs ${admission.what} in its source, and there is none`);
    }
    const name = route.startsWith('package.json#') ? route.slice('package.json#'.length) : basename(route);
    if (entry.admission === 'ci-only') {
      // A workflow may run the file itself or a package script that runs it.
      const names = [name, ...Object.entries(packageScripts()).filter(([, cmd]) => cmd.includes(name)).map(([n]) => n)];
      if (!names.some((n) => workflows.includes(n))) {
        problems.push(`${route}: admission "ci-only" needs a .github/workflows file that runs it, and none names ${names.join(' or ')}`);
      }
    }
    if (entry.admission === 'nested') {
      const via = entries.get(entry.via);
      if (!via) {
        problems.push(`${route}: admission "nested" needs "via", a listed route that runs it`);
      } else if (!['scheduler', 'budget', 'nested', 'ci-only'].includes(via.admission)) {
        problems.push(`${route}: nested via ${entry.via}, which is "${via.admission}", not admitted (scheduler, budget, nested or ci-only)`);
      } else if (!(discovered.get(entry.via) ?? '').includes(name)) {
        problems.push(`${route}: nested via ${entry.via}, but ${entry.via} does not run ${name}`);
      }
    }
  }
  return problems;
}

if (process.argv[1]?.endsWith('check-verification-routes.mjs')) {
  if (LIST) {
    for (const route of discoverRoutes().keys()) console.log(route);
    process.exit(0);
  }
  const problems = check();
  if (problems.length) {
    for (const problem of problems) console.error(`verification-routes: ${problem}`);
    console.error(`verification-routes: ${problems.length} problem(s); see .claude/rules/verification-routes.md`);
    process.exit(1);
  }
  console.log(`verification-routes: ${discoverRoutes().size} routes, every one admitted as listed`);
}
