import { readFileSync } from 'node:fs';
import { contextRules } from './architecture/context-rules.mjs';
import { ADAPTER_GROUPS, LAYERS } from './architecture/layers.mjs';
import { compileModuleRule } from './architecture/module-rule-compiler.mjs';
import { MODULE_RULES } from './architecture/module-rules.mjs';

const contextMap = JSON.parse(readFileSync(new URL('./architecture/context-map.json', import.meta.url), 'utf8'));

const selector = (group) => (group.pathNot.length > 0 ? { path: group.path, pathNot: group.pathNot } : { path: group.path });

const layerRules = LAYERS.flatMap((lower) =>
  LAYERS.filter((higher) => higher.rank > lower.rank).map((higher) => ({
    name: `layer-${lower.name}-not-to-${higher.name}`,
    severity: 'error',
    from: selector(lower),
    to: selector(higher),
  })),
);

const adapterSiblingRules = ADAPTER_GROUPS.map((group) => ({
  name: `adapter-${group.name}-not-to-other-adapters`,
  severity: 'error',
  from: selector(group),
  to: {
    path: ADAPTER_GROUPS.filter((other) => other !== group).flatMap((other) => other.path),
    pathNot: [...group.path, ...ADAPTER_GROUPS.flatMap((other) => other.pathNot)],
  },
}));

const cycleRule = {
  name: 'no-runtime-cycles',
  severity: 'error',
  from: { path: '^src/' },
  to: {
    circular: true,
    dependencyTypesNot: ['type-only'],
    viaOnly: { dependencyTypesNot: ['type-only'] },
  },
};

export default {
  forbidden: [...layerRules, ...adapterSiblingRules, cycleRule, ...contextRules(contextMap), ...MODULE_RULES.map(compileModuleRule)],
  options: {
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    doNotFollow: { path: ['node_modules', '\\.yarn/', '\\.pnp\\.'] },
    exclude: { path: ['\\.d\\.ts$'] },
    includeOnly: { path: '^src/' },
    enhancedResolveOptions: { extensions: ['.ts', '.tsx', '.mjs', '.js', '.json'] },
  },
};
