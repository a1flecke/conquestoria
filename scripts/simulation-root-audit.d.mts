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
