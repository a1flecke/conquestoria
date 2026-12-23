#!/usr/bin/env node
// #2009: historical bug-replay eval (E1) and rule-load A/B (E2).
//
//   mine      [--since 2026-09-01] [--limit 40] [--out evals/bug-replay/candidates.json]
//             Mine small, test-bearing `fix` commits from origin/main, find the commit that introduced the buggy
//             lines, and write stratified candidates. Offline: reads git only.
//   validate  [--case <id>] [--cases evals/bug-replay/cases.json] [--write-valid <file>]
//             The dataset's acceptance test, no model involved: the fix's tests must FAIL on the code just before
//             the fix and PASS on the fix itself. Each case also records `fixAppliesAtIntro`: whether the fix's
//             source patch applies to the introducing commit and turns the tests green there, i.e. whether a
//             solution exists in the agent's own starting world. --write-valid keeps the cases that pass.
//   (run and validate accept --solvable-only to use only cases with fixAppliesAtIntro: true.)
//   run       --agent-cmd '<shell command>' (--case <id> | --sample N) [--rules-dir <dir>] [--out file]
//             Check out the parent of the introducing commit, hand a user-supplied command the task, then apply
//             the hidden regression tests and record the result. This script never calls a model.
//   compare   <results-a.json> <results-b.json>
//             E2: how run B differs from run A in pass rate, tokens and wall time.
//
// Nothing here is wired into CI shards or pre-push; it is an explicit, owner-run tool.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  candidateFromFix,
  caseId,
  classifyFix,
  compareSummaries,
  dominantCommit,
  oldRangesFromDiff,
  parseNameStatus,
  sortCases,
  stratify,
  summarize,
  taskPrompt,
  validateCases,
} from './bug-replay-lib.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_CASES = 'evals/bug-replay/cases.json';
// Outside the repository on purpose: Yarn merges every .yarnrc.yml it finds above the working directory, and a
// checkout from months ago must not inherit settings written for today's Yarn.
const SCRATCH = join(tmpdir(), 'conquestoria-bug-replay');
const GIT_BUFFER = 256 * 1024 * 1024;

function git(args, options = {}) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: GIT_BUFFER, ...options });
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg.startsWith('--')) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) flags[arg.slice(2)] = true;
      else {
        flags[arg.slice(2)] = next;
        index++;
      }
    } else positional.push(arg);
  }
  return { positional, flags };
}

function readJson(path) {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, path), 'utf8'));
}

function writeJson(path, value) {
  const target = resolve(REPO_ROOT, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

function changedLines(sha) {
  const stat = git(['show', '--shortstat', '--format=', sha]);
  const numbers = [...stat.matchAll(/(\d+) (?:insertion|deletion)/g)].map(match => Number(match[1]));
  return numbers.reduce((sum, value) => sum + value, 0);
}

function findIntroducer(fixSha, srcFiles) {
  const tally = new Map();
  for (const file of srcFiles) {
    const diff = git(['diff', '-U0', `${fixSha}^`, fixSha, '--', file]);
    for (const [start, end] of oldRangesFromDiff(diff)) {
      let porcelain;
      try {
        porcelain = git(['blame', '--line-porcelain', '-L', `${start},${end}`, `${fixSha}^`, '--', file]);
      } catch {
        continue;
      }
      const best = dominantCommit(porcelain);
      if (best) tally.set(best.sha, (tally.get(best.sha) ?? 0) + best.count);
    }
  }
  let winner = null;
  for (const [sha, count] of [...tally.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (winner === null || count > winner.count) winner = { sha, count };
  }
  return winner?.sha ?? null;
}

function mine(flags) {
  const since = typeof flags.since === 'string' ? flags.since : '2026-09-01';
  const limit = typeof flags.limit === 'string' ? Number(flags.limit) : 40;
  const out = typeof flags.out === 'string' ? flags.out : 'evals/bug-replay/candidates.json';
  const log = git(['log', 'origin/main', `--since=${since}`, '--no-merges', '-E', '--grep=^fix', '--format=%H%x09%s']);
  const found = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const [fixSha, subject] = line.split('\t');
    const files = parseNameStatus(git(['show', '--name-status', '--format=', fixSha]));
    const candidate = candidateFromFix({ subject, files, changedLines: changedLines(fixSha) });
    if (!candidate) continue;
    const introSha = findIntroducer(fixSha, candidate.srcFiles);
    if (!introSha || introSha === fixSha) continue;
    // A mass refactor is a bad introducer: there is no task an agent could be given for it.
    const introFiles = git(['show', '--name-only', '--format=', introSha]).split('\n').filter(Boolean);
    if (introFiles.length > 40) continue;
    const body = git(['show', '--no-patch', '--format=%b', fixSha]);
    const introSubject = git(['show', '--no-patch', '--format=%s', introSha]).trim();
    const introBody = git(['show', '--no-patch', '--format=%b', introSha]).trim();
    found.push({
      id: caseId(fixSha, subject),
      bugClass: classifyFix({ subject, body }),
      fixSha,
      fixSubject: subject,
      introSha,
      introSubject,
      task: `${introSubject}\n\n${introBody}`.slice(0, 4000),
      testFiles: candidate.testFiles,
      srcFiles: candidate.srcFiles,
    });
  }
  const picked = stratify(found, limit);
  writeJson(out, picked);
  console.log(`mined ${found.length} candidates, wrote ${picked.length} to ${out}`);
  for (const [name, count] of Object.entries(Object.groupBy(picked, entry => entry.bugClass))) {
    console.log(`  ${name}: ${count.length}`);
  }
}

function yarnCommand() {
  const configured = process.env.BUG_REPLAY_YARN ?? './scripts/run-with-mise.sh yarn';
  return configured.split(' ');
}

function sh(command, args, options) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: GIT_BUFFER, ...options });
}

function prepareWorktree(label, sha) {
  const dir = join(SCRATCH, label);
  mkdirSync(SCRATCH, { recursive: true });
  git(['worktree', 'add', '--detach', '--force', dir, sha], { stdio: 'pipe' });
  const [bin, ...base] = yarnCommand();
  const install = sh(bin, [...base, 'install', '--immutable'], { cwd: dir });
  if (install.status !== 0) {
    removeWorktree(dir);
    throw new Error(`yarn install failed in ${label}: ${`${install.stdout ?? ''}${install.stderr ?? ''}`.slice(-600)}`);
  }
  return dir;
}

function removeWorktree(dir) {
  if (!resolve(dir).startsWith(SCRATCH)) throw new Error(`refusing to remove ${dir}: not a bug-replay scratch worktree`);
  try {
    git(['worktree', 'remove', '--force', dir], { stdio: 'pipe' });
  } catch {
    rmSync(dir, { recursive: true, force: true });
  }
}

function overlayFiles(dir, sha, files) {
  for (const file of files) {
    const content = git(['show', `${sha}:${file}`]);
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function runTests(dir, files) {
  const [bin, ...base] = yarnCommand();
  const result = sh(bin, [...base, 'vitest', 'run', ...files], { cwd: dir });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  return { exitCode: result.status ?? 1, ranTests: /Test Files\s/.test(output), output };
}

function selectCases(cases, flags) {
  if (flags['solvable-only']) cases = cases.filter(entry => entry.fixAppliesAtIntro === true);
  if (typeof flags.case === 'string') {
    const one = cases.filter(entry => entry.id === flags.case);
    if (one.length === 0) throw new Error(`no case ${flags.case}`);
    return one;
  }
  if (typeof flags.sample === 'string') return stratify(cases, Number(flags.sample));
  return sortCases(cases);
}

/**
 * A hidden test written against today's code is only a fair check if a solution exists in the agent's world. Apply the
 * fix's source patch to the introducing commit itself: the fix must apply cleanly and turn the tests green there.
 */
function checkFixAppliesAtIntro(entry) {
  const dir = prepareWorktree(`validate-intro-${entry.id}`, entry.introSha);
  try {
    const patch = git(['diff', `${entry.fixSha}^`, entry.fixSha, '--', ...entry.srcFiles]);
    const applied = sh('git', ['apply', '--whitespace=nowarn', '-'], { cwd: dir, input: patch });
    if (applied.status !== 0) return 'at-intro: the fix does not apply to the introducing commit';
    overlayFiles(dir, entry.fixSha, entry.testFiles);
    const result = runTests(dir, entry.testFiles);
    if (!result.ranTests) return 'at-intro: tests did not run';
    if (result.exitCode !== 0) return 'at-intro: tests fail with the fix applied (they depend on later changes)';
    return 'valid';
  } finally {
    removeWorktree(dir);
  }
}

function validate(flags) {
  const path = typeof flags.cases === 'string' ? flags.cases : DEFAULT_CASES;
  const cases = readJson(path);
  const schema = validateCases(cases);
  if (schema.length > 0) {
    console.error(schema.join('\n'));
    process.exit(1);
  }
  const bad = [];
  const good = [];
  for (let entry of selectCases(cases, flags)) {
    let verdict = 'valid';
    // Before the fix, with the fix's tests: they must fail. A test that already passes proves nothing.
    const before = prepareWorktree(`validate-before-${entry.id}`, `${entry.fixSha}^`);
    try {
      overlayFiles(before, entry.fixSha, entry.testFiles);
      const result = runTests(before, entry.testFiles);
      if (!result.ranTests) verdict = 'before-fix: tests did not run';
      else if (result.exitCode === 0) verdict = 'before-fix: tests already pass (they do not detect the bug)';
    } finally {
      removeWorktree(before);
    }
    if (verdict === 'valid') {
      const after = prepareWorktree(`validate-after-${entry.id}`, entry.fixSha);
      try {
        const result = runTests(after, entry.testFiles);
        if (!result.ranTests) verdict = 'at-fix: tests did not run';
        else if (result.exitCode !== 0) verdict = 'at-fix: tests fail';
      } finally {
        removeWorktree(after);
      }
    }
    if (verdict === 'valid') {
      const introCheck = checkFixAppliesAtIntro(entry);
      entry = { ...entry, fixAppliesAtIntro: introCheck === 'valid' };
      if (introCheck !== 'valid') entry.introCheck = introCheck;
    }
    console.log(`${verdict === 'valid' ? 'ok  ' : 'FAIL'} ${entry.id}${verdict === 'valid' ? '' : `  (${verdict})`}`);
    if (verdict !== 'valid') bad.push({ id: entry.id, verdict });
    else good.push(entry);
  }
  if (typeof flags['write-valid'] === 'string') {
    writeJson(flags['write-valid'], sortCases(good));
    console.log(`${good.length} valid, ${bad.length} dropped; wrote ${flags['write-valid']}`);
    return;
  }
  if (bad.length > 0) {
    console.error(`${bad.length} invalid case(s); remove them from ${path}`);
    process.exit(1);
  }
  console.log('all cases valid');
}

function run(flags) {
  if (typeof flags['agent-cmd'] !== 'string') throw new Error('run needs --agent-cmd');
  const path = typeof flags.cases === 'string' ? flags.cases : DEFAULT_CASES;
  const cases = readJson(path);
  const out = typeof flags.out === 'string' ? flags.out : '.verification/bug-replay/results.json';
  const timeoutMs = typeof flags['timeout-ms'] === 'string' ? Number(flags['timeout-ms']) : 30 * 60 * 1000;
  const records = [];
  for (const entry of selectCases(cases, flags)) {
    const dir = prepareWorktree(`run-${entry.id}`, `${entry.introSha}^`);
    const started = Date.now();
    try {
      if (typeof flags['rules-dir'] === 'string') {
        rmSync(join(dir, '.claude', 'rules'), { recursive: true, force: true });
        cpSync(resolve(flags['rules-dir']), join(dir, '.claude', 'rules'), { recursive: true });
      }
      const taskFile = join(SCRATCH, `task-${entry.id}.md`);
      const usageFile = join(SCRATCH, `usage-${entry.id}.json`);
      writeFileSync(taskFile, taskPrompt(entry));
      rmSync(usageFile, { force: true });
      const agent = sh('sh', ['-c', flags['agent-cmd']], {
        cwd: dir,
        timeout: timeoutMs,
        env: { ...process.env, BUG_REPLAY_TASK_FILE: taskFile, BUG_REPLAY_USAGE_FILE: usageFile, BUG_REPLAY_WORKTREE: dir },
      });
      // The hidden regression tests are applied only after the agent is done, over anything it wrote there.
      overlayFiles(dir, entry.fixSha, entry.testFiles);
      const result = runTests(dir, entry.testFiles);
      const usage = existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, 'utf8')) : {};
      records.push({
        id: entry.id,
        bugClass: entry.bugClass,
        passed: result.ranTests && result.exitCode === 0,
        agentExitCode: agent.status,
        ...(agent.status !== 0 ? { agentError: true } : {}),
        wallMs: Date.now() - started,
        ...(typeof usage.tokens === 'number' ? { tokens: usage.tokens } : {}),
      });
      console.log(`${records.at(-1).passed ? 'pass' : records.at(-1).agentError ? 'AGENT-ERROR' : 'fail'} ${entry.id}`);
    } finally {
      removeWorktree(dir);
    }
  }
  writeJson(out, { summary: summarize(records), records });
  const summary = summarize(records);
  console.log(`pass rate ${summary.passRate}% (${summary.passed}/${summary.total}); wrote ${out}`);
  if (summary.agentErrors > 0) {
    console.error(
      `WARNING: the agent command exited non-zero in ${summary.agentErrors} of ${summary.total} runs. `
      + 'Those are not agent failures to solve the task; fix the agent command and rerun before trusting this number.',
    );
    if (summary.agentErrors === summary.total) process.exit(1);
  }
}

function compare(positional) {
  const [fileA, fileB] = positional;
  if (!fileA || !fileB) throw new Error('compare needs two results files');
  const a = readJson(fileA).summary;
  const b = readJson(fileB).summary;
  console.log(JSON.stringify(compareSummaries(a, b), null, 2));
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const [command, ...rest] = positional;
try {
  if (command === 'mine') mine(flags);
  else if (command === 'validate') validate(flags);
  else if (command === 'run') run(flags);
  else if (command === 'compare') compare(rest);
  else {
    console.error('usage: bug-replay.mjs mine | validate | run --agent-cmd <cmd> | compare <a.json> <b.json>');
    process.exit(2);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
