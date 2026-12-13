import type { ModuleMatcher, ModuleRule } from './module-rules.mjs';

export type CompiledSelector = {
  path?: string | string[];
  pathNot?: string[];
  circular?: boolean;
  viaOnly?: { path: string[] };
};

export interface CompiledModuleRule {
  name: string;
  comment: string;
  severity: 'error';
  from: CompiledSelector;
  to: CompiledSelector;
}

export interface SourceEdge {
  from: string;
  to: string;
}

export declare const MODULE_RULE_KINDS: readonly ModuleRule['kind'][];
export declare function patternsOf(matcher: ModuleMatcher): string[];
export declare function globToPath(glob: string): string;
export declare function matchesGlob(glob: string, file: string): boolean;
export declare function matchesAny(matcher: ModuleMatcher, file: string): boolean;
export declare function compileModuleRule(rule: ModuleRule): CompiledModuleRule;
export declare function moduleRuleShapeProblems(rules: readonly ModuleRule[], reservedNames?: readonly string[]): string[];
export declare function moduleRuleRotProblems(rules: readonly ModuleRule[], files: readonly string[], edges: readonly SourceEdge[]): string[];
