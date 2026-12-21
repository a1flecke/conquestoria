import type { ICruiseOptions, ICruiseResult } from 'dependency-cruiser';

export interface RuleSelector {
  path?: string | string[];
  pathNot?: string | string[];
}

export interface ForbiddenRule {
  name: string;
  comment?: string;
  from: RuleSelector;
  to: RuleSelector & Record<string, unknown>;
}

export interface ViolationLike {
  rule: { name: string; severity: string };
  from: string;
  to: string;
  cycle?: { name: string }[];
}

export type LoadedCruiseOptions = Omit<ICruiseOptions, 'ruleSet' | 'tsConfig'> & {
  ruleSet: { forbidden: ForbiddenRule[] };
  tsConfig: { fileName: string };
};

export declare const ROOT: string;
export declare const CONFIG_PATH: string;
export declare const BASELINE_PATH: string;
export declare function listSourceFiles(directory?: string): string[];
export declare function layerAssignmentProblems(files: readonly string[]): string[];
export declare function loadCruiseOptions(): Promise<LoadedCruiseOptions>;
export declare function cruiseSource(options?: LoadedCruiseOptions): Promise<ICruiseResult>;
export declare function sourceEdges(result: ICruiseResult): { from: string; to: string }[];
export declare function baselineProblems(
  violations: readonly ViolationLike[],
  baseline: readonly ViolationLike[],
  rules?: readonly { name: string; comment?: string }[],
): string[];
export declare function unusedSelectorProblems(rules: readonly ForbiddenRule[], files: readonly string[]): string[];
export declare function emptyAdapterGroups(files: readonly string[]): string[];
export declare function readBaseline(): ICruiseResult['summary']['violations'];
export declare function prunedBaseline<T extends ViolationLike>(violations: readonly ViolationLike[], baseline: readonly T[]): T[];
export declare function newViolationProblems(
  violations: readonly ViolationLike[],
  baseline: readonly ViolationLike[],
  rules?: readonly { name: string; comment?: string }[],
): string[];
export declare function staleBaselineProblems(violations: readonly ViolationLike[], baseline: readonly ViolationLike[]): string[];
export interface ArchitectureProblems {
  shape: string[];
  layers: string[];
  newViolations: string[];
  rot: string[];
  emptyGroups: string[];
  unusedSelectors: string[];
  staleBaseline: string[];
}
export declare function collectArchitectureProblems(): Promise<ArchitectureProblems>;
export declare function architectureProblems(parts: ArchitectureProblems, options: { guard: boolean }): string[];
export declare function checkArchitecture(options?: { guard?: boolean }): Promise<string[]>;
