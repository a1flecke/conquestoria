export interface FileSizeBaseline {
  threshold: number;
  growthAllowance: number;
  shrinkAllowance: number;
  files: Record<string, number>;
}

export declare const LARGE_FILE_LINES: number;
export declare const GROWTH_ALLOWANCE: number;
export declare const SHRINK_ALLOWANCE: number;
export declare function countLines(text: string): number;
export declare function measureSourceFiles(root?: string): Record<string, number>;
export declare function baselineFor(sizes: Record<string, number>): FileSizeBaseline;
export declare function ratchetProblems(sizes: Record<string, number>, baseline: Partial<FileSizeBaseline>): string[];
