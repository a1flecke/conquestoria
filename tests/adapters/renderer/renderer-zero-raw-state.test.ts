import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../../..');
const RENDERER_DIR = join(REPO_ROOT, 'src/adapters/renderer');

/**
 * Canonical raw gameplay/state types that MUST NOT appear anywhere inside
 * `src/adapters/renderer/**` (#2472 / M3.5) — not by direct import, type alias,
 * inferred parameter/return type, or cached property/field.
 */
const FORBIDDEN_TYPE_NAMES = new Set([
  'GameState',
  'VisibilityMap',
  'GameMap',
  'City',
  'Unit',
]);

interface ForbiddenTypeViolation {
  readonly file: string;
  readonly line: number;
  readonly symbolName: string;
  readonly context: string;
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

function isForbiddenDeclarationFile(fileName: string): boolean {
  const normalized = fileName.replace(/\\/g, '/');
  if (normalized.includes('/node_modules/')) return false;
  return (
    normalized.includes('/src/core/types')
    || normalized.includes('/src/domain/visibility/')
    || normalized.includes('/src/domain/world/')
    || normalized.includes('/src/domain/cities/')
    || normalized.includes('/src/domain/units/')
  );
}

function symbolForbiddenName(symbol: ts.Symbol | undefined): string | null {
  if (!symbol) return null;
  const name = symbol.getName();
  if (!FORBIDDEN_TYPE_NAMES.has(name)) return null;
  const declarations = symbol.getDeclarations() ?? [];
  for (const decl of declarations) {
    if (isForbiddenDeclarationFile(decl.getSourceFile().fileName)) {
      return name;
    }
  }
  return null;
}

function findForbiddenInType(
  checker: ts.TypeChecker,
  type: ts.Type,
  visited = new Set<ts.Type>(),
  depth = 0,
): string | null {
  if (depth > 5 || visited.has(type)) return null;
  visited.add(type);

  const direct = symbolForbiddenName(type.aliasSymbol) ?? symbolForbiddenName(type.getSymbol());
  if (direct) return direct;

  if (type.isUnionOrIntersection()) {
    for (const part of type.types) {
      const hit = findForbiddenInType(checker, part, visited, depth + 1);
      if (hit) return hit;
    }
  }

  if (type.aliasTypeArguments) {
    for (const arg of type.aliasTypeArguments) {
      const hit = findForbiddenInType(checker, arg, visited, depth + 1);
      if (hit) return hit;
    }
  }

  const typeRef = type as ts.TypeReference;
  if (typeRef.target && typeRef.target !== type) {
    const targetHit = findForbiddenInType(checker, typeRef.target, visited, depth + 1);
    if (targetHit) return targetHit;
  }
  const typeArgs = checker.getTypeArguments(typeRef);
  for (const arg of typeArgs) {
    const hit = findForbiddenInType(checker, arg, visited, depth + 1);
    if (hit) return hit;
  }

  const indexStringType = type.getStringIndexType();
  if (indexStringType) {
    const hit = findForbiddenInType(checker, indexStringType, visited, depth + 1);
    if (hit) return hit;
  }
  const indexNumberType = type.getNumberIndexType();
  if (indexNumberType) {
    const hit = findForbiddenInType(checker, indexNumberType, visited, depth + 1);
    if (hit) return hit;
  }

  if (depth < 2 && (type.flags & ts.TypeFlags.Object) !== 0) {
    const sym = type.getSymbol();
    const decls = sym?.getDeclarations() ?? [];
    const isDomOrLib = decls.some(d => d.getSourceFile().fileName.includes('/node_modules/'));
    if (!isDomOrLib) {
      for (const prop of type.getProperties()) {
        const propDecl = prop.valueDeclaration ?? prop.declarations?.[0];
        if (!propDecl) continue;
        const propType = checker.getTypeOfSymbolAtLocation(prop, propDecl);
        const hit = findForbiddenInType(checker, propType, visited, depth + 1);
        if (hit) return hit;
      }
    }
  }

  return null;
}

function scanRendererFilesForForbiddenTypes(
  program: ts.Program,
  targetFiles: readonly string[],
  rootDir: string,
): ForbiddenTypeViolation[] {
  const checker = program.getTypeChecker();
  const violations: ForbiddenTypeViolation[] = [];
  const seen = new Set<string>();

  const record = (sourceFile: ts.SourceFile, node: ts.Node, symbolName: string, context: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const relPath = relative(rootDir, sourceFile.fileName).replace(/\\/g, '/');
    const dedupeKey = `${relPath}:${line + 1}:${symbolName}:${context}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    violations.push({ file: relPath, line: line + 1, symbolName, context });
  };

  for (const filePath of targetFiles) {
    const sourceFile = program.getSourceFile(filePath);
    if (!sourceFile) {
      throw new Error(`Renderer source file missing from TypeScript program: ${filePath}`);
    }

    const visit = (node: ts.Node): void => {
      if (ts.isImportSpecifier(node)) {
        const localSym = checker.getSymbolAtLocation(node.name);
        const resolved = localSym && (localSym.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(localSym)
          : localSym;
        const hit = symbolForbiddenName(resolved);
        if (hit) record(sourceFile, node, hit, 'import');
      }

      if (ts.isTypeReferenceNode(node)) {
        const hit = findForbiddenInType(checker, checker.getTypeFromTypeNode(node));
        if (hit) record(sourceFile, node, hit, 'type-reference');
      }

      if (ts.isTypeAliasDeclaration(node)) {
        const hit = findForbiddenInType(checker, checker.getTypeAtLocation(node));
        if (hit) record(sourceFile, node, hit, `type-alias:${node.name.text}`);
      }

      if (
        ts.isFunctionDeclaration(node)
        || ts.isMethodDeclaration(node)
        || ts.isArrowFunction(node)
        || ts.isFunctionExpression(node)
        || ts.isConstructorDeclaration(node)
        || ts.isGetAccessorDeclaration(node)
        || ts.isSetAccessorDeclaration(node)
      ) {
        const sig = checker.getSignatureFromDeclaration(node);
        if (sig) {
          for (const param of sig.getParameters()) {
            const paramDecl = param.valueDeclaration ?? param.declarations?.[0] ?? node;
            const paramType = checker.getTypeOfSymbolAtLocation(param, paramDecl);
            const hit = findForbiddenInType(checker, paramType);
            if (hit) record(sourceFile, paramDecl, hit, `parameter:${param.getName()}`);
          }
          const returnHit = findForbiddenInType(checker, sig.getReturnType());
          if (returnHit) record(sourceFile, node, returnHit, 'return-type');
        }
      }

      if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isVariableDeclaration(node)) {
        const propType = checker.getTypeAtLocation(node);
        const hit = findForbiddenInType(checker, propType);
        if (hit) {
          const label = ts.isIdentifier(node.name) ? node.name.text : node.name.getText(sourceFile);
          record(sourceFile, node, hit, `member:${label}`);
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return violations;
}

function loadRepoProgram(rootNames: readonly string[]): ts.Program {
  const configPath = join(REPO_ROOT, 'tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, REPO_ROOT);
  return ts.createProgram({
    rootNames,
    options: { ...parsed.options, noEmit: true, incremental: false },
  });
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runSyntheticCheck(rendererCode: string, helperCode?: string): ForbiddenTypeViolation[] {
  const root = mkdtempSync(join(tmpdir(), 'renderer-zero-raw-state-'));
  tempDirs.push(root);
  mkdirSync(join(root, 'src/core'), { recursive: true });
  mkdirSync(join(root, 'src/domain/visibility'), { recursive: true });
  mkdirSync(join(root, 'src/application'), { recursive: true });
  mkdirSync(join(root, 'src/adapters/renderer'), { recursive: true });

  writeFileSync(join(root, 'src/core/types.ts'), `
    export interface Unit { readonly id: string; readonly owner: string }
    export interface City { readonly id: string; readonly owner: string }
    export interface GameMap { readonly width: number; readonly height: number }
    export interface GameState {
      readonly turn: number;
      readonly map: GameMap;
      readonly units: Record<string, Unit>;
      readonly cities: Record<string, City>;
    }
  `);
  writeFileSync(join(root, 'src/domain/visibility/visibility.types.ts'), `
    export interface VisibilityMap { readonly tiles: Record<string, 'visible' | 'fog' | 'unexplored'> }
  `);
  const helperFile = join(root, 'src/application/source.ts');
  writeFileSync(helperFile, helperCode ?? `
    import type { GameState, Unit } from '../core/types';
    import type { VisibilityMap } from '../domain/visibility/visibility.types';
    export type OpaqueWorld = GameState;
    export declare function readRawState(): GameState;
    export declare function readRawUnit(): Unit;
    export declare function readVisibility(): VisibilityMap;
  `);
  const rendererFile = join(root, 'src/adapters/renderer/sample.ts');
  writeFileSync(rendererFile, rendererCode);

  const program = ts.createProgram([rendererFile, helperFile], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts'],
    types: [],
  });
  return scanRendererFilesForForbiddenTypes(program, [rendererFile], root);
}

describe('renderer zero raw GameState guardrail (#2472 / M3.5)', () => {
  it('enforces zero GameState, VisibilityMap, GameMap, City, or Unit types across src/adapters/renderer/**', () => {
    const rendererFiles = collectTsFiles(RENDERER_DIR);
    expect(rendererFiles.length).toBeGreaterThan(20);

    const program = loadRepoProgram(rendererFiles);
    const violations = scanRendererFilesForForbiddenTypes(program, rendererFiles, REPO_ROOT);
    expect(violations).toEqual([]);
  }, 30_000);

  it('negative self-test: catches a direct GameState import and parameter', () => {
    const violations = runSyntheticCheck(`
      import type { GameState } from '../../core/types';
      export function paint(state: GameState): number {
        return state.turn;
      }
    `);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'import')).toBe(true);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'parameter:state')).toBe(true);
  });

  it('negative self-test: catches a type alias indirection to GameState', () => {
    const violations = runSyntheticCheck(`
      import type { OpaqueWorld } from '../../application/source';
      type HiddenAlias = OpaqueWorld;
      export function draw(world: HiddenAlias): number {
        return world.turn;
      }
    `);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'type-alias:HiddenAlias')).toBe(true);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'parameter:world')).toBe(true);
  });

  it('negative self-test: catches an inferred return type and inferred variable carrying raw Unit/GameState', () => {
    const violations = runSyntheticCheck(`
      import { readRawState, readRawUnit } from '../../application/source';
      export function sneakyReturn() {
        const snapshot = readRawState();
        return { snapshot, unit: readRawUnit() };
      }
    `);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'member:snapshot')).toBe(true);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'return-type')).toBe(true);
  });

  it('negative self-test: catches a cached class field holding raw VisibilityMap or GameState', () => {
    const violations = runSyntheticCheck(`
      import { readRawState, readVisibility } from '../../application/source';
      export class LeakyRenderer {
        private cachedState = readRawState();
        private cachedVis = readVisibility();
        turn(): number {
          return this.cachedState.turn + Object.keys(this.cachedVis.tiles).length;
        }
      }
    `);
    expect(violations.some(v => v.symbolName === 'GameState' && v.context === 'member:cachedState')).toBe(true);
    expect(violations.some(v => v.symbolName === 'VisibilityMap' && v.context === 'member:cachedVis')).toBe(true);
  });
});
