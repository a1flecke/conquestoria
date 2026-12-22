#!/usr/bin/env node

import { SHARDS } from './verification-shards.mjs';

const REQUIRED_JOBS = [
  'web-build',
  ...SHARDS,
  'hooks',
  'web-smoke',
  'security-analysis',
  'desktop-change-check',
  'tauri-frontend-build',
];

function readNeeds() {
  try {
    const needs = JSON.parse(process.env.GATE_NEEDS_JSON ?? '');
    if (!needs || typeof needs !== 'object' || Array.isArray(needs)) {
      throw new Error('must be an object');
    }
    return needs;
  } catch (error) {
    console.error(`merge-gate rejected: invalid GATE_NEEDS_JSON (${error.message})`);
    process.exit(2);
  }
}

function resultOf(needs, jobId, failures) {
  const result = needs[jobId]?.result;
  if (typeof result !== 'string' || result.length === 0) {
    failures.push(`${jobId}: missing result`);
    return null;
  }
  return result;
}

function requireSuccess(needs, jobId, failures) {
  const result = resultOf(needs, jobId, failures);
  if (result !== null && result !== 'success') {
    failures.push(`${jobId}: expected success, received ${result}`);
  }
}

/**
 * True when GitHub never found a macOS machine: the job was cancelled with no runner and no step run, so it says
 * nothing about the code. An unreadable record, or a build that a machine picked up, is not excused.
 */
function macosMachineWasUnavailable() {
  try {
    const job = JSON.parse(process.env.GATE_MACOS_JOB_JSON ?? '');
    return job?.conclusion === 'cancelled' && job.runner_id === 0 && job.steps === 0;
  } catch {
    return false;
  }
}

const needs = readNeeds();
const eventName = process.env.GATE_EVENT_NAME ?? '';
const desktopChanged = process.env.GATE_DESKTOP_CHANGED ?? '';
const failures = [];

for (const jobId of REQUIRED_JOBS) requireSuccess(needs, jobId, failures);

if (desktopChanged !== 'true' && desktopChanged !== 'false') {
  failures.push(`desktop-change-check: invalid desktop_changed output ${JSON.stringify(desktopChanged)}`);
}

const macosResult = resultOf(needs, 'tauri-macos-build', failures);
const macosRequired = desktopChanged === 'true';
// GitHub reports a job no machine picked up as `abandoned` here (run 51089052135), though its documented results are
// only success, failure, cancelled and skipped. The job's own record decides, whichever of the two arrives.
const macosUnavailable = ['abandoned', 'cancelled'].includes(macosResult) && macosMachineWasUnavailable();
if (macosUnavailable) {
  console.log(
    '::warning title=macOS build not run::GitHub had no macOS machine, so the desktop app was not built here. '
    + 'Before relying on the desktop app, build it on a Mac: yarn tauri:build:mac-app && yarn tauri:check:mac-artifacts',
  );
} else if (macosResult !== null && macosResult !== 'success' && !(macosResult === 'skipped' && !macosRequired)) {
  failures.push(
    `tauri-macos-build: expected ${macosRequired ? 'success' : 'success or skipped'}, received ${macosResult}`,
  );
}

const pirateResult = resultOf(needs, 'pirate-audio-reproducibility', failures);
if (pirateResult !== null && pirateResult !== 'success' && !(pirateResult === 'skipped' && eventName !== 'pull_request')) {
  failures.push(
    `pirate-audio-reproducibility: expected ${eventName === 'pull_request' ? 'success' : 'success or skipped'}, received ${pirateResult}`,
  );
}

if (failures.length > 0) {
  console.error(`merge-gate rejected:\n${failures.map(failure => `- ${failure}`).join('\n')}`);
  process.exit(1);
}

console.log(`merge-gate accepted all required child results${macosUnavailable ? ' (macOS build not run)' : ''}`);
