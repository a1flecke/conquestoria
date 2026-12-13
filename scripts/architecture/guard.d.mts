export interface GuardPaths {
  data: string[];
  signed: string[];
  baseline: { path: string; format: string }[];
}

export interface GuardCommit {
  sha: string;
  parents: number;
  files: string[];
  signature: string;
}

export interface BaselineEntry {
  rule: { name: string };
  from: string;
  to: string;
  cycle?: { name: string }[];
}

export declare const SIGNERS_PATH: string;
export declare const GUARD_PATHS_FILE: string;
export declare function parseGuardPaths(text: string): GuardPaths;
export declare function matchesPath(pattern: string, file: string): boolean;
export declare function commitProblems(commits: readonly GuardCommit[], guard: GuardPaths): string[];
export declare function violationSetProblems(path: string, prEntries: readonly BaselineEntry[], baseEntries: readonly BaselineEntry[]): string[];
export declare function symlinkProblems(root: string, relativePath: string): string[];
export declare function readCommits(prRepo: string, baseSha: string, headSha: string, signersFile: string): GuardCommit[];
export declare function mergeRefProblems(prRepo: string, baseSha: string, headSha: string): string[];
export declare function runGuard(options: { baseDir: string; prDir: string; baseSha: string; headSha: string }): string[];
