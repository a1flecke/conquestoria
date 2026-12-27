import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll } from 'vitest';
import { cruiseSource, loadCruiseOptions, type ForbiddenRule } from '../../scripts/architecture/dependency-check.mjs';

/** Prefix of an imported file that marks the import as `import type`. */
export const TYPE_ONLY = 'type:';

export type Tree = Record<string, string[]>;

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const specifier = (from: string, to: string, alias: boolean) => {
  const target = to.replace(/\.tsx?$/, '');
  if (alias) return `@/${target.slice('src/'.length)}`;
  const path = relative(dirname(from), target);
  return path.startsWith('.') ? path : `./${path}`;
};

/** Writes `tree` (file -> imported files) to a temporary folder and returns what `forbidden` finds in it. */
export async function cruiseFixtureTree(tree: Tree, forbidden: readonly ForbiddenRule[], alias = (_index: number) => true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'module-rules-')));
  roots.push(root);
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { moduleResolution: 'bundler', module: 'ESNext', paths: { '@/*': ['./src/*'] } } }));
  const files = new Set([...Object.keys(tree), ...Object.values(tree).flat().map((entry) => entry.replace(TYPE_ONLY, ''))]);
  for (const file of files) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    const lines = (tree[file] ?? []).map((entry, index) => {
      const typeOnly = entry.startsWith(TYPE_ONLY);
      const target = specifier(file, typeOnly ? entry.slice(TYPE_ONLY.length) : entry, alias(index));
      return typeOnly ? `import type { Marker } from '${target}';` : `import '${target}';`;
    });
    writeFileSync(join(root, file), `${lines.join('\n')}\nexport type Marker = number;\n`);
  }
  const options = await loadCruiseOptions();
  const result = await cruiseSource({
    ...options,
    baseDir: root,
    tsConfig: { fileName: join(root, 'tsconfig.json') },
    ruleSet: { forbidden: [...forbidden] },
  });
  return result.summary.violations.map((violation) => ({ rule: violation.rule.name, from: violation.from, to: violation.to }));
}
