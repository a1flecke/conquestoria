import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { violationKey } from './violation-key.mjs';

const KINDS = new Set(['data', 'signed', 'baseline']);
const BASELINE_FORMATS = new Set(['violation-set']);
export const SIGNERS_PATH = 'architecture/allowed_signers';
export const GUARD_PATHS_FILE = 'architecture/guard-paths.txt';

export function parseGuardPaths(text) {
  const guard = { data: [], signed: [], baseline: [] };
  for (const [index, line] of text.split('\n').entries()) {
    const fields = line.trim().split(/\s+/).filter(Boolean);
    if (fields.length === 0) continue;
    const [kind, path, format] = fields;
    if (!KINDS.has(kind) || path === undefined) throw new Error(`${GUARD_PATHS_FILE}:${index + 1}: unknown entry "${line}"`);
    if (kind === 'baseline') {
      if (!BASELINE_FORMATS.has(format)) throw new Error(`${GUARD_PATHS_FILE}:${index + 1}: unknown baseline format "${format}"`);
      guard.baseline.push({ path, format });
    } else {
      guard[kind].push(path);
    }
  }
  return guard;
}

export const matchesPath = (pattern, file) => (pattern.endsWith('/') ? file.startsWith(pattern) : file === pattern);

export function commitProblems(commits, guard) {
  const baselinePaths = guard.baseline.map((entry) => entry.path);
  return commits.flatMap((commit) => {
    if (commit.parents > 1) return [`${commit.sha}: merge commits are not accepted; rebase the branch`];
    const guarded = commit.files.filter(
      (file) => guard.signed.some((pattern) => matchesPath(pattern, file)) && !baselinePaths.includes(file),
    );
    if (guarded.length === 0 || commit.signature === 'G') return [];
    return [`${commit.sha}: changes guard paths (${guarded.join(', ')}) without a signature from ${SIGNERS_PATH}`];
  });
}

export function violationSetProblems(path, prEntries, baseEntries) {
  const known = new Set(baseEntries.map(violationKey));
  return prEntries
    .filter((entry) => !known.has(violationKey(entry)))
    .map((entry) => `${path}: adds ${violationKey(entry)}; a baseline may only shrink`);
}

export function symlinkProblems(root, relativePath) {
  const absolute = join(root, relativePath);
  if (!existsSync(absolute)) return [];
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink()) return [`${relativePath}: symbolic links are not accepted in guard data`];
  if (!stat.isDirectory()) return [];
  return readdirSync(absolute).flatMap((name) => symlinkProblems(root, join(relativePath, name)));
}

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

export function readCommits(prRepo, baseSha, headSha, signersFile) {
  const lines = git(prRepo, ['rev-list', '--parents', `${baseSha}..${headSha}`]).split('\n').filter(Boolean);
  return lines.map((line) => {
    const [sha, ...parents] = line.split(' ');
    const files = git(prRepo, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').filter(Boolean);
    const signature = existsSync(signersFile)
      ? git(prRepo, ['-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${signersFile}`, 'log', '-1', '--format=%G?', sha])
      : 'N';
    return { sha, parents: parents.length, files, signature };
  });
}

export function mergeRefProblems(prRepo, baseSha, headSha) {
  const [, ...parents] = git(prRepo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
  if (parents.length === 2 && parents[0] === baseSha && parents[1] === headSha) return [];
  return [`the checked-out merge ref has parents ${parents.join(', ')}, not ${baseSha}, ${headSha}; push again to refresh it`];
}

const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []);

export function runGuard({ baseDir, prDir, baseSha, headSha }) {
  const guard = parseGuardPaths(readFileSync(join(baseDir, GUARD_PATHS_FILE), 'utf8'));
  const problems = [
    ...mergeRefProblems(prDir, baseSha, headSha),
    ...commitProblems(readCommits(prDir, baseSha, headSha, resolve(baseDir, SIGNERS_PATH)), guard),
    ...guard.baseline.flatMap((entry) =>
      violationSetProblems(entry.path, readJson(join(prDir, entry.path)), readJson(join(baseDir, entry.path))),
    ),
    ...guard.data.flatMap((path) => symlinkProblems(prDir, path)),
  ];
  if (problems.length > 0) return problems;
  for (const path of [...guard.data, ...guard.baseline.map((entry) => entry.path)]) {
    rmSync(join(baseDir, path), { recursive: true, force: true });
    if (existsSync(join(prDir, path))) cpSync(join(prDir, path), join(baseDir, path), { recursive: true });
  }
  return [];
}

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (value === undefined) throw new Error(`architecture guard: missing --${name}`);
  return value;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const problems = runGuard({
    baseDir: resolve(argument('base')),
    prDir: resolve(argument('pr')),
    baseSha: argument('base-sha'),
    headSha: argument('head-sha'),
  });
  for (const problem of problems) process.stdout.write(`${problem}\n`);
  process.stdout.write(problems.length === 0 ? 'architecture guard: PR data imported into the base tree\n' : `architecture guard: ${problems.length} problems\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
