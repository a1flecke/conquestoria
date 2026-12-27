import type { SourceEdge } from '../../architecture/module-rule-compiler.mjs';

export interface BacklogImport extends SourceEdge {
  cut: string;
}

export interface ContextMap {
  sharedState: string;
  contexts: { name: string; holds: string; dependsOn: string[]; files: string[] }[];
  leaving: { to: string; files: string[] }[];
  backlog: { from: string; to: string; imports: BacklogImport[] }[];
}

export interface ContextPair {
  from: string;
  to: string;
  imports: SourceEdge[];
}

export interface ContextGraphReport {
  imports: number;
  pairs: number;
  twoWay: ContextPair[];
  upward: ContextPair[];
  contexts: { name: string; files: number; dependsOn: number; usedBy: number }[];
  drift: string[];
}

export declare const CONTEXT_MAP_PATH: string;
export declare const CUTS: readonly string[];
export declare function readContextMap(): ContextMap;
export declare function contextMapShapeProblems(map: ContextMap): string[];
export declare function collapseToContexts(map: ContextMap, edges: readonly SourceEdge[]): ContextPair[];
export declare function contextGraphReport(map: ContextMap, domainFiles: readonly string[], edges: readonly SourceEdge[]): ContextGraphReport;
