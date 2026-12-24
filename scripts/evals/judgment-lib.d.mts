export declare const EVALS: string[];
export declare const VERDICTS: string[];

export interface JudgmentItem {
  id: string;
  eval: string;
  base?: string;
  patch?: string;
  requirement?: string;
  entity?: string;
  wiredFacts?: string;
  candidateDescription?: string;
  screen?: string;
  imagePath?: string;
}

export interface JudgmentLabel {
  id: string;
  verdict: string;
  rationale: string;
}

export interface JudgeAnswer {
  id: string;
  verdict: string;
}

export interface JudgmentScore {
  total: number;
  truePositive: number;
  falsePositive: number;
  trueNegative: number;
  falseNegative: number;
  precision: number | null;
  recall: number;
  falsePositiveRate: number;
  accuracy: number;
}

export declare function percent(numerator: number, denominator: number): number;
export declare function scoreAnswers(labels: JudgmentLabel[], answers: JudgeAnswer[]): JudgmentScore;
export declare function parseJudgeOutput(stdout: string): { verdict: string; reason: string } | null;
export declare function validateDataset(items: unknown, labels: unknown): string[];
export declare function judgeInput(item: JudgmentItem): {
  id: string;
  eval: string;
  requirement?: string;
  patch?: string;
  entity?: string;
  wiredFacts?: string;
  candidateDescription?: string;
  screen?: string;
  imagePath?: string;
};
export declare const JUDGE_INSTRUCTIONS: Record<string, string>;
export declare function judgePrompt(input: {
  eval: string;
  requirement?: string;
  patch?: string;
  entity?: string;
  wiredFacts?: string;
  candidateDescription?: string;
  screen?: string;
  imagePath?: string;
}): string;
export declare function requirementFromBody(body: string): string;
export declare function countDiffLines(patch: string): number;
