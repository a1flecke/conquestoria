import type { Program } from 'typescript';

interface DirectWrite {
  category: 'direct-write';
  path: string;
  line: number;
  column: number;
  symbol: string;
  expression: string;
  caller: string;
  disposition: 'needs-ownership-trace';
}

export declare function inventoryRootWrites(program: Program, root: string, paths?: string[]): {
  roots: { path: string; lines: number; directWrites: number }[];
  rows: DirectWrite[];
};

type Ownership = 'published-state-write' | 'owned-draft-write' | 'unresolved';
type OwnershipFact = readonly [disposition: Ownership, reason: string, shallow?: boolean];

interface DownstreamScope {
  path: string;
  caller: string;
  inputs?: Record<string, OwnershipFact>;
  locals?: Record<string, OwnershipFact>;
  dynamic?: Record<string, string>;
  freshReturn?: readonly [symbol: string, reason: string];
}

interface DownstreamWrite extends Omit<DirectWrite, 'category' | 'disposition'> {
  category: 'direct-write' | 'mutator-call' | 'replacement' | 'dynamic-call';
  disposition: Ownership | 'replacement-state-creation';
  reason: string;
}

export declare function inventoryDownstreamWrites(
  program: Program,
  root: string,
  scopes?: readonly DownstreamScope[],
): DownstreamWrite[];

export type AuditArea =
  | 'root'
  | 'controllers'
  | 'ui'
  | 'renderer'
  | 'storage'
  | 'adapters'
  | 'round-phases'
  | 'turn-engine'
  | 'ai'
  | 'persistence'
  | 'engine'
  | 'systems'
  | 'domain'
  | 'kernel'
  | 'core'
  | 'other';

export type BaselineAuditCategory =
  | 'direct-write'
  | 'mutator-call'
  | 'replacement'
  | 'dynamic-call'
  | 'raw-state-receiver'
  | 'privileged-read'
  | 'rng-factory'
  | 'rng-draw'
  | 'rng-preview'
  | 'unsorted-traversal'
  | 'save-codec'
  | 'modifier-factor'
  | 'spatial-loop'
  | 'unit-creation'
  | 'ownership-transfer'
  | 'spawn-search';

export interface BaselineAuditRow {
  category: BaselineAuditCategory;
  area: AuditArea;
  path: string;
  line: number;
  column: number;
  symbol: string;
  expression: string;
  caller: string;
  disposition: string;
  reason: string;
}

export interface BaselineAuditSummary {
  totalRows: number;
  byCategory: Record<string, number>;
  byDisposition: Record<string, number>;
  byArea: Record<string, number>;
}

export interface BaselineAuditReport {
  version: 3;
  revision: string;
  roots: { path: string; lines: number; directWrites: number }[];
  summary: BaselineAuditSummary;
  rows: BaselineAuditRow[];
}

export interface BaselineAuditOptions {
  revision?: string;
  roots?: string[];
  files?: string[];
}

export declare function inventoryBaselineAudit(
  program: Program,
  root: string,
  options?: BaselineAuditOptions,
): BaselineAuditReport;
