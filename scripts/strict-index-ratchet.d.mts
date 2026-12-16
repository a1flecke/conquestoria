import type { SourceFile } from 'typescript';

export interface StrictIndexEntry {
  diagnostics: number;
  suppressions: number;
  sites?: string[];
}
export type StrictIndexCounts = Record<string, StrictIndexEntry>;

export declare function countSuppressions(sourceFile: SourceFile): number;
export declare function measureStrictIndexDetailed(project?: string, root?: string): { files: StrictIndexCounts; messages: Record<string, string[]> };
export declare function measureStrictIndex(project?: string, root?: string): StrictIndexCounts;
export declare function ratchetProblems(current: StrictIndexCounts, baseline: StrictIndexCounts, previous?: StrictIndexCounts): string[];
export declare function refreshBaseline(current: StrictIndexCounts, baseline: StrictIndexCounts): { baseline: StrictIndexCounts; refused: string[] };
