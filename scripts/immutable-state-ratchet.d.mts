import type { CompilerOptions, SourceFile } from 'typescript';

export interface ImmutableStateEntry {
  writable: number;
}
export type ImmutableStateCounts = Record<string, ImmutableStateEntry>;

export declare function measureWritableDetailed(entry?: string, rootType?: string, root?: string, options?: CompilerOptions): { files: ImmutableStateCounts; members: Record<string, string[]> };
export declare function measureWritable(entry?: string, rootType?: string, root?: string, options?: CompilerOptions): ImmutableStateCounts;
export declare function countDraftCasts(sourceFile: SourceFile): number;
export declare function findDraftCasts(root?: string): Record<string, number>;
export declare function ratchetProblems(current: ImmutableStateCounts, baseline: ImmutableStateCounts, previous?: ImmutableStateCounts): string[];
export declare const METHOD: number;
export declare function refreshBaseline(current: ImmutableStateCounts, baseline: ImmutableStateCounts, method?: number): { baseline: ImmutableStateCounts; refused: string[]; remeasured: boolean };
export declare function methodProblem(method: number): string | null;
