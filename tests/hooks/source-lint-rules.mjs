import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';
import { compareFindings, countFindings, fingerprint, formatBaseline, parseBaseline } from '../../scripts/lint/source-lint-baseline.mjs';

const root = resolve(import.meta.dirname, '../..');
const eslint = new ESLint({ cwd: root });

async function ruleIds(source, path = 'src/main.ts') {
  // Use real project paths so these examples exercise projectService and the
  // same file selectors used by the production lint command.
  const [result] = await eslint.lintText(source, { filePath: resolve(root, path) });
  assert.ok(result);
  for (const message of result.messages) assert.ok(message.ruleId, message.message);
  return result.messages.map(message => message.ruleId);
}

const cases = [
  {
    rule: '@typescript-eslint/switch-exhaustiveness-check',
    bad: `function resolve(mode: 'first' | 'second') {
      switch (mode) { case 'first': return 1; }
    }`,
    good: `function resolve(mode: 'first' | 'second') {
      switch (mode) { case 'first': return 1; case 'second': return 2; }
    }`,
  },
  {
    rule: '@typescript-eslint/no-floating-promises',
    bad: 'export function save() { Promise.resolve(1); }',
    good: 'export async function save() { await Promise.resolve(1); }',
  },
  {
    rule: '@typescript-eslint/no-misused-promises',
    bad: 'declare function listen(handler: () => void): void; listen(async () => {});',
    good: `declare function listen(handler: () => void): void;
      listen(() => { Promise.resolve(1).catch(() => {}); });`,
  },
  {
    rule: '@typescript-eslint/no-unnecessary-condition',
    bad: 'export function label(value: string) { return value ?? "fallback"; }',
    good: 'export function label(value: string | undefined) { return value ?? "fallback"; }',
  },
  {
    rule: '@typescript-eslint/ban-ts-comment',
    bad: '// @ts-ignore\nconst label: string = 42;',
    good: 'const label: string = String(42);',
  },
  {
    rule: 'no-restricted-syntax',
    path: 'src/renderer/sprites/beasts.tsx',
    bad: 'declare const label: number; const value = (label as\n unknown) as string;',
    good: 'declare const label: unknown; const value = label as string;',
  },
  {
    rule: 'no-unsanitized/property',
    bad: 'declare const name: string; document.body.innerHTML = `<p>${name}</p>`;',
    good: 'declare const name: string; document.body.textContent = name;',
  },
  {
    rule: 'no-unsanitized/method',
    bad: 'declare const name: string; document.body.insertAdjacentHTML("beforeend", name);',
    good: 'declare const name: string; document.body.append(document.createTextNode(name));',
  },
  {
    rule: 'no-restricted-syntax',
    bad: 'document.body.insertAdjacentHTML("beforeend", `<p>${1}</p>`);',
    good: 'document.body.insertAdjacentHTML("beforeend", `<p>1</p>`);',
  },
  {
    rule: 'conquestoria/no-unseeded-random',
    bad: 'const sample = Math["random"](); // use the seeded generator here',
    good: 'export function sample(Math: { random(): number }) { return Math.random(); }',
  },
  {
    rule: 'conquestoria/no-unseeded-random',
    bad: 'const generator = globalThis.Math; const sample = generator.random();',
    good: 'export function sample(rng: () => number) { return rng(); }',
  },
  {
    rule: 'conquestoria/no-direct-state-collection-write',
    bad: `import type { GameState } from '@/core/types';
      export function replace(state: GameState, id: string, city: GameState['cities'][string]) {
        const alias = state;
        alias.cities[id] = city;
      }`,
    good: `import type { GameState } from '@/core/types';
      export function replace(state: GameState, id: string, city: GameState['cities'][string]) {
        return { ...state, cities: { ...state.cities, [id]: city } };
      }`,
  },
  {
    rule: 'no-restricted-syntax',
    path: 'src/ai/ai-production.ts',
    bad: 'export function score(buildingId: string) { return ["warhead"].includes(buildingId); }',
    good: 'export function score(buildingId: string) { return buildingId.length > 0; }',
  },
  {
    rule: 'no-restricted-syntax',
    path: 'src/ai/ai-production.ts',
    bad: 'export function score(buildingId: string) { return buildingId === "warhead"; }',
    good: 'export function score(buildingId: string) { return ["barracks"].includes(buildingId); }',
  },
];

for (const { rule, path, bad, good } of cases) {
  test(`${rule} rejects the violation and accepts the supported alternative`, async () => {
    assert.ok((await ruleIds(bad, path)).includes(rule), `expected ${rule}`);
    assert.deepEqual(await ruleIds(good, path), []);
  });
}

test('state collection checks resolve local aliases and ignore unrelated GameState names', async () => {
  const rule = 'conquestoria/no-direct-state-collection-write';
  assert.ok((await ruleIds(`import type { GameState } from '@/core/types';
    export function replace(state: GameState, id: string, city: GameState['cities'][string]) {
      const cities = state['cities'];
      cities[id] = city;
    }`)).includes(rule));
  assert.ok((await ruleIds('state.cities[id] = city;')).includes(rule));
  assert.deepEqual(await ruleIds(`interface GameState { cities: Record<string, number> }
    export function replace(state: GameState, id: string) { state.cities[id] = 1; }`), []);
});

test('baseline permits line moves and rejects new or stale occurrences', () => {
  const message = { line: 1, ruleId: 'test/rule', message: 'Use the canonical helper.' };
  const original = fingerprint(message, ['  oldCode();']);
  const moved = fingerprint({ ...message, line: 2 }, ['', '    oldCode();']);
  const replacement = fingerprint(message, ['newCode();']);
  const expected = countFindings([original]);
  assert.deepEqual(compareFindings(countFindings([moved]), expected), {
    added: new Map(), removed: new Map(),
  });
  assert.deepEqual(compareFindings(countFindings([moved, moved]), expected), {
    added: new Map([[original, 1]]), removed: new Map(),
  });
  assert.deepEqual(compareFindings(countFindings([replacement]), expected), {
    added: new Map([[replacement, 1]]), removed: new Map([[original, 1]]),
  });
});

test('baseline round-trips and rejects duplicate entries', () => {
  const path = 'src/file with a space.ts';
  const id = fingerprint({ line: 1, ruleId: 'test/rule', message: 'Example.' }, ['example();']);
  const expected = new Map([[path, countFindings([id, id])]]);
  const validFile = file => file === path;
  assert.deepEqual(parseBaseline(formatBaseline(expected), validFile), expected);
  assert.throws(() => parseBaseline(`${path}\t${id} ${id}\n`, validFile), /duplicate baseline fingerprint/);
  assert.throws(() => parseBaseline(`${path}\t${id}\n${path}\t${id}\n`, validFile), /duplicate baseline file/);
});
