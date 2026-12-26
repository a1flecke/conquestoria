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
