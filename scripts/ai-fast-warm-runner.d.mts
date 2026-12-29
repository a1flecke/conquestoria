import type { AffectedAIProbeSelection } from './ai-fast-probe-selector.mjs';

export const DEFAULT_IDLE_TTL_MS: number;
export const MAX_IDLE_TTL_MS: number;
export const DEFAULT_MAX_RUNS: number;

export interface WarmStatePaths {
  dir: string;
  socketPath: string;
  statePath: string;
}

export interface WarmRunnerStatus {
  pid: number;
  root: string;
  startedAt: number;
  lastActivityAt: number;
  uptimeMs: number;
  startupMs: number;
  teardownMs: number;
  runsCompleted: number;
  maxRuns: number;
  idleTtlMs: number;
  closed: boolean;
  envFingerprint: string;
}

export interface WarmProbeFileOutcome {
  file: string;
  ok: boolean;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}

export interface WarmProbeRunResult {
  ok: boolean;
  usedWarmWorker: boolean;
  fallbackTriggered: boolean;
  fallbackReason: string | null;
  reusedPriorPass?: boolean;
  worktreeRoot?: string;
  startupMs?: number;
  runMs?: number;
  teardownMs?: number;
  runsCompleted?: number;
  maxRuns?: number;
  idleTtlMs?: number;
  envFingerprint?: string;
  invalidatedFiles?: string[];
  selection?: AffectedAIProbeSelection;
  executedFiles?: WarmProbeFileOutcome[];
  caseCounts?: {
    passed: number;
    failed: number;
    skipped: number;
    total: number;
  };
  unhandledErrors?: string[];
  partialSelection?: boolean;
  satisfiesFullAiFastGate: boolean;
}

export interface WarmAIProbeSession {
  root: string;
  startedAt: number;
  startupMs: number;
  idleTtlMs: number;
  maxRuns: number;
  envFingerprint: string;
  isClosed(): boolean;
  getStatus(): WarmRunnerStatus;
  runSelection(options?: {
    changedFiles?: readonly string[];
    forceFull?: boolean;
    order?: 'normal' | 'reverse';
    allowFullInWarmWorker?: boolean;
    ignoreHeavyLock?: boolean;
    invalidateFiles?: readonly string[];
  }): Promise<WarmProbeRunResult>;
  close(reason?: string): Promise<{ closed: boolean; reason: string; teardownMs: number }>;
}

export function warmStatePaths(root?: string): WarmStatePaths;
export function hasActiveHeavyVerification(root?: string): boolean;
export function createWarmAIProbeSession(options?: {
  root?: string;
  idleTtlMs?: number;
  maxRuns?: number;
}): Promise<WarmAIProbeSession>;
