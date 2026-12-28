import ts from 'typescript';
import {
  callerName,
  enclosingFunction,
  findModelNameInType,
  isDirectModelType,
  isDraftAnnotatedType,
  isMember,
  unwrap,
  writeTarget,
} from './shared.mjs';

const PUBLISHED = 'published-state-write';
const OWNED = 'owned-draft-write';
const REPLACEMENT = 'replacement-state-creation';
const UNRESOLVED = 'unresolved';

const MUTATORS = new Set([
  'add',
  'assign',
  'clear',
  'copyWithin',
  'delete',
  'defineProperties',
  'defineProperty',
  'fill',
  'pop',
  'push',
  'reverse',
  'set',
  'shift',
  'sort',
  'splice',
  'unshift',
]);

const OWNED_FACTORIES = new Set([
  'draftOf',
  'workingStateOf',
  'structuredClone',
  'createUnit',
  'createUnitForCiv',
  'withNewOwner',
  'withUnit',
  'withCity',
  'withMajorCiv',
  'withNotification',
  'withCollectedEvent',
]);

const ACCESSOR_HELPERS = new Set([
  'requireIndex',
  'getMajorCiv',
  'requireMajorCiv',
  'getCity',
  'requireCity',
  'getUnit',
  'requireUnit',
]);

const DYNAMIC_DISPATCH_METHODS = new Set(['emit', 'commitTo', 'publish']);

function isCoreTypeDefinitionPath(path) {
  return path === 'src/core/types.ts' || path.startsWith('src/core/types/');
}

function mutationReceiver(node, checker) {
  const target = writeTarget(node);
  if (target) {
    const inner = unwrap(target);
    if (isMember(inner)) return ['direct-write', inner.expression];
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return [];
  const methodName = node.expression.name.text;
  if (!MUTATORS.has(methodName)) return [];

  const signature = checker.getResolvedSignature(node)?.declaration;
  if (signature) {
    const lib = signature.getSourceFile();
    if (lib.hasNoDefaultLib) {
      const owner = signature.parent?.name?.getText(lib);
      if (owner === 'ObjectConstructor') return ['mutator-call', node.arguments[0]];
      if (['Array', 'Map', 'Set', 'WeakMap', 'WeakSet'].includes(owner)) {
        return ['mutator-call', node.expression.expression];
      }
      return [];
    }
  }

  // Fallback for Object.assign / Object.defineProperty when lib symbols differ
  const recvText = node.expression.expression.getText();
  if (recvText === 'Object' && (methodName === 'assign' || methodName === 'defineProperty' || methodName === 'defineProperties')) {
    return ['mutator-call', node.arguments[0]];
  }
  return [];
}

function memberOrigin(origin) {
  if (!origin) return undefined;
  if (!origin.shallow) return origin;
  return {
    ...origin,
    disposition: UNRESOLVED,
    reason: 'Member of a shallow spread may still alias published nested state.',
  };
}

function resolveExpressionProvenance(checker, modelSymbols, env, expr, depth = 0, seen = new Set()) {
  if (!expr || depth > 8) return undefined;
  const node = unwrap(expr);
  if (!node || seen.has(node)) return undefined;
  seen.add(node);

  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (!ts.isSpreadAssignment(prop)) continue;
      const spreadOrigin = resolveExpressionProvenance(checker, modelSymbols, env, prop.expression, depth + 1, seen);
      if (spreadOrigin) {
        return {
          symbol: spreadOrigin.symbol,
          disposition: OWNED,
          shallow: true,
          reason: 'Object spread allocates a fresh outer record.',
        };
      }
      const spreadType = checker.getTypeAtLocation(prop.expression);
      const spreadModel = findModelNameInType(checker, spreadType, modelSymbols);
      if (spreadModel) {
        return {
          symbol: spreadModel,
          disposition: OWNED,
          shallow: true,
          reason: 'Object spread allocates a fresh outer record.',
        };
      }
    }
    return undefined;
  }

  if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) {
      if (!ts.isSpreadElement(el)) continue;
      const spreadOrigin = resolveExpressionProvenance(checker, modelSymbols, env, el.expression, depth + 1, seen);
      if (spreadOrigin) {
        return {
          symbol: spreadOrigin.symbol,
          disposition: OWNED,
          shallow: true,
          reason: 'Array spread allocates a fresh outer array.',
        };
      }
      const elModel = findModelNameInType(checker, checker.getTypeAtLocation(el.expression), modelSymbols);
      if (elModel) {
        return {
          symbol: elModel,
          disposition: OWNED,
          shallow: true,
          reason: 'Array spread allocates a fresh outer array.',
        };
      }
    }
    return undefined;
  }

  if (ts.isNewExpression(node)) {
    const calleeName = node.expression.getText();
    if ((calleeName === 'Map' || calleeName === 'Set') && node.arguments?.length) {
      const argModel = findModelNameInType(checker, checker.getTypeAtLocation(node.arguments[0]), modelSymbols);
      if (argModel) {
        return {
          symbol: argModel,
          disposition: OWNED,
          shallow: true,
          reason: `new ${calleeName}(...) allocates an owned collection wrapper.`,
        };
      }
    }
    return undefined;
  }

  if (isMember(node)) {
    const base = resolveExpressionProvenance(checker, modelSymbols, env, node.expression, depth + 1, seen);
    if (base) return memberOrigin(base);
    const baseType = checker.getTypeAtLocation(node.expression);
    const model = findModelNameInType(checker, baseType, modelSymbols);
    if (model) {
      const draft = isDraftAnnotatedType(baseType);
      return {
        symbol: model,
        disposition: draft ? OWNED : PUBLISHED,
        reason: draft
          ? `Member of ${model} typed as Draft/WorkingState.`
          : `Member of ${model} receiver without a tracked local clone.`,
      };
    }
    return undefined;
  }

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    const left = resolveExpressionProvenance(checker, modelSymbols, env, node.left, depth + 1, seen);
    if (left) {
      return { ...left, disposition: UNRESOLVED, reason: 'Nullish fallback can select either an owned or shared object.' };
    }
    return resolveExpressionProvenance(checker, modelSymbols, env, node.right, depth + 1, seen);
  }

  if (ts.isCallExpression(node)) {
    const calleeName = ts.isIdentifier(node.expression)
      ? node.expression.text
      : ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : undefined;

    if (calleeName && OWNED_FACTORIES.has(calleeName)) {
      const arg0 = node.arguments[0];
      const model = (arg0 && findModelNameInType(checker, checker.getTypeAtLocation(arg0), modelSymbols))
        ?? findModelNameInType(checker, checker.getTypeAtLocation(node), modelSymbols);
      if (model) {
        const isDeep = calleeName === 'draftOf' || calleeName === 'structuredClone' || calleeName === 'createUnit' || calleeName === 'createUnitForCiv';
        return {
          symbol: model,
          disposition: OWNED,
          shallow: !isDeep,
          reason: `${calleeName}(...) produces an owned ${isDeep ? 'deep copy' : 'replacement copy'}.`,
        };
      }
    }

    if (calleeName && ACCESSOR_HELPERS.has(calleeName) && node.arguments[0]) {
      const argOrigin = resolveExpressionProvenance(checker, modelSymbols, env, node.arguments[0], depth + 1, seen);
      if (argOrigin) return memberOrigin(argOrigin);
    }

    if (calleeName === 'getState' || calleeName === 'getPublishedState') {
      const retModel = findModelNameInType(checker, checker.getTypeAtLocation(node), modelSymbols);
      if (retModel) {
        return {
          symbol: retModel,
          disposition: PUBLISHED,
          reason: `${calleeName}() returns published session state.`,
        };
      }
    }

    // Object.fromEntries / array slice/map/filter returning a fresh state table/list
    if (calleeName === 'fromEntries' || calleeName === 'slice' || calleeName === 'map' || calleeName === 'filter') {
      const retModel = findModelNameInType(checker, checker.getTypeAtLocation(node), modelSymbols);
      if (retModel) {
        return {
          symbol: retModel,
          disposition: OWNED,
          shallow: true,
          reason: `${calleeName}(...) allocates a fresh outer container.`,
        };
      }
    }
    return undefined;
  }

  if (!ts.isIdentifier(node)) return undefined;
  const symbol = checker.getSymbolAtLocation(node);
  if (symbol && env.has(symbol)) return env.get(symbol);

  const decl = symbol?.valueDeclaration;
  if (decl && decl.getSourceFile() === node.getSourceFile() && decl.getStart() < node.getStart()) {
    if (ts.isVariableDeclaration(decl) && decl.initializer) {
      const initOrigin = resolveExpressionProvenance(checker, modelSymbols, env, decl.initializer, depth + 1, seen);
      if (initOrigin) return initOrigin;
    }
    if (ts.isBindingElement(decl) && !decl.dotDotDotToken) {
      const owner = decl.parent?.parent;
      if (ts.isVariableDeclaration(owner) && owner.initializer) {
        const initOrigin = resolveExpressionProvenance(checker, modelSymbols, env, owner.initializer, depth + 1, seen);
        if (initOrigin) return memberOrigin(initOrigin);
      }
    }
  }

  const type = checker.getTypeAtLocation(node);
  const directModel = findModelNameInType(checker, type, modelSymbols);
  if (directModel) {
    // Only treat parameter or state-derived identifiers as state models; ignore local non-model scratch vars
    if (decl && ts.isParameter(decl)) {
      const draft = isDraftAnnotatedType(type, decl.type);
      return {
        symbol: directModel,
        disposition: draft ? OWNED : PUBLISHED,
        reason: draft
          ? `Parameter ${node.text} is typed as Draft/WorkingState.`
          : `Parameter ${node.text} carries state model ${directModel}.`,
      };
    }
  }
  return undefined;
}

function seedFunctionEnv(fn, checker, modelSymbols, propagatedArgs) {
  const env = new Map();
  fn.parameters.forEach((param, index) => {
    const inherited = propagatedArgs?.[index];
    if (inherited && ts.isIdentifier(param.name)) {
      const sym = checker.getSymbolAtLocation(param.name);
      if (sym) env.set(sym, inherited);
      return;
    }
    if (!ts.isIdentifier(param.name)) return;
    const sym = checker.getSymbolAtLocation(param.name);
    if (!sym) return;
    const type = checker.getTypeAtLocation(param);
    const model = findModelNameInType(checker, type, modelSymbols);
    if (!model) return;
    const draft = isDraftAnnotatedType(type, param.type);
    env.set(sym, {
      symbol: model,
      disposition: draft ? OWNED : PUBLISHED,
      reason: draft
        ? `Parameter ${param.name.text} is typed as Draft/WorkingState.`
        : `Parameter ${param.name.text} receives state model ${model}.`,
    });
  });
  return env;
}

function isDynamicCallbackCall(node, checker, modelSymbols, env) {
  if (!ts.isCallExpression(node)) return undefined;
  const argsHaveState = node.arguments.some(arg => {
    if (resolveExpressionProvenance(checker, modelSymbols, env, arg)) return true;
    const t = checker.getTypeAtLocation(arg);
    return Boolean(isDirectModelType(t, modelSymbols));
  });
  if (!argsHaveState) return undefined;

  const expr = unwrap(node.expression);
  if (ts.isIdentifier(expr)) {
    const sym = checker.getSymbolAtLocation(expr);
    const decl = sym?.valueDeclaration;
    if (decl && ts.isParameter(decl)) {
      return {
        symbol: expr.text,
        reason: `Invokes callback parameter ${expr.text} with a state model argument.`,
      };
    }
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const propName = expr.name.text;
    if (DYNAMIC_DISPATCH_METHODS.has(propName)) {
      return {
        symbol: `${expr.expression.getText()}.${propName}`,
        reason: `Dispatches state or event payload through dynamic subscriber surface ${propName}.`,
      };
    }
    const baseExpr = unwrap(expr.expression);
    if (ts.isIdentifier(baseExpr)) {
      const baseSym = checker.getSymbolAtLocation(baseExpr);
      const baseDecl = baseSym?.valueDeclaration;
      if (baseDecl && ts.isParameter(baseDecl)) {
        const baseType = checker.getTypeAtLocation(baseExpr);
        const propSym = baseType.getProperty(propName);
        const propDecl = propSym?.valueDeclaration ?? propSym?.declarations?.[0];
        if (propDecl && (ts.isPropertySignature(propDecl) || ts.isMethodSignature(propDecl))) {
          // Only record callback-port dispatches on interfaces/ports (skip standard methods like Array/Map/etc.)
          const lib = propDecl.getSourceFile();
          if (!lib.hasNoDefaultLib) {
            return {
              symbol: `${baseExpr.text}.${propName}`,
              reason: `Invokes interface/port callback ${baseExpr.text}.${propName} with a state model argument.`,
            };
          }
        }
      }
    }
  }
  return undefined;
}

export function scanOutOfCoreWrites(program, files, modelSymbols, collector) {
  const checker = program.getTypeChecker();

  // Pass 1: collect caller-supplied argument provenance for callbacks passed inline to helper functions
  // e.g. runMutator(target, (u) => { u.tags.push('hit'); })
  const callbackParamProvenance = new Map();
  for (const { sf } of files) {
    const visitCalls = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 2) {
        const stateArgs = [];
        for (const arg of node.arguments) {
          if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) continue;
          const t = checker.getTypeAtLocation(arg);
          const model = findModelNameInType(checker, t, modelSymbols);
          if (model) {
            const draft = isDraftAnnotatedType(t);
            stateArgs.push({
              symbol: model,
              disposition: draft ? OWNED : PUBLISHED,
              reason: `Callback argument flows from ${arg.getText(sf)} (${model}).`,
            });
          }
        }
        if (stateArgs.length > 0) {
          for (const arg of node.arguments) {
            if (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)) continue;
            const seeded = arg.parameters.map((p, idx) => {
              const pModel = findModelNameInType(checker, checker.getTypeAtLocation(p), modelSymbols);
              if (!pModel) return undefined;
              return stateArgs.find(s => s.symbol === pModel) ?? stateArgs[idx] ?? stateArgs[0];
            });
            if (seeded.some(Boolean)) callbackParamProvenance.set(arg, seeded);
          }
        }
      }
      ts.forEachChild(node, visitCalls);
    };
    visitCalls(sf);
  }

  // Pass 2: scan every file for writes, mutator calls, replacements, and dynamic dispatches
  for (const { sf, path, area } of files) {
    if (isCoreTypeDefinitionPath(path)) continue;

    const envByFn = new Map();
    const getEnvFor = (node) => {
      const fn = enclosingFunction(node);
      if (!fn) return new Map();
      if (!envByFn.has(fn)) {
        const parentEnv = getEnvFor(fn);
        const own = seedFunctionEnv(fn, checker, modelSymbols, callbackParamProvenance.get(fn));
        for (const [k, v] of parentEnv) {
          if (!own.has(k)) own.set(k, v);
        }
        envByFn.set(fn, own);
      }
      return envByFn.get(fn);
    };

    const visit = (node) => {
      const env = getEnvFor(node);

      // 1. Direct writes and collection/Object mutator calls
      const [category, receiver] = mutationReceiver(node, checker);
      if (category && receiver) {
        const origin = resolveExpressionProvenance(checker, modelSymbols, env, receiver);
        if (origin) {
          const recvType = checker.getTypeAtLocation(receiver);
          const resolvedModel = isDirectModelType(recvType, modelSymbols)
            ?? findModelNameInType(checker, recvType, modelSymbols)
            ?? origin.symbol;
          collector.addAtNode(sf, path, area, node, {
            category,
            symbol: resolvedModel,
            disposition: origin.disposition,
            reason: origin.reason,
          });
        }
      }

      // 2. Replacement-state creation (outer spread of state model/table)
      if (ts.isObjectLiteralExpression(node)) {
        let hasModelSpread = false;
        let spreadSymbol;
        for (const prop of node.properties) {
          if (!ts.isSpreadAssignment(prop)) continue;
          const spreadType = checker.getTypeAtLocation(prop.expression);
          const model = findModelNameInType(checker, spreadType, modelSymbols);
          if (model) {
            hasModelSpread = true;
            spreadSymbol = model;
            break;
          }
        }
        if (hasModelSpread) {
          let enclosed = false;
          const fn = enclosingFunction(node);
          for (let p = node.parent; p && p !== fn; p = p.parent) {
            if (ts.isFunctionLike(p)) break;
            if (ts.isObjectLiteralExpression(p)) {
              const parentHasSpread = p.properties.some(
                prop => ts.isSpreadAssignment(prop) && findModelNameInType(checker, checker.getTypeAtLocation(prop.expression), modelSymbols),
              );
              if (parentHasSpread) {
                enclosed = true;
                break;
              }
            }
          }
          if (!enclosed) {
            collector.addAtNode(sf, path, area, node, {
              category: 'replacement',
              symbol: spreadSymbol,
              disposition: REPLACEMENT,
              reason: `Object spread constructs a replacement ${spreadSymbol} record or table.`,
            });
          }
        }
      }

      // 3. Dynamic/unresolved state dispatches
      if (ts.isCallExpression(node)) {
        const dyn = isDynamicCallbackCall(node, checker, modelSymbols, env);
        if (dyn) {
          collector.addAtNode(sf, path, area, node, {
            category: 'dynamic-call',
            symbol: dyn.symbol,
            disposition: UNRESOLVED,
            reason: dyn.reason,
            caller: callerName(node, sf),
          });
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }
}
