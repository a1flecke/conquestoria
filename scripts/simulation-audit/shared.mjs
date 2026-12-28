import { relative, resolve } from 'node:path';
import ts from 'typescript';

export const CORE_MODEL_NAMES = new Set([
  'GameState',
  'WorkingState',
  'City',
  'Civilization',
  'GameMap',
  'HexTile',
  'Unit',
  'MinorCivState',
  'BarbarianCamp',
  'BarbarianCampPressure',
  'BeastLair',
  'BeastsState',
  'PirateFleet',
  'PirateState',
  'TradeRoute',
  'ActiveCrisis',
  'ActiveEventChain',
  'DiplomacyState',
  'EspionageCivState',
  'EspionageState',
  'WarRecord',
  'Treaty',
  'Embargo',
  'DefensiveLeague',
  'PendingDiplomaticRequest',
  'BorderConfrontation',
  'CrisisForce',
  'StampedeState',
  'RogueElephantHostState',
  'TribalVillage',
  'Religion',
  'CityFaith',
  'NotificationLogState',
  'IdCounters',
  'TerritoryFrontierState',
  'LegendaryWonderProject',
  'LegendaryWonderHistory',
  'GrandContestState',
  'ActiveWorldRace',
  'DominationIntelState',
  'LegacyVictoryState',
  'CommerceMarketState',
  'CommercePermissionsState',
  'MarketplaceState',
  'ReserveLedger',
  'LuxuryServiceState',
  'FreightProject',
  'FreightVoyageReceipt',
  'PendingHoardChoice',
  'PendingGeneralCandidateChoice',
  'TutorialState',
  'HotSeatConfig',
]);

export const DRAFT_TYPE_NAMES = new Set(['Draft', 'WorkingState']);

export function toPosix(filePath) {
  return filePath.replaceAll('\\', '/');
}

export function relPath(root, filePath) {
  return toPosix(relative(root, filePath));
}

export function areaOf(path) {
  if (path === 'src/main.ts') return 'root';
  if (path.startsWith('src/application/')) return 'controllers';
  if (path.startsWith('src/adapters/ui/')) return 'ui';
  if (path.startsWith('src/adapters/renderer/')) return 'renderer';
  if (path.startsWith('src/adapters/storage/')) return 'storage';
  if (path.startsWith('src/adapters/')) return 'adapters';
  if (path.startsWith('src/engine/turn/round-phases/')) return 'round-phases';
  if (path.startsWith('src/engine/turn/')) return 'turn-engine';
  if (path.startsWith('src/engine/ai/')) return 'ai';
  if (path.startsWith('src/engine/persistence/')) return 'persistence';
  if (path.startsWith('src/engine/')) return 'engine';
  if (path.startsWith('src/systems/')) return 'systems';
  if (path.startsWith('src/domain/')) return 'domain';
  if (path.startsWith('src/kernel/')) return 'kernel';
  if (path.startsWith('src/core/')) return 'core';
  return 'other';
}

export function unwrap(expression) {
  let node = expression;
  while (
    node
    && (ts.isParenthesizedExpression(node)
      || ts.isNonNullExpression(node)
      || ts.isAsExpression(node)
      || ts.isSatisfiesExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

export function isMember(expression) {
  return Boolean(
    expression && (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)),
  );
}

export function writeTarget(node) {
  if (
    ts.isBinaryExpression(node)
    && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
    && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return node.left;
  }
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return node.operand;
  }
  if (ts.isDeleteExpression(node)) return node.expression;
  return undefined;
}

export function callerName(node, source) {
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (!ts.isFunctionLike(owner)) continue;
    if (owner.name) return owner.name.getText(source);
    if (ts.isVariableDeclaration(owner.parent) && ts.isIdentifier(owner.parent.name)) {
      return owner.parent.name.getText(source);
    }
    if (ts.isPropertyAssignment(owner.parent) && owner.parent.name) {
      return owner.parent.name.getText(source);
    }
    const { line } = source.getLineAndCharacterOfPosition(owner.getStart(source));
    return `<anonymous@${line + 1}>`;
  }
  return '<module>';
}

export function enclosingFunction(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) return cur;
  }
  return undefined;
}

export function compactSnippet(text, maxLen = 140) {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

export function resolveStateModels(program, root) {
  const checker = program.getTypeChecker();
  const modelSymbols = new Map();
  const gameStateSymbols = new Set();

  const candidatePaths = [
    'src/core/types.ts',
    'src/core/working-state.ts',
    'src/core/pirate-state.ts',
    'src/core/autonomy-state.ts',
    'src/core/notification-log.ts',
    'src/domain/world/world.types.ts',
    'src/kernel/ids.ts',
  ];

  const addModuleExports = (sourceFile) => {
    const mod = sourceFile && checker.getSymbolAtLocation(sourceFile);
    if (!mod) return;
    for (const exported of checker.getExportsOfModule(mod)) {
      const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const name = CORE_MODEL_NAMES.has(exported.name)
        ? exported.name
        : CORE_MODEL_NAMES.has(target.name)
          ? target.name
          : undefined;
      if (!name) continue;
      modelSymbols.set(target, name);
      modelSymbols.set(exported, name);
      if (name === 'GameState' || name === 'WorkingState') {
        gameStateSymbols.add(target);
        gameStateSymbols.add(exported);
      }
    }
  };

  for (const candidate of candidatePaths) {
    const sf = program.getSourceFile(resolve(root, candidate));
    if (sf) addModuleExports(sf);
  }
  for (const sf of program.getSourceFiles()) {
    const rel = relPath(root, sf.fileName);
    if (rel.startsWith('src/core/types/')) addModuleExports(sf);
  }

  return { modelSymbols, gameStateSymbols };
}

export function findModelNameInType(checker, type, modelSymbols, depth = 0, seen = new Set()) {
  if (!type || depth > 3 || seen.has(type)) return undefined;
  seen.add(type);

  const direct = modelSymbols.get(type.aliasSymbol) ?? modelSymbols.get(type.getSymbol());
  if (direct) return direct;

  if (type.isUnionOrIntersection()) {
    const names = [];
    for (const part of type.types) {
      const found = findModelNameInType(checker, part, modelSymbols, depth + 1, seen);
      if (found && !names.includes(found)) names.push(found);
    }
    if (names.length > 0) return names.sort().join(' | ');
  }

  const aliasArgs = type.aliasTypeArguments;
  if (aliasArgs && aliasArgs.length > 0) {
    for (const arg of aliasArgs) {
      const found = findModelNameInType(checker, arg, modelSymbols, depth + 1, seen);
      if (found) return found;
    }
  }

  const typeArgs = checker.getTypeArguments(type);
  if (typeArgs && typeArgs.length > 0) {
    for (const arg of typeArgs) {
      const found = findModelNameInType(checker, arg, modelSymbols, depth + 1, seen);
      if (found) return found;
    }
  }

  const stringIndex = type.getStringIndexType();
  if (stringIndex) {
    const found = findModelNameInType(checker, stringIndex, modelSymbols, depth + 1, seen);
    if (found) return found;
  }

  return undefined;
}

export function isDirectModelType(type, modelSymbols) {
  if (!type) return undefined;
  const direct = modelSymbols.get(type.aliasSymbol) ?? modelSymbols.get(type.getSymbol());
  if (direct) return direct;
  if (type.isUnionOrIntersection()) {
    const found = [...new Set(type.types.map(t => modelSymbols.get(t.aliasSymbol) ?? modelSymbols.get(t.getSymbol())).filter(Boolean))];
    if (found.length > 0) return found.sort().join(' | ');
  }
  return undefined;
}

export function isGameStateType(type, gameStateSymbols) {
  if (!type) return false;
  if (gameStateSymbols.has(type.aliasSymbol) || gameStateSymbols.has(type.getSymbol())) return true;
  if (type.isUnionOrIntersection()) {
    return type.types.some(part => isGameStateType(part, gameStateSymbols));
  }
  const aliasName = type.aliasSymbol?.name;
  if (aliasName && (aliasName === 'Readonly' || aliasName === 'Draft' || aliasName === 'DeepReadonly')) {
    return (type.aliasTypeArguments ?? []).some(arg => isGameStateType(arg, gameStateSymbols));
  }
  return false;
}

export function isDraftAnnotatedType(type, typeNode) {
  if (typeNode) {
    const text = typeNode.getText();
    if (/\b(?:Draft|WorkingState)\b/.test(text)) return true;
  }
  if (!type) return false;
  const aliasName = type.aliasSymbol?.name ?? type.getSymbol()?.name;
  if (aliasName && DRAFT_TYPE_NAMES.has(aliasName)) return true;
  if (type.isUnionOrIntersection()) {
    return type.types.some(part => isDraftAnnotatedType(part));
  }
  return false;
}

export function classifyGameStateCarrier(checker, type, gameStateSymbols, depth = 0, seen = new Set()) {
  if (!type || depth > 2 || seen.has(type)) return undefined;
  seen.add(type);
  if (isGameStateType(type, gameStateSymbols)) return depth === 0 ? 'direct-param' : 'props-or-port';

  if (type.isUnionOrIntersection()) {
    for (const part of type.types) {
      const hit = classifyGameStateCarrier(checker, part, gameStateSymbols, depth, seen);
      if (hit) return hit;
    }
    return undefined;
  }

  for (const sig of type.getCallSignatures()) {
    if (isGameStateType(sig.getReturnType(), gameStateSymbols)) return 'props-or-port';
  }

  if (depth < 2 && (type.flags & ts.TypeFlags.Object)) {
    const symName = type.getSymbol()?.name;
    if (symName && ['Array', 'ReadonlyArray', 'Map', 'ReadonlyMap', 'Set', 'ReadonlySet', 'Promise', 'HTMLElement', 'CanvasRenderingContext2D'].includes(symName)) {
      return undefined;
    }
    const props = type.getProperties();
    if (props.length <= 40) {
      for (const prop of props) {
        const decl = prop.valueDeclaration ?? prop.declarations?.[0];
        if (!decl) continue;
        const propType = checker.getTypeOfSymbolAtLocation(prop, decl);
        if (classifyGameStateCarrier(checker, propType, gameStateSymbols, depth + 1, seen)) {
          return 'props-or-port';
        }
      }
    }
  }
  return undefined;
}

export function listProjectSrcFiles(program, root, filterFiles) {
  const allowed = filterFiles ? new Set(filterFiles.map(toPosix)) : undefined;
  const files = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const rel = relPath(root, sf.fileName);
    if (!rel.startsWith('src/')) continue;
    if (allowed && !allowed.has(rel)) continue;
    files.push({ sf, path: rel, area: areaOf(rel) });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

export function createRowCollector() {
  const rows = new Map();

  function add(row) {
    const key = `${row.category}|${row.path}|${row.line}|${row.column}|${row.symbol}`;
    const existing = rows.get(key);
    if (existing) {
      if (
        existing.disposition !== row.disposition
        && (existing.category === 'direct-write' || existing.category === 'mutator-call')
      ) {
        existing.disposition = 'unresolved';
        existing.reason = 'Multiple call paths supply different ownership dispositions at this site.';
      }
      return;
    }
    rows.set(key, row);
  }

  function addAtNode(source, path, area, node, fields) {
    const pos = node.getStart(source);
    const { line, character } = source.getLineAndCharacterOfPosition(pos);
    add({
      category: fields.category,
      area,
      path,
      line: line + 1,
      column: character + 1,
      symbol: fields.symbol,
      expression: compactSnippet(fields.expression ?? node.getText(source)),
      caller: fields.caller ?? callerName(node, source),
      disposition: fields.disposition,
      reason: fields.reason,
    });
  }

  function toSortedArray() {
    return [...rows.values()].sort((a, b) =>
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      || a.line - b.line
      || a.column - b.column
      || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0)
      || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0),
    );
  }

  return { add, addAtNode, toSortedArray };
}
