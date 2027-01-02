import { nameOf, someNode, sourcePath } from './source-ast.mjs';
import ts from 'typescript';

const cityOrderOwners = new Set([
  'src/domain/civs/capital.queries.ts', 'src/systems/city-capture-system.ts', 'src/systems/city-founding-system.ts',
  'src/domain/civs/city-ownership.queries.ts',
]);
const rosterOwners = new Set(['src/engine/turn/turn-manager.ts', 'src/systems/civilization-elimination-system.ts']);
const sharedRosterPaths = /^src\/(?:engine\/turn\/round-phases|engine\/persistence|storage|testing)\/|^src\/engine\/setup\/scenario(?:-steps\/|[^/]*\.ts$)/;
const researchOwners = /^src\/(?:domain\/research\/research\.commands\.ts$|engine\/persistence\/(?:save-migrations\.ts$|research-cost-migration-v[^/]*\.ts$|migrations\/steps\/))/;
const cityAndCatalogPaths = /^src\/(?:systems\/city-|domain\/(?:cities|production)\/)/;
const diplomacyActions = 'src/domain/diplomacy/diplomacy-actions.rules.ts';
const diplomacyPaths = new Set([
  diplomacyActions, 'src/domain/diplomacy/diplomacy-vassal.rules.ts', 'src/domain/diplomacy/diplomacy.commands.ts',
  'src/engine/ai/ai-diplomacy.ts', 'src/engine/ai/ai-diplomacy-turn.ts', 'src/adapters/ui/diplomacy-panel.ts',
]);

export const sourceOwnership = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      firstCity: 'Cycle available cities instead of using cities[0].',
      cityCount: 'Use getOwnedCityCount to determine city ownership.',
      unitCount: 'Use getOwnedUnitCount or getOwnedUnits to determine unit ownership.',
      player: 'Use state.currentPlayer for player ownership checks.',
      research: 'Use applyResearchBonus or processResearch for research-progress changes.',
      catalog: 'Import the spy classifier from @/domain/roster rather than the espionage runtime.',
      observer: 'Consume observer-safe presentation data instead of importing domination or victory authority.',
      victory: 'Use canonical domination sovereignty facts for victory liveness.',
      worldAge: 'Use the acting civilization’s era for diplomacy eligibility.',
      diplomacyContext: 'Require a DiplomacyActionContext for diplomacy action eligibility.',
    },
  },
  create(context) {
    const path = sourcePath(context);
    const { sourceCode } = context;
    const { program, esTreeNodeToTSNodeMap } = sourceCode.parserServices;
    const checker = program.getTypeChecker();
    const rosterOwner = rosterOwners.has(path) || sharedRosterPaths.test(path);
    const ownsResearch = researchOwners.test(path);
    const report = (node, messageId) => context.report({ node, messageId });

    function isWorldAge(node) {
      const object = esTreeNodeToTSNodeMap.get(node.object);
      const property = checker.getTypeAtLocation(object).getProperty('era');
      return property?.declarations?.some(declaration => ts.isInterfaceDeclaration(declaration.parent)
        && declaration.parent.name.text === 'GameState' && declaration.getSourceFile().fileName.endsWith('/src/core/types.ts'));
    }

    const authoritativeVictorySymbols = new Set([
      'getDominationActorFact', 'buildDominationActorFacts', 'getDominationProgress',
      'checkDominationVictory', 'getDominationResolutionBlocker',
      'finalizeDominationVictory', 'finalizeScienceVictory', 'finalizeLegacyVictory', 'evaluateVictory',
    ]);

    function checkImport(node) {
      if (!node.source || typeof node.source.value !== 'string') return;
      const spec = node.source.value;
      const module = spec.split('/').at(-1).replace(/\.[cm]?tsx?$/, '');
      if (cityAndCatalogPaths.test(path) && module.startsWith('espionage-')) report(node, 'catalog');
      if (path.startsWith('src/adapters/ui/') || path.startsWith('src/application/notification-routes/') || path.startsWith('src/engine/ai/')) {
        if (module === 'domination-sovereignty.queries' || module === 'victory.queries'
          || module === 'domination-sovereignty' || module === 'victory-system') report(node, 'observer');
        else if (spec === '@/domain/victory' && Array.isArray(node.specifiers)
          && node.specifiers.some(s => authoritativeVictorySymbols.has(s.imported?.name ?? s.local?.name))) report(node, 'observer');
      }
    }

    return {
      ImportDeclaration: checkImport,
      ExportNamedDeclaration: checkImport,
      ExportAllDeclaration: checkImport,
      ImportExpression: checkImport,
      MemberExpression(node) {
        const collection = node.object.type === 'MemberExpression' ? nameOf(node.object) : undefined;
        const key = nameOf(node);
        if (collection === 'cities' && (key === 0 || key === '0')
          && !path.startsWith('src/engine/ai/') && path !== 'src/domain/governance/faction.turn.ts') report(node, 'firstCity');
        if (!rosterOwner && key === 'length') {
          if (collection === 'cities' && !cityOrderOwners.has(path)) report(node, 'cityCount');
          if (collection === 'units' && path !== 'src/domain/civs/unit-ownership.queries.ts'
            && nameOf(node.object.object) !== 'snapshot') report(node, 'unitCount');
        }
        if (path === 'src/domain/victory/victory.queries.ts' && (key === 'cities' || key === 'units')
          && nameOf(node.object.object) === 'civilizations') report(node, 'victory');
        if (key === 'era' && diplomacyPaths.has(path) && isWorldAge(node)) report(node, 'worldAge');
      },
      FunctionDeclaration(node) {
        if (path !== diplomacyActions || node.id?.name !== 'getAvailableActions') return;
        const parameter = node.params[2];
        const type = parameter?.typeAnnotation?.typeAnnotation;
        if (parameter?.optional || type?.type !== 'TSTypeReference' || nameOf(type.typeName) !== 'DiplomacyActionContext') {
          report(parameter ?? node.id, 'diplomacyContext');
        }
      },
      BinaryExpression(node) {
        if (!['===', '!==', '==', '!='].includes(node.operator)) return;
        if ([node.left, node.right].some(operand => operand.type === 'Literal' && operand.value === 'player')) report(node, 'player');
      },
      AssignmentExpression(node) {
        if (!ownsResearch && nameOf(node.left) === 'researchProgress') report(node, 'research');
      },
      UpdateExpression(node) {
        if (!ownsResearch && nameOf(node.argument) === 'researchProgress') report(node, 'research');
      },
      'ObjectExpression > Property'(node) {
        if (ownsResearch || nameOf(node.key) !== 'researchProgress') return;
        const value = node.value;
        if (value.type === 'Literal' && value.value === 0 || value.type === 'BinaryExpression'
          && someNode(value, sourceCode, expression => nameOf(expression) === 'researchProgress')) report(node, 'research');
      },
    };
  },
};
