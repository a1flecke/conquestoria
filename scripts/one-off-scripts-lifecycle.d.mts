export interface ClassifiedIssueScript {
  readonly consumer: string;
  readonly reason: string;
}

export declare const ISSUE_SCOPED_SCRIPT_PATTERN: RegExp;
export declare const CLASSIFIED_ISSUE_SCRIPTS: Readonly<Record<string, ClassifiedIssueScript>>;

export declare function listIssueScopedScripts(root?: string): string[];
export declare function findOneOffScriptProblems(
  foundScripts: readonly string[],
  classified?: Readonly<Record<string, ClassifiedIssueScript>>,
  root?: string,
): string[];
