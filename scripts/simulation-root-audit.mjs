import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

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

function main(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--untracked-files=all', '--', 'src', 'tsconfig.json', 'yarn.lock')) {
    throw new Error('Audit requires clean source and compiler inputs so its revision identifies the measured code');
  }
  const configPath = resolve(root, 'tsconfig.json');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  const { options, errors } = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath);
  if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'));
  const entries = [...ROOTS, 'src/core/types.ts'].map(path => resolve(root, path));
  const program = ts.createProgram(entries, options);
  const revision = git('rev-parse', 'HEAD');
  process.stdout.write(`${JSON.stringify({ version: 1, revision, ...inventoryRootWrites(program, root) }, null, 2)}\n`);
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) main(resolve(dirname(scriptPath), '..'));
