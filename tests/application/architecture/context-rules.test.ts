import { describe, expect, it } from 'vitest';
import { DOMAIN_FILE_PATTERN, contextRules } from '../../../architecture/context-rules.mjs';
import { readContextMap } from '../../../scripts/architecture/context-graph.mjs';
import { listSourceFiles } from '../../../scripts/architecture/dependency-check.mjs';
import { cruiseFixtureTree } from '../../helpers/cruise-fixture-tree';
import { simTimeout } from '../../helpers/sim-timeout';

const CRUISE_SOLO_MS = 5_000;

const context = (name: string, dependsOn: string[], files: string[]) => ({ name, holds: '', dependsOn, files });
const MAP = {
  contexts: [
    context('world', [], ['src/domain/world/map.queries.ts', 'src/domain/world/index.ts']),
    context('research', ['world'], ['src/systems/tech.ts']),
    context('cities', ['world', 'research'], ['src/domain/cities/city.queries.ts', 'src/domain/cities/index.ts']),
    context('combat', ['cities'], ['src/systems/combat.ts']),
  ],
};
const violationsOf = async (tree: Record<string, string[]>) =>
  (await cruiseFixtureTree(tree, contextRules(MAP))).map(({ rule, from, to }) => `${rule}: ${from} -> ${to}`).sort();

describe('#2056 C1: rules for contexts that have moved to src/domain', () => {
  it('reports each way around a context\'s public API, dependency list and read side', async () => {
    expect(await violationsOf({
      'src/engine/turn.ts': ['src/domain/world/map.queries.ts'],
      'src/systems/combat.ts': ['type:src/domain/cities/city.queries.ts'],
      'src/domain/cities/city.queries.ts': ['src/domain/world/map.queries.ts', 'src/systems/combat.ts', 'src/domain/cities/found.commands.ts'],
      'src/domain/world/map.queries.ts': ['src/domain/cities/index.ts', 'src/systems/unassigned.ts'],
      'src/core/types.ts': ['type:src/domain/world/index.ts'],
      'src/core/types/ai.ts': ['type:src/domain/world/map.queries.ts'],
    })).toEqual([
      'context-cities-dependencies: src/domain/cities/city.queries.ts -> src/systems/combat.ts',
      'context-public-api-only-between-contexts: src/domain/cities/city.queries.ts -> src/domain/world/map.queries.ts',
      'context-public-api-only: src/engine/turn.ts -> src/domain/world/map.queries.ts',
      'context-public-api-only: src/systems/combat.ts -> src/domain/cities/city.queries.ts',
      'context-read-side-not-to-write-side: src/domain/cities/city.queries.ts -> src/domain/cities/found.commands.ts',
      'context-world-dependencies: src/domain/world/map.queries.ts -> src/domain/cities/index.ts',
      'context-world-dependencies: src/domain/world/map.queries.ts -> src/systems/unassigned.ts',
      'shared-state-imports-context-types-only: src/core/types.ts -> src/domain/world/index.ts',
      'shared-state-imports-context-types-only: src/core/types/ai.ts -> src/domain/world/map.queries.ts',
    ]);
  }, simTimeout(CRUISE_SOLO_MS));

  it('allows the public API, files of the same context, declared dependencies wherever they live, and shared types', async () => {
    expect(await violationsOf({
      'src/engine/turn.ts': ['src/domain/world/index.ts'],
      'src/domain/cities/city.queries.ts': ['src/domain/world/index.ts', 'src/systems/tech.ts', 'src/domain/cities/city.types.ts'],
      'src/domain/cities/found.commands.ts': ['src/domain/cities/city.queries.ts'],
      'src/core/types.ts': ['type:src/domain/cities/city.types.ts'],
    })).toEqual([]);
  }, simTimeout(CRUISE_SOLO_MS));

  it('adds a dependency rule only for a context that has moved', () => {
    const names = contextRules(MAP).map((rule) => rule.name);
    expect(names).toContain('context-world-dependencies');
    expect(names).not.toContain('context-combat-dependencies');
  });

  it('every domain file names its role, and sits in the folder of the context that lists it', () => {
    const domainFiles = listSourceFiles().filter((file) => file.startsWith('src/domain/'));
    const listed = readContextMap().contexts.flatMap(({ name, files }) =>
      files.filter((file) => file.startsWith('src/domain/')).map((file) => ({ file, folder: `src/domain/${name}/` })));
    expect(domainFiles.filter((file) => !DOMAIN_FILE_PATTERN.test(file))).toEqual([]);
    expect(listed.filter(({ file, folder }) => !file.startsWith(folder))).toEqual([]);
    expect(listed.map(({ file }) => file).sort()).toEqual([...domainFiles].sort());
    expect(DOMAIN_FILE_PATTERN.test('src/domain/world/rivers.ts')).toBe(false);
    expect(DOMAIN_FILE_PATTERN.test('src/domain/world/rivers.queries.ts')).toBe(true);
  });
});
