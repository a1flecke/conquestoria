import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { ESLint } from 'eslint';
import { compareFindings, countFindings, fingerprint, formatBaseline, parseBaseline } from './source-lint-baseline.mjs';

const root = realpathSync(resolve(import.meta.dirname, '../..'));
const baselinePath = resolve(import.meta.dirname, 'source-lint-baseline.txt');
const sourceGlob = 'src/**/*.{ts,tsx}';
const validFile = file => /^src\/(?:[^/\t\n]+\/)*[^/\t\n]+\.tsx?$/.test(file)
  && !file.split('/').some(segment => segment === '.' || segment === '..');
const projectPath = absolute => relative(root, absolute).split(sep).join('/');

async function run(args) {
  const refresh = args.length === 1 && args[0] === '--refresh-baseline';
  const targets = refresh ? [] : args.map(arg => {
    if (arg.startsWith('-')) throw new Error(`Unexpected argument: ${arg}`);
    const path = realpathSync(resolve(root, arg));
    if (!validFile(projectPath(path))) throw new Error(`Expected a TypeScript file under src/: ${arg}`);
    return path;
  });
  const eslint = new ESLint({ cwd: root, cache: false, globInputPaths: !targets.length });
  const baseline = refresh ? new Map() : parseBaseline(readFileSync(baselinePath, 'utf8'), validFile);
  const results = await eslint.lintFiles(targets.length ? targets : [sourceGlob]);
  const current = new Map();
  let failed = false;

  for (const result of results) {
    const file = projectPath(result.filePath);
    if (!validFile(file)) throw new Error(`Unexpected lint target: ${file}`);
    const lines = result.messages.length ? readFileSync(result.filePath, 'utf8').split(/\r?\n/) : [];
    const reports = new Map();
    const fingerprints = [];
    for (const message of result.messages) {
      const label = `${file}:${message.line ?? 1}:${message.column ?? 1} ${message.ruleId ?? 'ESLint'}`;
      if (!message.ruleId || message.fatal || message.severity !== 2) {
        console.error(`${label} ${message.message}`);
        failed = true;
        continue;
      }
      const id = fingerprint(message, lines);
      fingerprints.push(id);
      reports.set(id, `${label} ${message.message}`);
    }
    const findings = countFindings(fingerprints);
    current.set(file, findings);
    if (refresh) continue;

    const { added, removed } = compareFindings(findings, baseline.get(file));
    for (const [id, count] of added) {
      console.error(`${reports.get(id)}${count > 1 ? ` (${count} new occurrences)` : ''}`);
      failed = true;
    }
    for (const [id, count] of removed) {
      console.error(`${file}: remove ${count} stale occurrence(s) of ${id} from the source lint baseline.`);
      failed = true;
    }
  }

  if (!targets.length && !refresh) {
    for (const file of baseline.keys()) {
      if (current.has(file)) continue;
      console.error(`${file}: remove the stale source lint baseline row.`);
      failed = true;
    }
  }
  if (failed) return 1;
  if (refresh) writeFileSync(baselinePath, formatBaseline(current));
  console.log(`Source lint ${refresh ? 'baseline regenerated' : 'passed'} for ${results.length} file(s).`);
  return 0;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  console.error(`Source lint: ${error.message}`);
  process.exitCode = 1;
}
