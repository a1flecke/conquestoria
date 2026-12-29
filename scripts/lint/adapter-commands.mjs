import ts from 'typescript';
import { adapterGroupsOf, layersOf } from '../../architecture/layers.mjs';
import { sourcePath } from './source-ast.mjs';

// #2056 B6 + #2460 M2.1: adapters and the composition root (`src/main.ts`) draw, wire, and report input.
// They may read the game through read-only domain/engine queries, but a function that hands back a new
// game state is a gameplay mutator/command: call it from a src/application controller or pure command reducer.
const COMMAND_LAYERS = new Set(['domain', 'engine']);
const STATE_MARKERS = ['civilizations', 'units', 'cities', 'map', 'turn', 'currentPlayer'];

export const adapterCommands = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      command: '{{name}} returns a new game state. Adapters and src/main.ts do not import direct mutators: route this call behind src/application (#2056, #2460).',
    },
  },
  create(context) {
    const relPath = sourcePath(context);
    if (!adapterGroupsOf(relPath).length && relPath !== 'src/main.ts') return {};
    const { program, esTreeNodeToTSNodeMap } = context.sourceCode.parserServices;
    const checker = program.getTypeChecker();

    const isGameState = type => STATE_MARKERS.every(name => type.getProperty(name));

    // A state, a promise of one, a union holding one, or a result object with a `state` that is one.
    function yieldsState(type, wrapped = false) {
      const resolved = type.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(type) : type;
      if (!resolved) return false;
      if (resolved.isUnion()) return resolved.types.some(member => yieldsState(member, wrapped));
      const awaited = checker.getAwaitedType(resolved) ?? resolved;
      if (awaited !== resolved) return yieldsState(awaited, wrapped);
      if (isGameState(resolved)) return true;
      const state = !wrapped && resolved.getProperty('state');
      return Boolean(state) && yieldsState(checker.getTypeOfSymbol(state), true);
    }

    function isCommand(symbol) {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const declaration = target.valueDeclaration;
      if (!declaration) return false;
      const file = declaration.getSourceFile().fileName;
      const source = file.slice(file.lastIndexOf('/src/') + 1);
      if (!layersOf(source).some(layer => COMMAND_LAYERS.has(layer))) return false;
      return checker.getTypeOfSymbol(target).getCallSignatures()
        .some(signature => yieldsState(signature.getReturnType()));
    }

    const symbolOf = node => checker.getSymbolAtLocation(esTreeNodeToTSNodeMap.get(node));
    const check = (node, symbol) => {
      if (symbol && isCommand(symbol)) context.report({ node, messageId: 'command', data: { name: symbol.name } });
    };
    // A namespace import, `export *` or dynamic import reaches every export of the module.
    const checkModule = node => {
      const module = node && symbolOf(node);
      if (module) for (const symbol of checker.getExportsOfModule(module)) check(node, symbol);
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        for (const specifier of node.specifiers) {
          if (specifier.importKind === 'type') continue;
          if (specifier.type === 'ImportNamespaceSpecifier') checkModule(node.source);
          else check(specifier, symbolOf(specifier.local));
        }
      },
      ExportNamedDeclaration(node) {
        if (!node.source || node.exportKind === 'type') return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== 'type') check(specifier, symbolOf(specifier.local));
        }
      },
      ExportAllDeclaration(node) {
        if (node.exportKind !== 'type') checkModule(node.source);
      },
      ImportExpression(node) {
        checkModule(node.source);
      },
    };
  },
};
