import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const ISSUE_SCOPED_SCRIPT_PATTERN = /(^|[-_/])issue-\d+/i;

export const CLASSIFIED_ISSUE_SCRIPTS = Object.freeze({
  'scripts/capture-issue-711-remote-review.mjs': {
    consumer: 'tests/adapters/renderer/sprites/issue-711-remote-review.test.ts',
    reason: 'Read directly by the #711 remote sprite review payload-layer test.',
  },
  'scripts/capture-issue-711-sprite-review.mjs': {
    consumer: 'tests/adapters/renderer/sprites/issue-711-remote-review.test.ts',
    reason: 'Read directly by the #711 static sprite review payload-layer test.',
  },
});

function walkScripts(dir, root, out) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const stat = statSync(abs);
    if (stat.isDirectory()) {
      if (name === 'archive' || name === 'data' || name === 'node_modules') continue;
      walkScripts(abs, root, out);
      continue;
    }
    out.push(relative(root, abs).replaceAll('\\', '/'));
  }
}

export function listIssueScopedScripts(root = DEFAULT_ROOT) {
  const files = [];
  walkScripts(join(root, 'scripts'), root, files);
  return files.filter(rel => ISSUE_SCOPED_SCRIPT_PATTERN.test(rel)).sort();
}

export function findOneOffScriptProblems(
  foundScripts,
  classified = CLASSIFIED_ISSUE_SCRIPTS,
  root = DEFAULT_ROOT,
) {
  const problems = [];
  const foundSet = new Set(foundScripts);

  for (const scriptPath of foundScripts) {
    if (!Object.prototype.hasOwnProperty.call(classified, scriptPath)) {
      problems.push(
        `${scriptPath}: unclassified issue-scoped script (#1977); retire it (git history is the archive) or classify its live consumer.`,
      );
    }
  }

  for (const [scriptPath, entry] of Object.entries(classified)) {
    if (!foundSet.has(scriptPath)) {
      problems.push(`${scriptPath}: classified in CLASSIFIED_ISSUE_SCRIPTS but no longer exists; remove the stale entry.`);
      continue;
    }
    const consumerAbs = resolve(root, entry.consumer);
    if (!existsSync(consumerAbs)) {
      problems.push(`${scriptPath}: declared consumer ${entry.consumer} does not exist; retire the script.`);
      continue;
    }
    const consumerText = readFileSync(consumerAbs, 'utf8');
    if (!consumerText.includes(scriptPath)) {
      problems.push(`${scriptPath}: declared consumer ${entry.consumer} no longer references ${scriptPath}; retire the script.`);
    }
  }

  return problems;
}
