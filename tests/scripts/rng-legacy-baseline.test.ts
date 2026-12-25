import { fixtureValue } from '../helpers/fixture-value';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const baselinePath = resolve(__dirname, '../../.claude/rng-legacy-baseline.txt');

it('records unique, reviewed simulation seed exceptions in the governed directories', () => {
  const entries = readFileSync(baselinePath, 'utf8').split('\n')
    .filter(line => line.trim() && !line.trimStart().startsWith('#'));
  const sites = new Set<string>();
  for (const line of entries) {
    const [site, reason] = line.split('#', 2).map(part => part.trim());
    expect(site).toMatch(/^src\/(?:systems|ai|core|engine)\/.+\.tsx?:[1-9]\d*$/);
    expect(reason).toMatch(/^\[(?:OK|LOW)\]\s+\S/);
    expect(sites.has(fixtureValue(site)), site).toBe(false);
    sites.add(fixtureValue(site));
  }
});
