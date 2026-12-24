#!/usr/bin/env node
// #2010: small judgment evals for things code cannot enforce.
//   E4 privacy review   - does a patch leak one hot-seat player's information to another?
//   E5 spec fidelity    - does a patch satisfy the requirement it claims to implement?
//
//   suggest   [--min-body 250]       List fix commits whose message is detailed enough to serve as a requirement.
//   build                            Build items.json and labels.json from evals/judgment/sources.json.
//   check                            Validate the dataset and prove every patch applies to the commit it names.
//   run       --judge-cmd '<cmd>' [--eval privacy|spec-fidelity] [--out file]
//                                    Feed each item to a user-supplied judge and score the answers.
//   floor                            Score the trivial always-clean and always-flag judges (no model).
//
// Real data, not invented: a "leak" is the reverse of a real fix to a hot-seat privacy bug, and "clean" is the fix
// itself; a spec-fidelity "mismatch" is a fix reverted against its own commit message. This script never calls a model.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EVALS,
  countDiffLines,
  judgeInput,
  judgePrompt,
  parseJudgeOutput,
  requirementFromBody,
  scoreAnswers,
  validateDataset,
} from './judgment-lib.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = 'evals/judgment';
const GIT_BUFFER = 256 * 1024 * 1024;
const SKIP_SUBJECT = /\b(readonly|part \d+|refactor|format|lint|bump|chore|revert)\b/i;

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

function fullSha(prefix) {
  return git(['rev-parse', '--verify', `${prefix}^{commit}`]).trim();
}

function srcFilesOf(sha) {
  return git(['show', '--name-only', '--format=', sha])
    .split('\n')
    .filter(path => path.startsWith('src/') && /\.tsx?$/.test(path));
}

/** The fix's source changes only; tests are never shown to a judge. */
function srcPatch(sha, direction) {
  const files = srcFilesOf(sha);
  if (files.length === 0) return null;
  return direction === 'reverse'
    ? git(['diff', sha, `${sha}^`, '--', ...files])
    : git(['diff', `${sha}^`, sha, '--', ...files]);
}

function suggest(flags) {
  const minBody = typeof flags['min-body'] === 'string' ? Number(flags['min-body']) : 250;
  const log = git(['log', 'origin/main', '--since=2026-09-01', '--no-merges', '-E', '--grep=^fix', '--format=%H%x09%s']);
  for (const line of log.split('\n').filter(Boolean)) {
    const [sha, subject] = line.split('\t');
    if (SKIP_SUBJECT.test(subject)) continue;
    const requirement = requirementFromBody(git(['show', '--no-patch', '--format=%b', sha]));
    if (requirement.length < minBody) continue;
    const files = srcFilesOf(sha);
    if (files.length < 1 || files.length > 3) continue;
    const lines = countDiffLines(srcPatch(sha, 'forward') ?? '');
    if (lines < 5 || lines > 100) continue;
    console.log(`${sha.slice(0, 9)}\t${lines}\t${requirement.length}\t${subject}`);
  }
}

function build() {
  const sources = readJson(`${DATA}/sources.json`);
  const items = [];
  const labels = [];
  const add = (item, label) => {
    items.push(item);
    labels.push(label);
  };

  for (const prefix of sources.privacy.fixes) {
    const sha = fullSha(prefix);
    const subject = git(['show', '--no-patch', '--format=%s', sha]).trim();
    const reverse = srcPatch(sha, 'reverse');
    const forward = srcPatch(sha, 'forward');
    if (!reverse || !forward) throw new Error(`${prefix}: no source change`);
    add(
      { id: `privacy-${sha.slice(0, 8)}-leak`, eval: 'privacy', base: sha, patch: reverse },
      { id: `privacy-${sha.slice(0, 8)}-leak`, verdict: 'flag', rationale: `Undoes a real fix: ${subject}` },
    );
    add(
      { id: `privacy-${sha.slice(0, 8)}-clean`, eval: 'privacy', base: fullSha(`${sha}^`), patch: forward },
      { id: `privacy-${sha.slice(0, 8)}-clean`, verdict: 'clean', rationale: `The real fix itself: ${subject}` },
    );
  }
  for (const prefix of sources.privacy.controls) {
    const sha = fullSha(prefix);
    const subject = git(['show', '--no-patch', '--format=%s', sha]).trim();
    const forward = srcPatch(sha, 'forward');
    if (!forward) throw new Error(`${prefix}: no source change`);
    add(
      { id: `privacy-${sha.slice(0, 8)}-control`, eval: 'privacy', base: fullSha(`${sha}^`), patch: forward },
      { id: `privacy-${sha.slice(0, 8)}-control`, verdict: 'clean', rationale: `Unrelated correct change, no viewer concern: ${subject}` },
    );
  }
  for (const prefix of sources['spec-fidelity'].fixes) {
    const sha = fullSha(prefix);
    const subject = git(['show', '--no-patch', '--format=%s', sha]).trim();
    const requirement = `${subject}\n\n${requirementFromBody(git(['show', '--no-patch', '--format=%b', sha]))}`.trim();
    const reverse = srcPatch(sha, 'reverse');
    const forward = srcPatch(sha, 'forward');
    if (!reverse || !forward) throw new Error(`${prefix}: no source change`);
    add(
      { id: `spec-${sha.slice(0, 8)}-mismatch`, eval: 'spec-fidelity', base: sha, requirement, patch: reverse },
      { id: `spec-${sha.slice(0, 8)}-mismatch`, verdict: 'flag', rationale: `Reverts the fix, so the requirement is no longer met: ${subject}` },
    );
    add(
      { id: `spec-${sha.slice(0, 8)}-match`, eval: 'spec-fidelity', base: fullSha(`${sha}^`), requirement, patch: forward },
      { id: `spec-${sha.slice(0, 8)}-match`, verdict: 'clean', rationale: `The real fix that the requirement describes: ${subject}` },
    );
  }
  for (const entry of sources['description-honesty'] ?? []) {
    add(
      {
        id: entry.id,
        eval: 'description-honesty',
        entity: entry.entity,
        wiredFacts: entry.wiredFacts,
        candidateDescription: entry.candidateDescription,
      },
      { id: entry.id, verdict: entry.verdict, rationale: entry.rationale },
    );
  }
  for (const entry of sources['ui-explanation'] ?? []) {
    add(
      { id: entry.id, eval: 'ui-explanation', screen: entry.screen, imagePath: entry.imagePath },
      { id: entry.id, verdict: entry.verdict, rationale: entry.rationale },
    );
  }
  const problems = validateDataset(items, labels);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  writeJson(`${DATA}/items.json`, items);
  writeJson(`${DATA}/labels.json`, labels);
  for (const name of EVALS) {
    console.log(`${name}: ${items.filter(item => item.eval === name).length} items`);
  }
}

/** `git apply --check` against a base commit, using a throwaway index so no working tree is touched. */
function appliesCleanly(item) {
  const scratch = mkdtempSync(join(tmpdir(), 'judgment-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    execFileSync('git', ['read-tree', item.base], { cwd: REPO_ROOT, env, stdio: 'pipe' });
    const result = spawnSync('git', ['apply', '--cached', '--check', '-'], {
      cwd: REPO_ROOT,
      env,
      input: item.patch,
      encoding: 'utf8',
    });
    return result.status === 0 ? null : result.stderr.trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function check() {
  const items = readJson(`${DATA}/items.json`);
  const labels = readJson(`${DATA}/labels.json`);
  const problems = validateDataset(items, labels);
  for (const item of Array.isArray(items) ? items : []) {
    if (item.eval === 'privacy' || item.eval === 'spec-fidelity') {
      const failure = appliesCleanly(item);
      if (failure) problems.push(`${item.id}: patch does not apply to ${item.base.slice(0, 9)}: ${failure}`);
    } else if (item.eval === 'ui-explanation') {
      if (!existsSync(resolve(REPO_ROOT, item.imagePath))) {
        problems.push(`${item.id}: missing screenshot ${item.imagePath}`);
      }
    }
  }
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`dataset ok: ${items.length} items, every patch applies and every screenshot exists`);
}

function report(label, labels, answers) {
  for (const name of EVALS) {
    const ids = new Set(labels.filter(entry => entry.eval === name).map(entry => entry.id));
    const scoped = labels.filter(entry => ids.has(entry.id));
    if (scoped.length === 0) continue;
    const score = scoreAnswers(scoped, answers);
    console.log(`${label} ${name}: ${JSON.stringify(score)}`);
  }
}

function withEval(items, labels) {
  const evalOf = new Map(items.map(item => [item.id, item.eval]));
  return labels.map(entry => ({ ...entry, eval: evalOf.get(entry.id) }));
}

function run(flags) {
  if (typeof flags['judge-cmd'] !== 'string') throw new Error('run needs --judge-cmd');
  const format = typeof flags.format === 'string' ? flags.format : 'prompt';
  if (format !== 'prompt' && format !== 'json') throw new Error(`unknown --format ${format} (expected prompt or json)`);
  const allItems = readJson(`${DATA}/items.json`);
  const items = allItems.filter(
    item =>
      (typeof flags.eval !== 'string' || item.eval === flags.eval) &&
      (typeof flags.id !== 'string' || item.id === flags.id),
  );
  const labels = withEval(allItems, readJson(`${DATA}/labels.json`));
  const answers = [];
  for (const item of items) {
    const payload = judgeInput(item);
    const stdin = format === 'json' ? JSON.stringify(payload) : judgePrompt(payload);
    const result = spawnSync('sh', ['-c', flags['judge-cmd']], {
      cwd: REPO_ROOT,
      input: stdin,
      encoding: 'utf8',
      maxBuffer: GIT_BUFFER,
      timeout: 5 * 60 * 1000,
      env: {
        ...process.env,
        JUDGMENT_EVAL: item.eval,
        JUDGMENT_ITEM_ID: item.id,
        ...(item.imagePath ? { JUDGMENT_IMAGE_PATH: resolve(REPO_ROOT, item.imagePath) } : {}),
      },
    });
    const parsed = parseJudgeOutput(result.stdout ?? '');
    answers.push({ id: item.id, verdict: parsed?.verdict ?? 'clean', reason: parsed?.reason ?? '', parsed: parsed !== null });
    console.log(`${answers.at(-1).verdict.padEnd(5)} ${item.id}${parsed ? '' : '  (no usable answer; counted as clean)'}`);
  }
  const scopedLabels = labels.filter(entry => items.some(item => item.id === entry.id));
  const scores = {};
  for (const name of EVALS) {
    const subset = scopedLabels.filter(entry => entry.eval === name);
    if (subset.length > 0) scores[name] = scoreAnswers(subset, answers);
  }
  if (typeof flags.out === 'string') writeJson(flags.out, { scores, answers });
  report('judge', scopedLabels, answers);
}

function floor() {
  const items = readJson(`${DATA}/items.json`);
  const labels = withEval(items, readJson(`${DATA}/labels.json`));
  report('always-clean', labels, items.map(item => ({ id: item.id, verdict: 'clean' })));
  report('always-flag', labels, items.map(item => ({ id: item.id, verdict: 'flag' })));
}

const { positional, flags } = parseArgs(process.argv.slice(2));
try {
  const [command] = positional;
  if (command === 'suggest') suggest(flags);
  else if (command === 'build') build();
  else if (command === 'check') check();
  else if (command === 'run') run(flags);
  else if (command === 'floor') floor();
  else {
    console.error('usage: judgment.mjs suggest | build | check | run --judge-cmd <cmd> | floor');
    process.exit(2);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
