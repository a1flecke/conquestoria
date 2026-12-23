export declare const BUG_CLASSES: string[];

export interface FileChange {
  status: string;
  path: string;
}

export interface FixCandidate {
  testFiles: string[];
  srcFiles: string[];
}

export interface BugReplayCase {
  id: string;
  bugClass: string;
  fixSha: string;
  fixSubject: string;
  introSha: string;
  introSubject: string;
  task: string;
  testFiles: string[];
  srcFiles: string[];
}

export interface RunRecord {
  id: string;
  bugClass: string;
  passed: boolean;
  wallMs?: number;
  tokens?: number;
  agentError?: boolean;
}

export interface ClassSummary {
  total: number;
  passed: number;
  passRate: number;
}

export interface RunSummary {
  total: number;
  passed: number;
  passRate: number;
  agentErrors: number;
  meanTokens: number | null;
  meanWallMs: number;
  byClass: Record<string, ClassSummary>;
}

export interface SummaryComparison {
  passRate: number | null;
  meanTokens: number | null;
  meanWallMs: number | null;
  byClass: Record<string, number | null>;
}

export declare function classifyFix(input: { subject?: string; body?: string }): string;
export declare function parseNameStatus(text: string): FileChange[];
export declare function isTestFile(path: string): boolean;
export declare function isSourceFile(path: string): boolean;
export declare function candidateFromFix(input: { subject: string; files: FileChange[]; changedLines: number }): FixCandidate | null;
export declare function dominantCommit(porcelain: string): { sha: string; count: number } | null;
export declare function oldRangesFromDiff(diff: string): Array<[number, number]>;
export declare function slugify(text: string): string;
export declare function caseId(fixSha: string, subject: string): string;
export declare function validateCases(cases: unknown): string[];
export declare function sortCases<T extends { bugClass: string; id: string }>(cases: T[]): T[];
export declare function stratify<T extends { bugClass: string; id: string }>(cases: T[], limit: number): T[];
export declare function taskPrompt(entry: { task: string }): string;
export declare function percent(numerator: number, denominator: number): number;
export declare function summarize(records: RunRecord[]): RunSummary;
export declare function compareSummaries(a: RunSummary, b: RunSummary): SummaryComparison;
