import ts from 'typescript';
import { callName, hasTrailingExemption, nameOf, sourcePath } from './source-ast.mjs';

const mover = { message: 'movement', owners: ['src/domain/units/low-level-move.commands.ts', 'src/domain/units/movement.commands.ts'] };
const war = { message: 'war', owners: ['src/domain/diplomacy/diplomacy-war.commands.ts', 'src/domain/minor-civs/minor-civ-actions.commands.ts', 'src/domain/minor-civs/minor-civ-coalition.queries.ts'] };
const restrictedCalls = new Map([
  ['moveUnit', mover], ['moveUnitWithZoneOfControl', mover],
  ['declareWar', war], ['makePeace', war],
  ['signTreaty', { message: 'treaty', owners: ['src/domain/diplomacy/diplomacy-treaties.commands.ts', 'src/engine/setup/scenario-steps/diplomacy-step.ts'] }],
  ['resolveStrategicStrike', { message: 'strike', owners: ['src/systems/strategic-strike-system.ts', 'src/systems/strategic-launch-execution-system.ts'] }],
  ['recordBeastSlain', { message: 'slay', owners: ['src/systems/beast-system.ts', 'src/systems/combat-reward-system.ts'] }],
]);
const actionGatePaths = new Set([
  'src/domain/combat/attack-targeting.queries.ts', 'src/domain/combat/city-bombardment.commands.ts', 'src/systems/city-interaction.ts',
  'src/systems/city-capture-system.ts', 'src/application/controllers/player-combat-actions.ts', 'src/systems/pirate-actions.ts',
]);
const turnFlow = 'src/application/controllers/turn-flow-controller.ts';
const unpublishedOwners = new Set([
  'src/application/game-session.ts', 'src/application/controllers/campaign-entry-controller.ts', turnFlow, 'src/application/cross-cutting-helpers.ts',
  'src/application/bootstrap.ts',
]);
const arrayMutators = new Set(['push', 'splice', 'pop', 'shift', 'unshift', 'sort', 'reverse', 'fill', 'copyWithin']);

// In-place writes skip the subscribers described in docs/superpowers/specs/2026-08-15-gamesession-state-mutation-audit-design.md.
function sessionStateMember(node) {
  switch (node?.type) {
    case 'MemberExpression': return callName(node.object) === 'getState' || sessionStateMember(node.object);
    case 'TSNonNullExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'ChainExpression': return sessionStateMember(node.expression);
    default: return false;
  }
}

function unitCollection(node) {
  const label = nameOf(node);
  return typeof label === 'string' && /units$/i.test(label);
}

function isUnitFilterRebuild(node) {
  const filtered = node.arguments[0];
  if (nameOf(node.callee.object) !== 'Object' || !['filter', 'flatMap'].includes(callName(filtered))) return false;
  const entries = filtered.callee.object;
  return callName(entries) === 'entries' && nameOf(entries.callee.object) === 'Object' && unitCollection(entries.arguments[0]);
}

export const sourceTransitions = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      session: 'Publish session state through session.commit, session.update, or session.batch.',
      removedSession: 'setStateWithoutRefresh was removed. Use the GameSession publication API.',
      unpublished: 'Publish through GameSession. Only the owners of a named reason can adopt unpublished state.',
      movement: 'Route movement through resolveUnitMoveIntent and executeValidatedUnitMove.',
      actionGate: 'Use canSpendUnitAction so the executor honours an unspent Seize grant.',
      war: 'Use declareMajorWar or makeMajorPeace to preserve bilateral war state.',
      treaty: 'Use commitTreatyAgreement to keep treaty state bilateral.',
      strike: 'Use executeStrategicLaunch to apply the strategic strike consequences.',
      slay: 'Use applyCombatOutcomeToState to apply the beast-slay consequences.',
      removal: 'Use removeUnits or removeUnitsFromSlice to maintain the unit-removal cascade.',
      publication: 'Publish through GameSession. The solo end-turn exception must push the renderer before AI movement replay and the HUD afterward.',
    },
  },
  create(context) {
    const path = sourcePath(context);
    const { sourceCode } = context;
    const { program, esTreeNodeToTSNodeMap } = sourceCode.parserServices;
    const checker = program.getTypeChecker();
    const allowSessionWrite = path === 'src/application/game-session.ts' || path === 'src/application/ports.ts';
    const allowRemoval = path === 'src/domain/units/unit-removal.commands.ts' || path.startsWith('src/adapters/storage/') || path.startsWith('src/engine/persistence/');
    const inController = path.startsWith('src/application/controllers/');
    const pushes = { renderer: [], hud: [], replay: [] };
    const report = (node, messageId) => context.report({ node, messageId });

    function checkCallOwner(node, name) {
      let entry = restrictedCalls.get(name);
      if (!entry && node.callee.type === 'Identifier') {
        const symbol = checker.getSymbolAtLocation(esTreeNodeToTSNodeMap.get(node.callee));
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) entry = restrictedCalls.get(checker.getAliasedSymbol(symbol).name);
      }
      if (!entry || entry.owners.includes(path)) return;
      if (entry === mover && hasTrailingExemption(node, sourceCode, 'movement-contract-exempt')) return;
      report(node, entry.message);
    }

    function checkSessionWrite(target) {
      if (!allowSessionWrite && sessionStateMember(target)) report(target, 'session');
    }

    function checkPublication(node, name) {
      if (!inController) return;
      if (name === 'replayAIMoves' && node.parent.type === 'AwaitExpression') pushes.replay.push(node.parent.parent);
      if (node.parent.type !== 'ExpressionStatement') return;
      if ((name === 'setRenderView' || name === 'setGameState') && nameOf(node.callee.object) === 'renderLoop') pushes.renderer.push(node.parent);
      if (name === 'updateHUD' || name === 'update' && nameOf(node.callee.object) === 'hud') pushes.hud.push(node.parent);
    }

    return {
      Identifier(node) {
        if (node.name === 'setStateWithoutRefresh') report(node, 'removedSession');
      },
      MemberExpression(node) {
        if (node.computed && nameOf(node) === 'setStateWithoutRefresh') report(node, 'removedSession');
        if (!actionGatePaths.has(path) || nameOf(node) !== 'hasActed') return;
        if (node.parent.type === 'AssignmentExpression' && node.parent.left === node && node.parent.operator === '=') return;
        if (!hasTrailingExemption(node, sourceCode, 'seize-grant-gate-exempt')) report(node, 'actionGate');
      },
      AssignmentExpression(node) { checkSessionWrite(node.left); },
      UpdateExpression(node) { checkSessionWrite(node.argument); },
      UnaryExpression(node) {
        if (node.operator !== 'delete') return;
        checkSessionWrite(node.argument);
        if (!allowRemoval && node.argument.type === 'MemberExpression' && node.argument.computed
          && unitCollection(node.argument.object)) report(node, 'removal');
      },
      VariableDeclarator(node) {
        if (!allowRemoval && node.id.type === 'ObjectPattern' && unitCollection(node.init)
          && node.id.properties.some(prop => prop.type === 'RestElement')
          && node.id.properties.some(prop => prop.type === 'Property' && prop.computed)) report(node, 'removal');
      },
      CallExpression(node) {
        const name = callName(node);
        if (arrayMutators.has(name)) checkSessionWrite(node.callee.object);
        if (name === 'adopt' && nameOf(node.callee.object) === 'unpublished' && !unpublishedOwners.has(path)) report(node, 'unpublished');
        if (name === 'fromEntries' && !allowRemoval && isUnitFilterRebuild(node)) report(node, 'removal');
        checkCallOwner(node, name);
        checkPublication(node, name);
      },
      'Program:exit'(node) {
        const { renderer, replay, hud } = pushes;
        if (path === turnFlow) {
          const ordered = renderer.length === 1 && hud.length === 1 && replay.some(step =>
            step.type === 'ExpressionStatement' && step.parent === renderer[0].parent && step.parent === hud[0].parent
            && renderer[0].range[0] < step.range[0] && step.range[0] < hud[0].range[0]);
          if (!ordered) report(renderer[0] ?? hud[0] ?? replay[0] ?? node, 'publication');
          return;
        }
        for (const push of [...renderer, ...hud]) report(push, 'publication');
      },
    };
  },
};
