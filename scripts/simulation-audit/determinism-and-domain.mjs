import ts from 'typescript';
import {
  callerName,
  enclosingFunction,
  findModelNameInType,
  isDraftAnnotatedType,
  isGameStateType,
  unwrap,
} from './shared.mjs';

const KEYED_RNG_FACTORIES = new Set(['createSimulationRng', 'createStableIdentityRng']);
const UNKEYED_RNG_FACTORIES = new Set(['createRng', 'seededLcg', 'lehmerRng']);
const SIMULATION_AREAS = new Set(['systems', 'domain', 'round-phases', 'turn-engine', 'ai', 'engine']);
const PREVIEW_NAME_RE = /preview|forecast|hover|tooltip|advisor|hint|odds|estimate/i;

const TARGET_MODIFIER_FACTORS = new Set([0.6, 0.75, 0.9, 1.1, 1.25]);
const MODIFIER_IDENTIFIER_RE = /mult|modifier|bonus|penalty|factor|discount|yield|strength|damage|defense|attack|assault|fraction|ratio|upkeep|fervor|flank|overextend/i;
const VISUAL_NON_GAMEPLAY_RE = /opacity|alpha|font|padding|margin|radius|width|height|scale|pixel|stroke|shadow|zoom|duration|volume|gain|pitch|frequency|blur|offset|color|rgb|hsl|glow|glint|landmark|portrait|sprite|icon|layout/i;
const MODIFIER_EXCLUDED_AREAS = new Set(['ui', 'renderer', 'adapters', 'storage', 'kernel', 'core']);

const SPAWN_HELPERS = new Set([
  'findLegalSpawnTile',
  'findCityUnitSpawnTile',
  'filterLegalSpawnTiles',
  'isLegalSpawnTile',
  'spawnNeighbours',
  'buildSpawnPlacementIndex',
]);

const SPATIAL_ITERATORS = new Set([
  'mapHexesInRange',
  'mapNeighbors',
  'hexNeighbors',
  'hexRing',
  'hexSpiral',
  'getHexesInRange',
]);

const UNIT_CREATORS = new Set(['createUnit', 'createUnitForCiv']);
const SORT_METHODS = new Set(['sort', 'toSorted']);

function isPreviewContext(path, area, caller) {
  return (
    area === 'ui'
    || area === 'renderer'
    || PREVIEW_NAME_RE.test(path)
    || PREVIEW_NAME_RE.test(caller)
  );
}

function isWrappedInSort(callNode) {
  let cur = callNode.parent;
  while (cur) {
    if (ts.isPropertyAccessExpression(cur) && SORT_METHODS.has(cur.name.text)) return true;
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) {
      cur = cur.parent;
      continue;
    }
    break;
  }
  return false;
}

function isCounterArgumentDraft(expr, checker, sf) {
  const node = unwrap(expr);
  if (!node) return false;
  const type = checker.getTypeAtLocation(node);
  if (isDraftAnnotatedType(type)) return true;
  if (ts.isObjectLiteralExpression(node)) return true;
  if (ts.isCallExpression(node)) {
    const name = ts.isIdentifier(node.expression) ? node.expression.text : undefined;
    if (name === 'draftOf' || name === 'workingStateOf' || name === 'structuredClone') return true;
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'idCounters') {
    const baseType = checker.getTypeAtLocation(node.expression);
    return isDraftAnnotatedType(baseType);
  }
  if (ts.isIdentifier(node)) {
    const sym = checker.getSymbolAtLocation(node);
    const decl = sym?.valueDeclaration;
    if (decl && decl.getSourceFile() === sf && ts.isVariableDeclaration(decl) && decl.initializer) {
      return isCounterArgumentDraft(decl.initializer, checker, sf);
    }
  }
  return false;
}

function isInsideVisualContext(node, sf) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isPropertyAssignment(cur) && cur.name) {
      const propText = cur.name.getText(sf);
      if (VISUAL_NON_GAMEPLAY_RE.test(propText)) return true;
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (VISUAL_NON_GAMEPLAY_RE.test(cur.name.text)) return true;
    }
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression.getText(sf);
      if (/landmark|style|css|rgba|hsla|ctx\.|canvas/i.test(callee)) return true;
    }
    if (ts.isFunctionLike(cur)) break;
  }
  return false;
}

function enclosingModifierName(node, sf) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isPropertyAssignment(cur) && cur.name) return cur.name.getText(sf);
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (ts.isBinaryExpression(cur) && (cur.operatorToken.kind === ts.SyntaxKind.AsteriskToken || cur.operatorToken.kind === ts.SyntaxKind.SlashToken || cur.operatorToken.kind === ts.SyntaxKind.AsteriskEqualsToken)) {
      return cur.getText(sf);
    }
    if (ts.isFunctionLike(cur)) break;
  }
  return undefined;
}

export function scanDeterminismAndDomain(program, files, modelSymbols, gameStateSymbols, collector) {
  const checker = program.getTypeChecker();

  for (const { sf, path, area } of files) {
    // Track identifiers in this file initialized from an RNG factory
    const rngSymbols = new Set();

    const collectRngBindings = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = unwrap(node.initializer);
        if (ts.isCallExpression(init)) {
          const callee = ts.isIdentifier(init.expression)
            ? init.expression.text
            : ts.isPropertyAccessExpression(init.expression)
              ? init.expression.name.text
              : undefined;
          if (callee && (KEYED_RNG_FACTORIES.has(callee) || UNKEYED_RNG_FACTORIES.has(callee))) {
            const sym = checker.getSymbolAtLocation(node.name);
            if (sym) rngSymbols.add(sym);
          }
        }
      }
      if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
        const pType = checker.getTypeAtLocation(node);
        if (pType.aliasSymbol?.name === 'SimulationRng' || node.name.text === 'rng') {
          const sym = checker.getSymbolAtLocation(node.name);
          if (sym) rngSymbols.add(sym);
        }
      }
      ts.forEachChild(node, collectRngBindings);
    };
    collectRngBindings(sf);

    const visit = (node) => {
      const caller = callerName(node, sf);

      // --- 1. RNG factories, draws, previews, and ambient randomness/clocks ---
      if (ts.isCallExpression(node)) {
        const expr = unwrap(node.expression);
        const calleeId = ts.isIdentifier(expr) ? expr.text : undefined;
        const propCallee = ts.isPropertyAccessExpression(expr)
          ? `${expr.expression.getText(sf)}.${expr.name.text}`
          : undefined;
        const propName = ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined;

        const preview = isPreviewContext(path, area, caller);

        if (calleeId && KEYED_RNG_FACTORIES.has(calleeId)) {
          collector.addAtNode(sf, path, area, node, {
            category: preview ? 'rng-preview' : 'rng-factory',
            symbol: calleeId,
            caller,
            disposition: preview ? 'preview-rng-risk' : 'keyed-simulation-rng',
            reason: preview
              ? `Preview/presentation path invokes ${calleeId}; verify it never mutates or diverges RNG state.`
              : `Creates keyed deterministic RNG stream via ${calleeId}.`,
          });
        } else if (calleeId && UNKEYED_RNG_FACTORIES.has(calleeId)) {
          collector.addAtNode(sf, path, area, node, {
            category: preview ? 'rng-preview' : 'rng-factory',
            symbol: calleeId,
            caller,
            disposition: preview ? 'preview-rng-risk' : 'unkeyed-prng',
            reason: preview
              ? `Preview/presentation path creates unkeyed PRNG via ${calleeId}.`
              : `Creates PRNG directly via ${calleeId} instead of keyed createSimulationRng.`,
          });
        } else if (
          propCallee === 'Math.random'
          || propCallee === 'Date.now'
          || propCallee === 'performance.now'
          || propCallee === 'crypto.randomUUID'
          || propCallee === 'crypto.getRandomValues'
        ) {
          collector.addAtNode(sf, path, area, node, {
            category: preview && propCallee === 'Math.random' ? 'rng-preview' : 'rng-factory',
            symbol: propCallee,
            caller,
            disposition: 'ambient-random-or-clock',
            reason: `Reads ambient non-deterministic ${propCallee} in ${area}.`,
          });
        } else if (calleeId === 'weightedPick') {
          collector.addAtNode(sf, path, area, node, {
            category: preview ? 'rng-preview' : 'rng-draw',
            symbol: 'weightedPick',
            caller,
            disposition: preview ? 'preview-rng-risk' : 'keyed-simulation-rng',
            reason: 'Consumes an RNG draw via weightedPick.',
          });
        } else if (calleeId) {
          const sym = checker.getSymbolAtLocation(expr);
          if (sym && rngSymbols.has(sym)) {
            collector.addAtNode(sf, path, area, node, {
              category: preview ? 'rng-preview' : 'rng-draw',
              symbol: calleeId,
              caller,
              disposition: preview ? 'preview-rng-risk' : 'keyed-simulation-rng',
              reason: preview
                ? `Draws from RNG stream "${calleeId}" inside preview/presentation path.`
                : `Draws from tracked RNG stream "${calleeId}".`,
            });
          }
        } else if (ts.isCallExpression(expr)) {
          // Immediate invocation: createSimulationRng(...)()
          const innerId = ts.isIdentifier(expr.expression) ? expr.expression.text : undefined;
          if (innerId && (KEYED_RNG_FACTORIES.has(innerId) || UNKEYED_RNG_FACTORIES.has(innerId)) && !preview) {
            collector.addAtNode(sf, path, area, node, {
              category: 'rng-draw',
              symbol: `${innerId}()`,
              caller,
              disposition: KEYED_RNG_FACTORIES.has(innerId) ? 'keyed-simulation-rng' : 'unkeyed-prng',
              reason: `Immediately draws from ${innerId}(...).`,
            });
          }
        }

        // --- 2. Unsorted traversals in simulation code ---
        if (
          SIMULATION_AREAS.has(area)
          && ts.isPropertyAccessExpression(expr)
          && expr.expression.getText(sf) === 'Object'
          && (propName === 'keys' || propName === 'values' || propName === 'entries')
          && node.arguments[0]
          && !isWrappedInSort(node)
        ) {
          const arg0 = node.arguments[0];
          const argType = checker.getTypeAtLocation(arg0);
          const model = findModelNameInType(checker, argType, modelSymbols);
          if (model) {
            collector.addAtNode(sf, path, area, node, {
              category: 'unsorted-traversal',
              symbol: `Object.${propName}(${model})`,
              caller,
              disposition: 'unsorted-state-traversal',
              reason: `Iterates ${model} table via Object.${propName} without explicit sorting.`,
            });
          }
        }

        // --- 3. Save codecs (JSON/storage calls across src/) ---
        if (
          propCallee === 'JSON.stringify'
          || propCallee === 'JSON.parse'
          || propCallee === 'indexedDB.open'
          || (ts.isPropertyAccessExpression(expr)
            && (expr.expression.getText(sf) === 'localStorage' || expr.expression.getText(sf) === 'sessionStorage'))
        ) {
          const isStorageBackend = propCallee === 'indexedDB.open'
            || (ts.isPropertyAccessExpression(expr)
              && (expr.expression.getText(sf) === 'localStorage' || expr.expression.getText(sf) === 'sessionStorage'));
          collector.addAtNode(sf, path, area, node, {
            category: 'save-codec',
            symbol: propCallee,
            caller,
            disposition: isStorageBackend ? 'storage-backend' : 'serializer-or-parser',
            reason: isStorageBackend
              ? `Browser persistence backend call ${propCallee}.`
              : `Serialization/parsing codec call ${propCallee}.`,
          });
        }

        // --- 4. Spawn placement helpers, unit creation, and ownership transfer ---
        if (calleeId && SPAWN_HELPERS.has(calleeId)) {
          collector.addAtNode(sf, path, area, node, {
            category: 'spawn-search',
            symbol: calleeId,
            caller,
            disposition: 'canonical-placement-helper',
            reason: `Calls canonical spawn placement helper ${calleeId}.`,
          });
        }

        if (calleeId && UNIT_CREATORS.has(calleeId)) {
          const counterArgIndex = calleeId === 'createUnitForCiv' ? 4 : 3;
          const counterArg = node.arguments[counterArgIndex];
          const draftSafe = counterArg ? isCounterArgumentDraft(counterArg, checker, sf) : false;
          collector.addAtNode(sf, path, area, node, {
            category: 'unit-creation',
            symbol: calleeId,
            caller,
            disposition: draftSafe ? 'draft-counter-creation' : 'published-counter-creation',
            reason: draftSafe
              ? `Calls ${calleeId} with an owned/draft IdCounters argument.`
              : `Calls ${calleeId} with a non-draft or state-aliased IdCounters argument.`,
          });
        }

        if (calleeId === 'withNewOwner') {
          collector.addAtNode(sf, path, area, node, {
            category: 'ownership-transfer',
            symbol: 'withNewOwner',
            caller,
            disposition: 'ownership-transfer',
            reason: 'Transfers unit ownership through withNewOwner.',
          });
        }

        // --- 5. Spatial loops (hex-range / neighbor searches outside renderer) ---
        if (calleeId && SPATIAL_ITERATORS.has(calleeId) && area !== 'renderer' && area !== 'ui') {
          // Only flag when iterated in a loop or higher-order scan (.find/.filter/.forEach/.some/.every)
          const parent = node.parent;
          const iterated = ts.isForOfStatement(parent)
            || (ts.isPropertyAccessExpression(parent) && ['forEach', 'find', 'filter', 'map', 'some', 'every'].includes(parent.name.text));
          if (iterated) {
            collector.addAtNode(sf, path, area, node, {
              category: 'spatial-loop',
              symbol: calleeId,
              caller,
              disposition: 'manual-spatial-loop',
              reason: `Iterates spatial neighborhood via ${calleeId} in ${area}.`,
            });
          }
        }
      }

      // --- 2b. for..in and Map/Set for..of unsorted traversals in simulation ---
      if (SIMULATION_AREAS.has(area) && ts.isForInStatement(node)) {
        const targetType = checker.getTypeAtLocation(node.expression);
        const model = findModelNameInType(checker, targetType, modelSymbols);
        collector.addAtNode(sf, path, area, node, {
          category: 'unsorted-traversal',
          symbol: model ? `for..in(${model})` : 'for..in',
          caller,
          disposition: model ? 'unsorted-state-traversal' : 'unsorted-collection-traversal',
          reason: 'for..in enumeration order depends on property insertion order.',
        });
      }

      if (SIMULATION_AREAS.has(area) && ts.isForOfStatement(node)) {
        const targetType = checker.getTypeAtLocation(node.expression);
        const symName = targetType.getSymbol()?.name;
        if (symName === 'Map' || symName === 'ReadonlyMap' || symName === 'Set' || symName === 'ReadonlySet') {
          collector.addAtNode(sf, path, area, node, {
            category: 'unsorted-traversal',
            symbol: `for..of(${symName})`,
            caller,
            disposition: 'unsorted-collection-traversal',
            reason: `Iterates ${symName} in insertion order without explicit sorting.`,
          });
        }
      }

      // --- 3b. Exported save codec functions in persistence & storage ---
      if (
        (area === 'persistence' || area === 'storage')
        && ts.isFunctionDeclaration(node)
        && node.name
        && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        const name = node.name.text;
        const disposition = area === 'persistence'
          ? 'migration-or-normalizer'
          : /serialize|parse|import/i.test(name)
            ? 'serializer-or-parser'
            : 'storage-backend';
        collector.addAtNode(sf, path, area, node, {
          category: 'save-codec',
          symbol: name,
          expression: `export function ${name}(...)`,
          caller: name,
          disposition,
          reason: `Exported ${area} codec entry point ${name}.`,
        });
      }

      // --- 4b. Direct ownership reassignment on Unit or City ---
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left)
        && node.left.name.text === 'owner'
      ) {
        const recvType = checker.getTypeAtLocation(node.left.expression);
        const recvModel = findModelNameInType(checker, recvType, modelSymbols);
        if (recvModel && (recvModel.includes('Unit') || recvModel.includes('City'))) {
          collector.addAtNode(sf, path, area, node, {
            category: 'ownership-transfer',
            symbol: `${recvModel}.owner`,
            caller,
            disposition: 'ownership-transfer',
            reason: `Direct ownership reassignment on ${recvModel}.`,
          });
        }
      }

      // --- 6. Modifier factors (0.6, 0.75, 0.9, 1.1, 1.25 and named yield/combat multipliers) ---
      if (ts.isNumericLiteral(node) && !MODIFIER_EXCLUDED_AREAS.has(area)) {
        const value = Number(node.text);
        if (!Number.isNaN(value) && !isInsideVisualContext(node, sf)) {
          const isTarget = TARGET_MODIFIER_FACTORS.has(value);
          const contextName = enclosingModifierName(node, sf);
          const isNamedMult = contextName && MODIFIER_IDENTIFIER_RE.test(contextName) && value !== 0 && value !== 1 && value !== 100 && !Number.isInteger(value);

          if (isTarget || isNamedMult) {
            collector.addAtNode(sf, path, area, node, {
              category: 'modifier-factor',
              symbol: String(value),
              expression: contextName ?? node.text,
              caller,
              disposition: isTarget ? 'target-factor-literal' : 'yield-or-combat-multiplier',
              reason: isTarget
                ? `Target modifier factor ${value} in ${area}${contextName ? ` (${contextName.slice(0, 60)})` : ''}.`
                : `Fractional gameplay multiplier ${value} in ${area}.`,
            });
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }
}
