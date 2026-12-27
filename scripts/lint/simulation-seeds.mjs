import { readFileSync } from 'node:fs';
import { callName, nameOf, someNode, sourcePath } from './source-ast.mjs';

const multipliers = new Set([16807, 48271, 1664525, 104729, 92821, 99991, 73937, 65599, 7919, 31337]);
const seedOwners = new Set([
  'src/engine/worldgen/map-generator.ts', 'src/domain/world/rivers.commands.ts', 'src/kernel/deterministic-rng.ts',
  'src/kernel/simulation-rng.ts', 'src/kernel/deterministic-hash.ts',
]);
const legacySites = new Set(readFileSync(new URL('../../.claude/rng-legacy-baseline.txt', import.meta.url), 'utf8')
  .split('\n').map(line => line.split('#')[0].trim()).filter(Boolean));

export const simulationSeeds = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      legacy: 'Use createSimulationRng instead of a handwritten simulation multiplier or truncated entity ID.',
      gameId: 'Use createSimulationRng for turn-based seeds so game identity is included.',
    },
  },
  create(context) {
    const path = sourcePath(context);
    if (!/^src\/(domain|systems|core|engine)\//.test(path) || seedOwners.has(path)) return {};
    const { sourceCode } = context;
    const exemptions = new Set(legacySites);

    function reportLegacy(node, line) {
      if (exemptions.delete(`${path}:${line}`)) return;
      context.report({ node, messageId: 'legacy' });
    }

    return {
      BinaryExpression(node) {
        if (node.operator !== '*') return;
        for (const operand of [node.left, node.right]) {
          if (operand.type === 'Literal' && multipliers.has(operand.value)) reportLegacy(operand, operand.loc.start.line);
        }
      },
      CallExpression(node) {
        const name = callName(node);
        const arg = node.arguments[0];
        if (name === 'charCodeAt' && arg?.type === 'Literal' && Number.isInteger(arg.value)) reportLegacy(node, node.loc.start.line);
        if (name !== 'createRng' || arg?.type !== 'TemplateLiteral') return;
        const reads = field => arg.expressions.some(expression => someNode(expression, sourceCode,
          child => child.type === 'MemberExpression' && nameOf(child) === field));
        if (reads('turn') && !reads('gameId')) context.report({ node, messageId: 'gameId' });
      },
    };
  },
};
