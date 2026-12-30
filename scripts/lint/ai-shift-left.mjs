import { nameOf, someNode, sourcePath } from './source-ast.mjs';

/** The major AI and every non-major actor: barbarians, pirates, beasts, city-states, rebels and stampedes. */
const actorRoutingPaths = /^src\/(?:engine\/ai\/|(?:systems|domain\/(?:minor-civs|governance|raiders|crises))\/(?:barbarian|pirate|beast|minor-civ|rebel|stampede)[^/]*\.ts$)/;
const schedulerPath = 'src/engine/ai/ai-round-scheduler.ts';
const MARKER_WINDOW_LINES = 3;

/** The view types of `src/domain/civs/actor-perception.types.ts`: a function that takes one decides from what was perceived. */
const PERCEPTION_VIEWS = new Set([
  'PerceivedBy', 'MajorCivView', 'KnownMap', 'MinorCivView', 'BarbarianCampView', 'PirateFactionView', 'BeastLairView',
]);
const PERCEIVED_COLLECTIONS = new Set(['units', 'cities', 'barbarianCamps', 'tiles']);
const COLLECTION_WALKERS = new Set(['values', 'keys', 'entries', 'mapTileKeys', 'mapTileCoordKeys']);
/** A read that costs a scan of the civ's holdings: compute it once, outside a per-candidate loop. */
const PER_CIV_SCANS = new Set(['getCivAvailableResources', 'calculateMaintenance']);
const ITERATORS = new Set(['map', 'filter', 'flatMap', 'forEach', 'reduce', 'some', 'every', 'find', 'sort']);
const RELATIONAL = new Set(['<', '>', '<=', '>=']);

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

const isFunction = node => Boolean(node) && ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']
  .includes(node.type);

function isDistanceRef(node) {
  if (!node) return false;
  if (node.type === 'CallExpression') return /distance$/i.test(String(nameOf(node.callee) ?? ''));
  return (node.type === 'Identifier' || node.type === 'MemberExpression')
    && /dist(?:ance)?$/i.test(String(nameOf(node) ?? ''));
}

/** `.sort(byDistance)`, or a comparator that reads a distance. */
function ordersByDistance(comparator, sourceCode) {
  if (!comparator) return false;
  if (comparator.type === 'Identifier') return /distance/i.test(comparator.name);
  return isFunction(comparator) && someNode(comparator.body, sourceCode, isDistanceRef);
}

/** `.reduce` that keeps whichever candidate compares nearest. */
function reducesToNearest(reducer, sourceCode) {
  return isFunction(reducer)
    && someNode(reducer.body, sourceCode, isDistanceRef)
    && someNode(reducer.body, sourceCode, node => (node.type === 'BinaryExpression' && RELATIONAL.has(node.operator))
      || (node.type === 'CallExpression' && nameOf(node.callee) === 'min'));
}

/** `Math.min(...candidates.map(c => mapDistance(…)))`. */
function isMinOverDistances(node, sourceCode) {
  if (nameOf(node.callee) !== 'min' || node.callee.type !== 'MemberExpression' || nameOf(node.callee.object) !== 'Math') {
    return false;
  }
  return node.arguments.some(argument => argument.type === 'SpreadElement'
    && argument.argument.type === 'CallExpression' && nameOf(argument.argument.callee) === 'map'
    && isFunction(argument.argument.arguments[0])
    && someNode(argument.argument.arguments[0].body, sourceCode, isDistanceRef));
}

function isInLoop(node) {
  for (let current = node.parent; current && !isFunction(current); current = current.parent) {
    if (['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement', 'DoWhileStatement'].includes(current.type)) {
      return true;
    }
  }
  return false;
}

function isInIteratorCallback(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunction(current) && current.parent?.type === 'CallExpression'
      && current.parent.arguments.includes(current) && ITERATORS.has(nameOf(current.parent.callee))) return true;
  }
  return false;
}

/** A best-so-far loop: `if (distance < best…) { best… = … }`, where the other side of the comparison is reassigned. */
function keepsNearest(node, sourceCode) {
  const bounds = [];
  someNode(node.test, sourceCode, child => {
    if (child.type === 'BinaryExpression' && RELATIONAL.has(child.operator)) {
      if (isDistanceRef(child.left) && child.right.type === 'Identifier') bounds.push(child.right.name);
      if (isDistanceRef(child.right) && child.left.type === 'Identifier') bounds.push(child.left.name);
    }
    return false;
  });
  return bounds.length > 0 && someNode(node.consequent, sourceCode, child => child.type === 'AssignmentExpression'
    && child.left.type === 'Identifier' && bounds.includes(child.left.name));
}

function takesPerceptionView(fnNode, sourceCode) {
  return fnNode.params.some(param => someNode(param.typeAnnotation ?? param, sourceCode, node =>
    (node.type === 'TSTypeReference' && PERCEPTION_VIEWS.has(nameOf(node.typeName)))
    || (node.type === 'TSTypeAnnotation' && someNode(node.typeAnnotation, sourceCode, inner =>
      inner.type === 'TSTypeReference' && PERCEPTION_VIEWS.has(nameOf(inner.typeName))))));
}

function isInPerceptionEvaluator(node, sourceCode) {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunction(current) && takesPerceptionView(current, sourceCode)) return true;
  }
  return false;
}

/** `state.units`, `context.state.cities`, `state.map.tiles`: the world's own record, not an actor's view of it. */
function isRawStateCollection(node) {
  if (node?.type !== 'MemberExpression' || !PERCEIVED_COLLECTIONS.has(nameOf(node))) return false;
  const owner = nameOf(node) === 'tiles'
    ? (node.object.type === 'MemberExpression' && nameOf(node.object) === 'map' ? node.object.object : null)
    : node.object;
  return Boolean(owner) && /state$/i.test(String(nameOf(owner) ?? ''));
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
      straightLinePick:
        'The nearest by straight line may lie across water or behind a border: pick by route (takeFeasible, nearestSeaTarget, nearestOnLandmass), or say why straight line is right with `// straight-line: <reason>`.',
      rawStateScan:
        'A function that takes a perception view must read units, cities, camps and tiles from that view, not from the whole state.',
      wholeStateClone:
        'Do not deep-copy the whole GameState in src/engine/ai: return new objects around the records you change. Only the round scheduler takes a snapshot.',
      perCivScanInLoop:
        'This scans the civilization each time: compute it once before the loop and pass it in.',
    },
  },
  create(context) {
    const path = sourcePath(context);
    const checkRouting = actorRoutingPaths.test(path);
    const inAi = path.startsWith('src/engine/ai/');
    const { sourceCode } = context;

    /** `// <marker>: <reason>` on the line, or within three lines above it. */
    const marked = (node, marker) => sourceCode.getAllComments().some(comment =>
      comment.loc.start.line <= node.loc.start.line
      && comment.loc.start.line >= node.loc.start.line - MARKER_WINDOW_LINES
      && comment.value.trim().startsWith(`${marker}:`)
      && comment.value.trim().length > marker.length + 1);

    const reportPick = node => {
      if (!marked(node, 'straight-line')) context.report({ node, messageId: 'straightLinePick' });
    };

    const isWholeState = node => {
      const { program, esTreeNodeToTSNodeMap } = sourceCode.parserServices;
      const checker = program.getTypeChecker();
      const type = checker.getTypeAtLocation(esTreeNodeToTSNodeMap.get(node));
      return ['civilizations', 'units', 'cities', 'map'].every(name => checker.getPropertyOfType(type, name));
    };

    return {
      IfStatement(node) {
        if (checkRouting && isInLoop(node) && keepsNearest(node, sourceCode)) reportPick(node);
      },
      ForInStatement(node) {
        if (checkRouting && isRawStateCollection(node.right) && isInPerceptionEvaluator(node, sourceCode)) {
          context.report({ node: node.right, messageId: 'rawStateScan' });
        }
      },
      CallExpression(node) {
        const callee = nameOf(node.callee);
        if (checkRouting) {
          const comparator = node.arguments[0];
          // Report at `.sort` / `.reduce`, where a chain's own `// straight-line:` comment sits.
          const at = node.callee.type === 'MemberExpression' ? node.callee.property : node;
          if ((callee === 'sort' || callee === 'toSorted') && ordersByDistance(comparator, sourceCode)) reportPick(at);
          else if (callee === 'reduce' && reducesToNearest(comparator, sourceCode)) reportPick(at);
          else if (isMinOverDistances(node, sourceCode)) reportPick(node);
          if (COLLECTION_WALKERS.has(callee) && isRawStateCollection(comparator)
            && isInPerceptionEvaluator(node, sourceCode)) {
            context.report({ node: comparator, messageId: 'rawStateScan' });
          }
        }
        if (inAi && callee === 'structuredClone' && node.arguments[0] && isWholeState(node.arguments[0])
          && !(path === schedulerPath && marked(node, 'scheduler-snapshot'))) {
          context.report({ node, messageId: 'wholeStateClone' });
        }
        if (inAi && PER_CIV_SCANS.has(callee) && (isInLoop(node) || isInIteratorCallback(node))) {
          context.report({ node, messageId: 'perCivScanInLoop' });
        }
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
