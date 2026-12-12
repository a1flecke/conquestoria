import ts from 'typescript';
import { resolve } from 'node:path';

const collections = new Set(['cities', 'units', 'civilizations']);
const gameStateTypes = resolve(import.meta.dirname, '../../src/core/types.ts');

function propertyName(node) {
  if (node.type !== 'MemberExpression') return undefined;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
}

export const noDirectStateCollectionWrite = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      write: 'Direct state mutation detected. Use the owning system or return a new GameState.',
    },
  },
  create(context) {
    const { program, esTreeNodeToTSNodeMap } = context.sourceCode.parserServices;
    const checker = program.getTypeChecker();
    const stateTypes = program.getSourceFile(gameStateTypes);

    function isGameState(type) {
      if (type.isUnionOrIntersection()) return type.types.some(isGameState);
      const symbol = type.getSymbol();
      return symbol?.name === 'GameState' && symbol.declarations?.some(declaration => declaration.getSourceFile() === stateTypes);
    }

    function collectionMember(node, seen = new Set()) {
      if (node.type === 'MemberExpression') {
        if (!collections.has(propertyName(node))) return false;
        const object = esTreeNodeToTSNodeMap.get(node.object);
        const type = checker.getTypeAtLocation(object);
        // A state alias retains the GameState type regardless of its local name.
        // Retain the original diagnostic for an unresolved direct `state` write.
        return isGameState(type)
          || Boolean(type.flags & ts.TypeFlags.Any) && node.object.type === 'Identifier' && node.object.name === 'state';
      }
      if (node.type !== 'Identifier') return false;
      const symbol = checker.getSymbolAtLocation(esTreeNodeToTSNodeMap.get(node));
      if (!symbol || seen.has(symbol)) return false;
      seen.add(symbol);
      const declaration = symbol.valueDeclaration;
      if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer
        || !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
      const initializer = context.sourceCode.parserServices.tsNodeToESTreeNodeMap.get(declaration.initializer);
      return initializer ? collectionMember(initializer, seen) : false;
    }

    function checkWrite(node) {
      if (node.type === 'MemberExpression' && collectionMember(node.object)) {
        context.report({ node, messageId: 'write' });
      }
    }

    return {
      AssignmentExpression(node) { checkWrite(node.left); },
      UpdateExpression(node) { checkWrite(node.argument); },
      UnaryExpression(node) { if (node.operator === 'delete') checkWrite(node.argument); },
    };
  },
};
