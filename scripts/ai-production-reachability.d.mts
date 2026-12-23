export const DESIGNATED_TEST_ONLY_AI_EXPORTS: Readonly<Record<string, string>>;
export function findUnreferencedAiExports(rootDir?: string): string[];
export function findAiReachabilityProblems(
  rootDir?: string,
  designated?: Readonly<Record<string, string>>,
): string[];
