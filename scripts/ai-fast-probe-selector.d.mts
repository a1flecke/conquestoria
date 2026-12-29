export const INVARIANTS_DIR: string;
export const PUZZLES_DIR: string;

export interface DiscoveredAIFastProbes {
  invariants: string[];
  puzzles: string[];
  all: string[];
}

export interface AffectedAIProbeSelection {
  mode: 'full' | 'affected';
  fallbackReason: string | null;
  satisfiesFullAiFastGate: boolean;
  partialSelection: boolean;
  changedFiles: string[];
  invariants: string[];
  puzzles: string[];
  selectedFiles: string[];
}

export interface SelectAffectedAIProbesOptions {
  root?: string;
  changedFiles?: readonly string[];
  forceFull?: boolean;
  order?: 'normal' | 'reverse';
}

export function discoverAIFastProbes(root?: string): DiscoveredAIFastProbes;
export function getChangedPathsFromGit(root?: string): string[];
export function computeWatchEnvironmentFingerprint(root?: string): string;
export function selectAffectedAIProbes(options?: SelectAffectedAIProbesOptions): AffectedAIProbeSelection;
