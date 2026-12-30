import ts from 'typescript';
import { adapterGroupsOf, layersOf } from '../../architecture/layers.mjs';
import { sourcePath } from './source-ast.mjs';

/**
 * #2467 (M2.7) — Type-aware simulation boundary enforcement across `src/main.ts`,
 * `src/adapters/**`, `src/application/bootstrap.ts`, and migrated controllers in
 * `src/application/controllers/**`.
 *
 * Enforces two invariants using the TypeScript type checker (so aliases, barrels,
 * namespace imports, dynamic imports, and typed indexed writes cannot bypass it):
 *   1. Migrated controllers and `bootstrap.ts` may read simulation queries and view
 *      models, but may not import functions from domain/systems/engine that return
 *      a new `GameState` (or `{ state: GameState }`). Gameplay intents must route
 *      through the canonical `command-*-dispatch.ts` bridges into `dispatchCommand`.
 *   2. Neither `src/main.ts`, `src/adapters/**`, `src/application/bootstrap.ts`, nor
 *      migrated controllers may perform direct property/indexed writes, deletions,
 *      in-place array mutations, or `Object.assign` writes into a `GameState` graph.
 *
 * Exemptions are strictly individual files (never whole directories), pinned to
 * the narrow command-dispatch bridges and non-gameplay lifecycle owners.
 */
const COMMAND_LAYERS = new Set(['domain', 'engine']);
const STATE_MARKERS = ['civilizations', 'units', 'cities', 'map', 'turn', 'currentPlayer'];
const ARRAY_MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']);

// Narrow file-level exemptions inside `src/application/controllers/**` — never whole directories.
const CONTROLLER_MUTATOR_IMPORT_EXEMPTIONS = new Set([
  // Canonical application-layer command-dispatch bridges (`dispatchCommand` + command creators).
  'src/application/controllers/command-move-dispatch.ts',
  'src/application/controllers/command-diplomacy-crisis-dispatch.ts',
  'src/application/controllers/command-unit-action-dispatch.ts',
  'src/application/controllers/command-empire-action-dispatch.ts',
  // Campaign setup & save-hydration lifecycle (`createNewGame`, `createHotSeatGame`, `normalizeLoadedState`).
  'src/application/controllers/campaign-entry-controller.ts',
  // Registers the canonical 4-phase round pipeline with `registerCampaignRoundPhases` and dispatches `round:advance`.
  'src/application/controllers/turn-round-replay.ts',
  // Hot-seat seat-switch/handoff acknowledgement & victim network warning activation at turn entry.
  'src/application/controllers/turn-flow-controller.ts',
  // Derived visibility fog-of-war refresh & sighting rescan after presentation updates.
  'src/application/controllers/selection-visibility.ts',
]);

function isControllerFile(relPath) {
  return relPath.startsWith('src/application/controllers/');
}

function checksMutatorImports(relPath) {
  if (relPath === 'src/application/bootstrap.ts') return true;
  if (isControllerFile(relPath)) return !CONTROLLER_MUTATOR_IMPORT_EXEMPTIONS.has(relPath);
  return false;
}

function checksDirectStateWrites(relPath) {
  if (relPath === 'src/main.ts') return true;
  if (adapterGroupsOf(relPath).length > 0) return true;
  return checksMutatorImports(relPath);
}

export const simulationBoundary = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      mutatorImport:
        '{{name}} returns a new GameState. Migrated controllers and bootstrap.ts must not import direct gameplay mutators: dispatch through a canonical command bridge (#2467).',
      directStateWrite:
        'Direct gameplay state mutation is forbidden outside simulation reducers. Dispatch a typed command instead (#2467).',
    },
  },
  create(context) {
    const relPath = sourcePath(context);
    const enforceImports = checksMutatorImports(relPath);
    const enforceWrites = checksDirectStateWrites(relPath);
    if (!enforceImports && !enforceWrites) return {};

    const { program, esTreeNodeToTSNodeMap } = context.sourceCode.parserServices;
    const checker = program.getTypeChecker();

    const isGameState = (type) => {
      if (!type) return false;
      const resolved = type.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(type) : type;
      if (!resolved) return false;
      if (resolved.isUnion()) return resolved.types.some(member => isGameState(member));
      return STATE_MARKERS.every(name => Boolean(resolved.getProperty(name)));
    };

    function yieldsState(type, wrapped = false) {
      if (!type) return false;
      const resolved = type.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(type) : type;
      if (!resolved) return false;
      if (resolved.isUnion()) return resolved.types.some(member => yieldsState(member, wrapped));
      const awaited = checker.getAwaitedType(resolved) ?? resolved;
      if (awaited !== resolved) return yieldsState(awaited, wrapped);
      if (isGameState(resolved)) return true;
      const state = !wrapped && resolved.getProperty('state');
      return Boolean(state) && yieldsState(checker.getTypeOfSymbol(state), true);
    }

    function isDirectMutator(symbol) {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const declaration = target.valueDeclaration;
      if (!declaration) return false;
      const file = declaration.getSourceFile().fileName;
      const idx = file.lastIndexOf('/src/');
      if (idx === -1) return false;
      const source = file.slice(idx + 1);
      if (!layersOf(source).some(layer => COMMAND_LAYERS.has(layer))) return false;
      return checker.getTypeOfSymbol(target).getCallSignatures()
        .some(signature => yieldsState(signature.getReturnType()));
    }

    const symbolOf = (node) => {
      const tsNode = esTreeNodeToTSNodeMap.get(node);
      return tsNode ? checker.getSymbolAtLocation(tsNode) : undefined;
    };

    const typeOf = (node) => {
      const tsNode = esTreeNodeToTSNodeMap.get(node);
      return tsNode ? checker.getTypeAtLocation(tsNode) : undefined;
    };

    const checkSymbol = (node, symbol) => {
      if (symbol && isDirectMutator(symbol)) {
        context.report({ node, messageId: 'mutatorImport', data: { name: symbol.name } });
      }
    };

    const checkModule = (node) => {
      const mod = node && symbolOf(node);
      if (!mod) return;
      for (const exported of checker.getExportsOfModule(mod)) {
        checkSymbol(node, exported);
      }
    };

    function unwrapExpression(node) {
      let current = node;
      while (
        current
        && (current.type === 'ChainExpression'
          || current.type === 'TSNonNullExpression'
          || current.type === 'TSAsExpression'
          || current.type === 'TSSatisfiesExpression')
      ) {
        current = current.expression;
      }
      return current;
    }

    function isRootedInGameState(node) {
      let current = unwrapExpression(node);
      while (current) {
        if (isGameState(typeOf(current))) return true;
        if (current.type === 'MemberExpression') {
          current = unwrapExpression(current.object);
          continue;
        }
        return false;
      }
      return false;
    }

    const listeners = {};

    if (enforceImports) {
      listeners.ImportDeclaration = (node) => {
        if (node.importKind === 'type') return;
        for (const specifier of node.specifiers) {
          if (specifier.importKind === 'type') continue;
          if (specifier.type === 'ImportNamespaceSpecifier') checkModule(node.source);
          else checkSymbol(specifier, symbolOf(specifier.local));
        }
      };
      listeners.ExportNamedDeclaration = (node) => {
        if (!node.source || node.exportKind === 'type') return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== 'type') checkSymbol(specifier, symbolOf(specifier.local));
        }
      };
      listeners.ExportAllDeclaration = (node) => {
        if (node.exportKind !== 'type') checkModule(node.source);
      };
      listeners.ImportExpression = (node) => {
        checkModule(node.source);
      };
    }

    if (enforceWrites) {
      listeners.AssignmentExpression = (node) => {
        const left = unwrapExpression(node.left);
        if (left && left.type === 'MemberExpression' && isRootedInGameState(left.object)) {
          context.report({ node, messageId: 'directStateWrite' });
        }
      };
      listeners.UpdateExpression = (node) => {
        const arg = unwrapExpression(node.argument);
        if (arg && arg.type === 'MemberExpression' && isRootedInGameState(arg.object)) {
          context.report({ node, messageId: 'directStateWrite' });
        }
      };
      listeners.UnaryExpression = (node) => {
        if (node.operator !== 'delete') return;
        const arg = unwrapExpression(node.argument);
        if (arg && arg.type === 'MemberExpression' && isRootedInGameState(arg.object)) {
          context.report({ node, messageId: 'directStateWrite' });
        }
      };
      listeners.CallExpression = (node) => {
        const callee = unwrapExpression(node.callee);
        if (!callee || callee.type !== 'MemberExpression') return;
        const propName = callee.computed
          ? (callee.property.type === 'Literal' && typeof callee.property.value === 'string' ? callee.property.value : null)
          : (callee.property.type === 'Identifier' ? callee.property.name : null);
        if (!propName) return;

        // `Object.assign(target, ...)` targeting a GameState root or sub-record
        if (
          propName === 'assign'
          && callee.object.type === 'Identifier'
          && callee.object.name === 'Object'
          && node.arguments.length >= 1
          && isRootedInGameState(node.arguments[0])
        ) {
          context.report({ node, messageId: 'directStateWrite' });
          return;
        }

        // In-place array mutators (`push`, `splice`, `sort`, ...) on a GameState array
        if (ARRAY_MUTATORS.has(propName) && isRootedInGameState(callee.object)) {
          const objType = typeOf(callee.object);
          if (objType && checker.isArrayType(objType)) {
            context.report({ node, messageId: 'directStateWrite' });
          }
        }
      };
    }

    return listeners;
  },
};
