export const noUnseededRandom = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { random: 'Use a seeded RNG from the owning gameplay system instead of Math.random.' },
  },
  create(context) {
    const { program, esTreeNodeToTSNodeMap } = context.sourceCode.parserServices;
    const checker = program.getTypeChecker();
    return {
      'CallExpression > MemberExpression.callee'(node) {
        const property = node.computed ? node.property.value : node.property.name;
        if (property !== 'random') return;
        const object = esTreeNodeToTSNodeMap.get(node.object);
        const type = checker.getTypeAtLocation(object);
        const symbol = type.getSymbol();
        if (symbol?.name === 'Math' && symbol.declarations?.some(declaration => program.isSourceFileDefaultLibrary(declaration.getSourceFile()))) {
          context.report({ node, messageId: 'random' });
        }
      },
    };
  },
};
