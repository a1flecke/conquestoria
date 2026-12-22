import { nameOf, sourcePath } from './source-ast.mjs';

const actorRoutingPaths = /^src\/(?:ai\/|systems\/(?:barbarian|pirate|beast|minor-civ)[^/]*\.ts$)/;

function isZeroLiteral(node) {
  return Boolean(node && node.type === 'Literal' && node.value === 0);
}

function isMapDistanceCall(node) {
  return Boolean(
    node
    && node.type === 'CallExpression'
    && (nameOf(node.callee) === 'mapDistance' || nameOf(node.callee) === 'barbarianDistance'),
  );
}

function isCurrentDistanceRef(node) {
  if (!node) return false;
  if (isMapDistanceCall(node)) return true;
  if (node.type === 'Identifier') {
    return /^current.*Dist(?:ance)?$/i.test(node.name) || /^startDist(?:ance)?$/i.test(node.name);
  }
  if (node.type === 'MemberExpression' && nameOf(node) === 'distance') {
    return true;
  }
  return false;
}

function isGreedyStepComparison(node) {
  if (!node || node.type !== 'BinaryExpression') return false;
  if (node.operator === '<') {
    return (isMapDistanceCall(node.left) && isCurrentDistanceRef(node.right))
      || (isCurrentDistanceRef(node.left) && isMapDistanceCall(node.right));
  }
  if (node.operator === '>') {
    return (isCurrentDistanceRef(node.left) && isMapDistanceCall(node.right))
      || (isMapDistanceCall(node.left) && isCurrentDistanceRef(node.right));
  }
  return false;
}

function enclosingFunction(node) {
  let current = node.parent;
  while (current) {
    if (
      current.type === 'FunctionDeclaration'
      || current.type === 'FunctionExpression'
      || current.type === 'ArrowFunctionExpression'
    ) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

const CANONICAL_PATHING_HELPERS = new Set([
  'findPath',
  'findPathToCity',
  'getOperationalRoute',
  'routedTacticalDestinations',
  'chooseStepToward',
  'chooseBeastStepToward',
  'chooseMinorStep',
  'choosePurposefulMoveDestination',
]);

function functionContainsPathingHelper(fnNode) {
  if (fnNode.id && CANONICAL_PATHING_HELPERS.has(fnNode.id.name)) {
    return true;
  }
  const stack = [fnNode.body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (current.type === 'CallExpression') {
      const callee = nameOf(current.callee);
      if (CANONICAL_PATHING_HELPERS.has(callee)) {
        return true;
      }
    }
    for (const [key, value] of Object.entries(current)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object') stack.push(item);
        }
      } else if (value && typeof value === 'object') {
        stack.push(value);
      }
    }
  }
  return false;
}

export const aiShiftLeft = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      demandSeedZeroOwned:
        'Pass a live owned unit count to incrementalDemandSeed instead of literal 0 so existing or embarked units satisfy the cap.',
      demandSeedMissingAssigned:
        'Use incrementalDemandSeed or provide an explicit live assigned count on PreparedForceDemandSeed literals.',
      greedyMapDistanceStep:
        'Route movement candidates through domain pathfinding or a bounded detour BFS instead of greedy 1-step mapDistance descent.',
    },
  },
  create(context) {
    const path = sourcePath(context);
    const checkRouting = actorRoutingPaths.test(path);

    return {
      CallExpression(node) {
        const callee = nameOf(node.callee);
        if (callee === 'incrementalDemandSeed') {
          const ownedArg = node.arguments[3];
          if (isZeroLiteral(ownedArg)) {
            context.report({ node: ownedArg, messageId: 'demandSeedZeroOwned' });
          }
        }
        if (callee === 'mergePreparedForceDemands') {
          const additions = node.arguments[1];
          if (additions && additions.type === 'ArrayExpression') {
            for (const element of additions.elements) {
              if (!element || element.type !== 'ObjectExpression') continue;
              const hasAssigned = element.properties.some(prop =>
                prop.type === 'SpreadElement'
                || (prop.type === 'Property' && nameOf(prop.key) === 'assigned'));
              if (!hasAssigned) {
                context.report({ node: element, messageId: 'demandSeedMissingAssigned' });
              }
            }
          }
        }
        if (
          checkRouting
          && node.callee.type === 'MemberExpression'
          && (nameOf(node.callee) === 'filter' || nameOf(node.callee) === 'flatMap')
          && node.arguments[0]
          && (node.arguments[0].type === 'ArrowFunctionExpression' || node.arguments[0].type === 'FunctionExpression')
        ) {
          const callback = node.arguments[0];
          const outerFn = enclosingFunction(node);
          if (outerFn && functionContainsPathingHelper(outerFn)) return;
          const stack = [callback.body];
          while (stack.length > 0) {
            const current = stack.pop();
            if (!current || typeof current !== 'object') continue;
            if (isGreedyStepComparison(current)) {
              context.report({ node: current, messageId: 'greedyMapDistanceStep' });
              break;
            }
            for (const [key, value] of Object.entries(current)) {
              if (key === 'parent') continue;
              if (Array.isArray(value)) {
                for (const item of value) {
                  if (item && typeof item === 'object') stack.push(item);
                }
              } else if (value && typeof value === 'object') {
                stack.push(value);
              }
            }
          }
        }
      },
    };
  },
};
