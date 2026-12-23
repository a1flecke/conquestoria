// #2009: pure helpers for the historical bug-replay eval (E1) and rule-load A/B (E2).
// Everything here is deterministic and model-free; scripts/evals/bug-replay.mjs does the git and process work.

export const BUG_CLASSES = [
  'ai-usage',
  'map-wrap',
  'preview-executor',
  'keyed-record',
  'mutation',
  'save-reload',
  'hot-seat-leak',
  'other',
];

// First match wins, so the narrower classes come first. Matched against the fix's subject and body.
const CLASS_PATTERNS = [
  ['hot-seat-leak', /hot-?seat|viewer|fog|leak|privacy|hidden (info|state)|handoff/i],
  ['map-wrap', /\bwrap|seam|torus|antimeridian|hexDistance|distance across/i],
  ['preview-executor', /preview|forecast|quote|estimate|disagree|executor|does not match/i],
  ['save-reload', /\bsave\b|reload|migrat|persist|restore|round-?trip|indexeddb/i],
  ['keyed-record', /keyed|record|undefined (entry|civ|city|unit)|missing (entry|civ|city|unit)|noUncheckedIndexedAccess/i],
  ['mutation', /mutat|in place|aliased|shared (state|reference)|readonly|published state/i],
  ['ai-usage', /\bai\b|computer player|never (uses|builds|buys|founds)|idle|wastes/i],
];

export function classifyFix({ subject = '', body = '' }) {
  const text = `${subject}\n${body}`;
  for (const [bugClass, pattern] of CLASS_PATTERNS) {
    if (pattern.test(text)) return bugClass;
  }
  return 'other';
}

const SKIP_SUBJECT = /\b(readonly|part \d+|refactor|format|lint|bump|deps?|docs?|chore|revert)\b/i;

/**
 * Parse `git show --name-status --format=` output into { status, path } rows.
 * Renames keep only the new path.
 */
export function parseNameStatus(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const parts = line.split('\t');
    const status = parts[0]?.[0];
    const path = parts[parts.length - 1];
    if (!status || !path) continue;
    rows.push({ status, path });
  }
  return rows;
}

export function isTestFile(path) {
  return path.startsWith('tests/') && /\.test\.tsx?$/.test(path);
}

export function isSourceFile(path) {
  return path.startsWith('src/') && /\.tsx?$/.test(path);
}

/**
 * A fix is a usable regression case when it is small and self-contained: a few test files that moved with a few
 * source files, and a subject that is not a mass refactor. Deleted files never count.
 */
export function candidateFromFix({ subject, files, changedLines }) {
  if (SKIP_SUBJECT.test(subject)) return null;
  const live = files.filter(file => file.status !== 'D');
  const testFiles = live.filter(file => isTestFile(file.path)).map(file => file.path).sort();
  const srcFiles = live.filter(file => isSourceFile(file.path)).map(file => file.path).sort();
  if (testFiles.length < 1 || testFiles.length > 3) return null;
  if (srcFiles.length < 1 || srcFiles.length > 8) return null;
  if (changedLines > 600) return null;
  return { testFiles, srcFiles };
}

/** The most frequent commit in `git blame --line-porcelain` output, ties broken by sha for stability. */
export function dominantCommit(porcelain) {
  const counts = new Map();
  for (const line of porcelain.split('\n')) {
    const match = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
    if (match) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  let best = null;
  for (const [sha, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (best === null || count > best.count) best = { sha, count };
  }
  return best;
}

/** Old-side line ranges `[start, end]` from `git diff -U0`, for blaming the lines the fix changed. */
export function oldRangesFromDiff(diff) {
  const ranges = [];
  for (const line of diff.split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const length = match[2] === undefined ? 1 : Number(match[2]);
    if (length > 0) ranges.push([start, start + length - 1]);
  }
  return ranges;
}

export function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export function caseId(fixSha, subject) {
  return `${fixSha.slice(0, 8)}-${slugify(subject.replace(/^fix(\([^)]*\))?:\s*/i, ''))}`;
}

export function validateCases(cases) {
  const problems = [];
  const ids = new Set();
  if (!Array.isArray(cases)) return ['cases.json must be an array'];
  for (const [index, entry] of cases.entries()) {
    const where = `case[${index}]`;
    for (const field of ['id', 'bugClass', 'fixSha', 'introSha', 'task']) {
      if (typeof entry?.[field] !== 'string' || entry[field] === '') problems.push(`${where}: missing ${field}`);
    }
    if (!BUG_CLASSES.includes(entry?.bugClass)) problems.push(`${where}: unknown bugClass ${entry?.bugClass}`);
    if (!Array.isArray(entry?.testFiles) || entry.testFiles.length === 0) problems.push(`${where}: no testFiles`);
    if (ids.has(entry?.id)) problems.push(`${where}: duplicate id ${entry?.id}`);
    ids.add(entry?.id);
  }
  return problems;
}

/** Sorted so the committed file is stable under regeneration. */
export function sortCases(cases) {
  return [...cases].sort((a, b) => a.bugClass.localeCompare(b.bugClass) || a.id.localeCompare(b.id));
}

/** Spread `limit` cases over the classes as evenly as the supply allows, deterministically. */
export function stratify(cases, limit) {
  const buckets = new Map();
  for (const entry of sortCases(cases)) {
    const bucket = buckets.get(entry.bugClass) ?? [];
    bucket.push(entry);
    buckets.set(entry.bugClass, bucket);
  }
  const picked = [];
  const classes = [...buckets.keys()].sort();
  while (picked.length < limit && classes.some(name => (buckets.get(name) ?? []).length > 0)) {
    for (const name of classes) {
      const next = buckets.get(name)?.shift();
      if (next && picked.length < limit) picked.push(next);
    }
  }
  return sortCases(picked);
}

export function taskPrompt(entry) {
  return [
    `# Task`,
    '',
    entry.task.trim(),
    '',
    'Implement this in the repository you are in, following its instructions (AGENTS.md, CLAUDE.md, .claude/rules).',
    'Add tests for your change. Do not look for or modify a test named after a later bug fix.',
    '',
  ].join('\n');
}

export function percent(numerator, denominator) {
  return denominator === 0 ? 0 : Math.round((numerator / denominator) * 1000) / 10;
}

/** records: [{ id, bugClass, passed, wallMs, tokens? }] */
export function summarize(records) {
  const byClass = {};
  let passed = 0;
  let tokens = 0;
  let tokenCount = 0;
  let wallMs = 0;
  let agentErrors = 0;
  for (const record of records) {
    if (record.agentError) agentErrors += 1;
    const bucket = (byClass[record.bugClass] ??= { total: 0, passed: 0 });
    bucket.total += 1;
    if (record.passed) {
      bucket.passed += 1;
      passed += 1;
    }
    wallMs += record.wallMs ?? 0;
    if (typeof record.tokens === 'number') {
      tokens += record.tokens;
      tokenCount += 1;
    }
  }
  const classes = {};
  for (const name of Object.keys(byClass).sort()) {
    const bucket = byClass[name];
    classes[name] = { ...bucket, passRate: percent(bucket.passed, bucket.total) };
  }
  return {
    total: records.length,
    passed,
    passRate: percent(passed, records.length),
    // Runs where the agent command itself exited non-zero. Their "fail" says nothing about the agent's skill.
    agentErrors,
    meanTokens: tokenCount === 0 ? null : Math.round(tokens / tokenCount),
    meanWallMs: records.length === 0 ? 0 : Math.round(wallMs / records.length),
    byClass: classes,
  };
}

/** E2: how run B differs from run A. Positive deltas mean B is higher. */
export function compareSummaries(a, b) {
  const delta = (x, y) => (x === null || y === null ? null : Math.round((y - x) * 10) / 10);
  const classes = [...new Set([...Object.keys(a.byClass), ...Object.keys(b.byClass)])].sort();
  const byClass = {};
  for (const name of classes) {
    byClass[name] = delta(a.byClass[name]?.passRate ?? 0, b.byClass[name]?.passRate ?? 0);
  }
  return {
    passRate: delta(a.passRate, b.passRate),
    meanTokens: delta(a.meanTokens, b.meanTokens),
    meanWallMs: delta(a.meanWallMs, b.meanWallMs),
    byClass,
  };
}
