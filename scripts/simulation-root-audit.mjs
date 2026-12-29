import { execFileSync } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { scanDeterminismAndDomain } from './simulation-audit/determinism-and-domain.mjs';
import { scanPrivilegedReads } from './simulation-audit/privileged-reads.mjs';
import {
  createRowCollector,
  listProjectSrcFiles,
  resolveStateModels,
  toPosix,
} from './simulation-audit/shared.mjs';
import { scanOutOfCoreWrites } from './simulation-audit/write-inventory.mjs';

const ROOTS = [
  'src/main.ts',
  'src/application/bootstrap.ts',
  'src/engine/turn/turn-manager.ts',
  'src/engine/turn/round-phases/index.ts',
];
const STATE_MODELS = new Set(['GameState', 'City', 'Civilization', 'GameMap', 'HexTile', 'Unit']);

function writeTarget(node) {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
    return node.left;
  }
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
    return node.operand;
  }
  if (ts.isDeleteExpression(node)) return node.expression;
}

function unwrap(expression) {
  while (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

function isMember(expression) {
  return ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression);
}

function owningModel(checker, target, modelSymbols) {
  for (let member = unwrap(target); isMember(member); member = unwrap(member.expression)) {
    const receiverType = checker.getTypeAtLocation(member.expression);
    const alternatives = receiverType.isUnionOrIntersection() ? receiverType.types : [receiverType];
    const models = [...new Set(alternatives.map(type => modelSymbols.get(type.getSymbol())).filter(Boolean))];
    if (models.length > 0) return models.sort().join(' | ');
  }
}

function callerName(node, source) {
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (!ts.isFunctionLike(owner)) continue;
    if (owner.name) return owner.name.getText(source);
    if (ts.isVariableDeclaration(owner.parent)) return owner.parent.name.getText(source);
    const { line } = source.getLineAndCharacterOfPosition(owner.getStart(source));
    return `<anonymous@${line + 1}>`;
  }
  return '<module>';
}

export function inventoryRootWrites(program, root, paths = ROOTS) {
  const checker = program.getTypeChecker();
  const types = program.getSourceFile(resolve(root, 'src/core/types.ts'));
  const module = types && checker.getSymbolAtLocation(types);
  if (!module) throw new Error('Missing src/core/types.ts in the audit program');
  const modelSymbols = new Map();
  for (const exported of checker.getExportsOfModule(module)) {
    if (!STATE_MODELS.has(exported.name)) continue;
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    modelSymbols.set(symbol, exported.name);
  }

  const rows = [];
  const roots = paths.toSorted().map(path => {
    const source = program.getSourceFile(resolve(root, path));
    if (!source) throw new Error(`Missing audit root ${path}`);
    const initialCount = rows.length;
    const visit = node => {
      const target = writeTarget(node);
      const symbol = target && owningModel(checker, target, modelSymbols);
      if (symbol) {
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
        rows.push({
          category: 'direct-write', path, line: line + 1, column: character + 1, symbol,
          expression: node.getText(source), caller: callerName(node, source), disposition: 'needs-ownership-trace',
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    const lines = source.text.length === 0 ? 0 : source.text.replace(/\r?\n$/, '').split(/\r?\n/).length;
    return { path, lines, directWrites: rows.length - initialCount };
  });
  return { roots, rows };
}

const PUBLISHED = 'published-state-write';
const OWNED = 'owned-draft-write';
const REPLACEMENT = 'replacement-state-creation';
const UNRESOLVED = 'unresolved';
const MUTATORS = new Set([
  'add', 'assign', 'clear', 'copyWithin', 'delete', 'defineProperties', 'defineProperty',
  'fill', 'pop', 'push', 'reverse', 'set', 'shift', 'sort', 'splice', 'unshift',
]);

// Scope and ownership facts established by tracing the live wiring. The checker resolves
// references within these functions and supplies arguments at the selected helper calls.
const DOWNSTREAM = [
  {
    path: 'src/systems/beast-system.ts', caller: 'applyHoardChoice',
    inputs: { state: [UNRESOLVED, 'Reward callback supplies session state; beast-rewards supplies round working state.'] },
    locals: { next: [OWNED, 'Every assignment to next installs a fresh top-level reward state.', true] },
  },
  {
    path: 'src/systems/great-general-system.ts', caller: 'spawnGeneralForCiv',
    inputs: { state: [PUBLISHED, 'bootstrap.ts passes session.getState() in the general choice callback.'] },
  },
  { path: 'src/domain/units/unit-creation.commands.ts', caller: 'createUnit', freshReturn: ['Unit', 'Creates the new unit before its insertion.'] },
  { path: 'src/domain/cities/tech-completion.commands.ts', caller: 'applyResearchGain' },
  {
    path: 'src/domain/cities/tech-completion.commands.ts', caller: 'settleCompletedTech',
    dynamic: { 'bus?.emit': 'The human hoard callback passes the live bus; its tech event subscribers vary at runtime.' },
  },
  {
    path: 'src/domain/cities/tech-completion.commands.ts', caller: 'applyResearchCompletionConsequences',
    locals: { nextState: [UNRESOLVED, 'Holds either the input state or the gene-therapy replacement.'] },
    dynamic: { 'bus?.emit': 'Live tech consequence event subscribers vary at runtime.' },
  },
  { path: 'src/domain/research/research.commands.ts', caller: 'applyResearchBonus' },
  { path: 'src/domain/research/research.commands.ts', caller: 'processResearch' },
  {
    path: 'src/domain/research/research.commands.ts', caller: 'sanitizeResearchQueue',
    locals: { valid: [OWNED, 'Fresh array returned to processResearch; its tail becomes the replacement queue.'] },
  },
  {
    path: 'src/domain/cities/tech-completion.commands.ts', caller: 'chargeUnitsOnGeneTherapyResearch',
    locals: { units: [OWNED, 'units ??= { ...state.units } allocates the table before writing a slot.'] },
  },
  {
    path: 'src/engine/turn/round-phases/beast-rewards.ts', caller: 'runBeastRewards',
    inputs: { state: [UNRESOLVED, 'Working state from earlier ROUND_PHASES may share records with the published input.'] },
    locals: {
      newState: [UNRESOLVED, 'Starts as the preceding phase result and may be replaced by a hoard choice.'],
      grossGoldByCiv: [OWNED, 'Destructured from the fresh createRoundPhaseContext accumulator.'],
    },
  },
  {
    path: 'src/engine/turn/completed-round-orchestrator.ts', caller: 'runPhases',
    dynamic: {
      'phases.improvements': 'runCampaignRound binds processImprovementTurns; writes outside the selected world path are open.',
      'phases.majors': 'runCampaignRound binds processNonHumanMajorRound; writes outside the selected world path are open.',
      'phases.postprocess': 'runCampaignRound supplies warning and league transitions; downstream writes are open.',
    },
  },
  {
    path: 'src/engine/turn/turn-manager.ts', caller: 'processTurn',
    dynamic: { 'phase.run': 'ROUND_PHASES binds beastRewardsPhase.run to runBeastRewards; other handlers are open.' },
  },
  {
    path: 'src/application/bootstrap.ts', caller: 'maybeShowPendingHoardChoice',
    dynamic: { 'bus.emit': 'The registered beast presentation handler reaches notification delivery; other live subscribers are open.' },
  },
  {
    path: 'src/application/notification-delivery.ts', caller: 'deliver',
    locals: {
      state: [PUBLISHED, 'NotificationCenter receives session.getState from the game session controller.'],
      logged: [OWNED, 'withNotification allocates the logged state before optional hot-seat queuing.', true],
    },
  },
  {
    path: 'src/core/notification-log.ts', caller: 'withNotification',
    locals: { list: [OWNED, 'Fresh spread array installed in the replacement notificationLog.'] },
  },
  { path: 'src/engine/turn/hotseat-events.ts', caller: 'withCollectedEvent' },
  {
    path: 'src/application/controllers/turn-flow-controller.ts', caller: 'presentSoloRound',
    dynamic: { 'result.events.commitTo': 'Replays the round buffer to runtime subscribers after adoption.' },
  },
  {
    path: 'src/application/game-session.ts', caller: 'publish',
    dynamic: { listener: 'publish iterates the live subscriber set with the installed session state.' },
  },
];

function findFunction(source, name) {
  const matches = [];
  function visit(node) {
    if (ts.isFunctionLike(node) && node.body) {
      const declaredName = node.name ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined);
      if (declaredName?.getText(source) === name) matches.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (matches.length !== 1) throw new Error(`Expected one audit scope ${name} in ${source.fileName}, found ${matches.length}`);
  return matches[0];
}

function mutationReceiver(node, signature) {
  const target = writeTarget(node);
  if (target && isMember(unwrap(target))) return ['direct-write', unwrap(target).expression];
  if (!ts.isCallExpression(node) || !signature || !ts.isPropertyAccessExpression(node.expression)) return [];
  const library = signature.getSourceFile();
  if (!library.hasNoDefaultLib || !MUTATORS.has(node.expression.name.text)) return [];
  const owner = signature.parent.name?.getText(library);
  if (owner === 'ObjectConstructor') return ['mutator-call', node.arguments[0]];
  if (['Array', 'Map', 'Set', 'WeakMap', 'WeakSet'].includes(owner)) {
    return ['mutator-call', node.expression.expression];
  }
  return [];
}

function memberOrigin(origin) {
  if (!origin?.shallow) return origin;
  return { ...origin, disposition: UNRESOLVED, reason: 'A shallow copy may retain the original nested reference.' };
}

function resolveOrigin(checker, root, origins, expression) {
  if (!expression) return;
  const node = unwrap(expression);
  if (isMember(node)) return memberOrigin(resolveOrigin(checker, root, origins, node.expression));
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return resolveOrigin(checker, root, origins, node.expression);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    const left = resolveOrigin(checker, root, origins, node.left);
    if (left) return { ...left, disposition: UNRESOLVED, reason: 'Nullish fallback can select a different allocation.' };
  }
  if (ts.isCallExpression(node)) {
    const declaration = checker.getResolvedSignature(node)?.declaration;
    if (!declaration) return;
    const path = relative(root, declaration.getSourceFile().fileName);
    const name = declaration.name?.getText();
    if (path === 'src/kernel/record-entry.ts' && name === 'requireIndex') {
      return memberOrigin(resolveOrigin(checker, root, origins, node.arguments[0]));
    }
    if (path === 'src/kernel/immutability.ts' && name === 'draftOf') {
      const original = resolveOrigin(checker, root, origins, node.arguments[0]);
      if (original) return {
        symbol: node.arguments[0].getText(), disposition: OWNED, reason: 'draftOf deep-clones its argument.',
      };
    }
    return;
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (!ts.isSpreadAssignment(property)) continue;
      const original = resolveOrigin(checker, root, origins, property.expression);
      if (original) return { ...original, disposition: OWNED, shallow: true, reason: 'Object spread allocates a fresh outer record.' };
    }
    return;
  }
  if (!ts.isIdentifier(node)) return;
  const symbol = checker.getSymbolAtLocation(node);
  if (origins.has(symbol)) return origins.get(symbol);
  const declaration = symbol?.valueDeclaration;
  if (!declaration || declaration.getSourceFile() !== node.getSourceFile() || declaration.getStart() >= node.getStart()) return;
  if (ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
    return resolveOrigin(checker, root, origins, declaration.initializer);
  }
  if (ts.isBindingElement(declaration) && !declaration.dotDotDotToken) {
    const patternOwner = declaration.parent.parent;
    if (ts.isVariableDeclaration(patternOwner) && patternOwner.parent.flags & ts.NodeFlags.Const) {
      return memberOrigin(resolveOrigin(checker, root, origins, patternOwner.initializer));
    }
  }
}

/** A call-sensitive walk of reviewed scopes. Rows are keyed by source position, including when a helper is revisited. */
export function inventoryDownstreamWrites(program, root, scopes = DOWNSTREAM) {
  const checker = program.getTypeChecker();
  const functions = new Map(scopes.map(scope => {
    const source = program.getSourceFile(resolve(root, scope.path));
    if (!source) throw new Error(`Missing audit source ${scope.path}`);
    return [findFunction(source, scope.caller), scope];
  }));
  const rows = new Map();
  const visited = new Map();
  function scan(fn, args = []) {
    const scope = functions.get(fn);
    const source = fn.getSourceFile();
    const inputs = fn.parameters.map((param, index) => {
      const name = param.name.getText(source);
      const fact = scope.inputs?.[name];
      return fact ? { disposition: fact[0], reason: fact[1], symbol: name } : args[index];
    });
    const context = JSON.stringify(inputs.map(input => input && [input.disposition, input.shallow]));
    if (visited.get(fn)?.has(context)) return;
    if (!visited.has(fn)) visited.set(fn, new Set());
    visited.get(fn).add(context);
    const origins = new Map();
    fn.parameters.forEach((param, index) => {
      if (inputs[index]) origins.set(checker.getSymbolAtLocation(param.name), inputs[index]);
    });
    function seedLocals(node) {
      if ((ts.isVariableDeclaration(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) {
        const fact = scope.locals?.[node.name.text];
        if (fact) origins.set(checker.getSymbolAtLocation(node.name), {
          disposition: fact[0], reason: fact[1], shallow: fact[2], symbol: node.name.text,
        });
      }
      ts.forEachChild(node, seedLocals);
    }
    if (scope.locals) seedLocals(fn.body);
    const originOf = expr => resolveOrigin(checker, root, origins, expr);
    const seenDynamic = new Set();
    function add(node, category, symbol, disposition, reason) {
      const position = node.getStart(source);
      const { line, character } = source.getLineAndCharacterOfPosition(position);
      const key = `${scope.path}:${position}:${category}`;
      const previous = rows.get(key);
      if (previous && previous.disposition !== disposition) {
        previous.disposition = UNRESOLVED;
        previous.reason = 'Audited call paths supply different ownership at this site.';
        return;
      }
      if (!previous) rows.set(key, {
        category, path: scope.path, line: line + 1, column: character + 1, symbol,
        expression: node.getText(source), caller: scope.caller, disposition, reason,
      });
    }
    function visit(node) {
      const call = ts.isCallExpression(node);
      const signature = call ? checker.getResolvedSignature(node)?.declaration : undefined;
      const [category, receiver] = mutationReceiver(node, signature);
      const origin = originOf(receiver);
      if (origin) {
        const type = checker.getTypeAtLocation(receiver);
        const symbol = type.aliasSymbol?.name ?? type.getSymbol()?.name;
        add(node, category, symbol && symbol !== '__type' ? symbol : origin.symbol, origin.disposition, origin.reason);
      }
      if (ts.isObjectLiteralExpression(node)) {
        const copy = originOf(node);
        // Nested fields in a replacement literal are part of the outer expression.
        let enclosed = false;
        for (let parent = node.parent; parent && parent !== fn; parent = parent.parent) {
          if (ts.isFunctionLike(parent)) break;
          if (ts.isObjectLiteralExpression(parent) && originOf(parent)) {
            enclosed = true;
            break;
          }
        }
        if (copy && !enclosed) add(node, 'replacement', copy.symbol, REPLACEMENT, copy.reason);
        else if (scope.freshReturn && ts.isReturnStatement(node.parent) && node.parent.parent === fn.body) {
          add(node, 'replacement', scope.freshReturn[0], REPLACEMENT, scope.freshReturn[1]);
        }
      }
      if (call) {
        const callee = node.expression.getText(source);
        if (Object.hasOwn(scope.dynamic ?? {}, callee)) {
          seenDynamic.add(callee);
          add(node, 'dynamic-call', callee, UNRESOLVED, scope.dynamic[callee]);
        }
        if (functions.has(signature)) {
          const forwarded = node.arguments.map(arg => {
            const origin = originOf(arg);
            if (origin) return { ...origin, reason: `${scope.caller} passes ${arg.getText(source)}. ${origin.reason}` };
          });
          if (forwarded.some(Boolean)) scan(signature, forwarded);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(fn.body);
    for (const edge of Object.keys(scope.dynamic ?? {})) {
      if (!seenDynamic.has(edge)) throw new Error(`Missing audited call ${scope.caller}: ${edge}`);
    }
  }
  for (const [fn, scope] of functions) {
    if (scope.inputs || scope.locals || scope.dynamic) scan(fn);
  }
  return [...rows.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1
    : a.line - b.line || a.column - b.column);
}

function summarizeRows(rows) {
  const byCategory = {};
  const byDisposition = {};
  const byArea = {};
  for (const row of rows) {
    byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
    byDisposition[row.disposition] = (byDisposition[row.disposition] ?? 0) + 1;
    byArea[row.area] = (byArea[row.area] ?? 0) + 1;
  }
  const sortKeys = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return {
    totalRows: rows.length,
    byCategory: sortKeys(byCategory),
    byDisposition: sortKeys(byDisposition),
    byArea: sortKeys(byArea),
  };
}

export function inventoryBaselineAudit(program, root, options = {}) {
  const rootPaths = options.roots ?? ROOTS;
  const rootResult = rootPaths.length > 0 ? inventoryRootWrites(program, root, rootPaths) : { roots: [], rows: [] };
  const { modelSymbols, gameStateSymbols } = resolveStateModels(program, root);
  const files = listProjectSrcFiles(program, root, options.files);
  const collector = createRowCollector();

  scanOutOfCoreWrites(program, files, modelSymbols, collector);
  scanPrivilegedReads(program, files, modelSymbols, gameStateSymbols, collector);
  scanDeterminismAndDomain(program, files, modelSymbols, gameStateSymbols, collector);

  const rows = collector.toSortedArray();
  return {
    version: 3,
    revision: options.revision ?? 'unversioned',
    roots: rootResult.roots,
    summary: summarizeRows(rows),
    rows,
  };
}

function main(root, argv = []) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--untracked-files=all', '--', 'src', 'tsconfig.json', 'yarn.lock')) {
    throw new Error('Audit requires clean source and compiler inputs so its revision identifies the measured code');
  }
  const configPath = resolve(root, 'tsconfig.json');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath);
  if (parsed.errors.length) throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0].messageText, '\n'));
  const srcFiles = parsed.fileNames
    .filter(file => toPosix(relative(root, file)).startsWith('src/'))
    .sort();
  const program = ts.createProgram(srcFiles, parsed.options);
  const revision = git('rev-parse', 'HEAD');
  const report = inventoryBaselineAudit(program, root, { revision });
  if (argv.includes('--summary')) {
    const { rows: _rows, ...meta } = report;
    process.stdout.write(`${JSON.stringify(meta, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main(resolve(dirname(scriptPath), '..'), process.argv.slice(2));
}
