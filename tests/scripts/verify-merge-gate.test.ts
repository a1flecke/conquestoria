import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(process.cwd());
const VERIFY_GATE = resolve(REPO_ROOT, 'scripts/verify-merge-gate.mjs');

type JobResult = {
  result: string;
  outputs?: Record<string, string>;
};

type Needs = Record<string, JobResult>;

function successfulNeeds(desktopChanged = 'true'): Needs {
  return {
    'web-build': { result: 'success' },
    'test-suite-shard-a': { result: 'success' },
    'test-suite-shard-b': { result: 'success' },
    'test-suite-shard-c': { result: 'success' },
    'test-suite-shard-d': { result: 'success' },
    'test-suite-shard-corpus': { result: 'success' },
    hooks: { result: 'success' },
    'web-smoke': { result: 'success' },
    'security-analysis': { result: 'success' },
    'desktop-change-check': { result: 'success', outputs: { desktop_changed: desktopChanged } },
    'tauri-frontend-build': { result: 'success' },
    'tauri-macos-build': { result: desktopChanged === 'true' ? 'success' : 'skipped' },
    'pirate-audio-reproducibility': { result: 'success' },
  };
}

function runGate(
  needs: Needs,
  { eventName = 'pull_request', ref = 'refs/pull/1075/merge', desktopChanged, macosJob = '' }: {
    eventName?: string;
    ref?: string;
    desktopChanged?: string;
    macosJob?: string;
  } = {},
) {
  return spawnSync(process.execPath, [VERIFY_GATE], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      GATE_NEEDS_JSON: JSON.stringify(needs),
      GATE_EVENT_NAME: eventName,
      GATE_REF: ref,
      GATE_MACOS_JOB_JSON: macosJob,
      GATE_DESKTOP_CHANGED: desktopChanged ?? needs['desktop-change-check']?.outputs?.desktop_changed ?? '',
    },
  });
}

describe('#1075 merge gate', () => {
  it('accepts a complete successful PR whose desktop build is applicable', () => {
    const result = runGate(successfulNeeds());
    expect(result.status, result.stderr).toBe(0);
  });

  it.each(['failure', 'cancelled', 'timed_out', 'neutral', 'action_required', 'skipped'])(
    'rejects a mandatory %s result',
    status => {
      const needs = successfulNeeds();
      needs['test-suite-shard-a'] = { result: status };
      const result = runGate(needs);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('test-suite-shard-a');
      expect(result.stderr).toContain(status);
    },
  );

  it.each(['failure', 'cancelled', 'timed_out', 'neutral', 'action_required', 'skipped'])(
    'rejects a mandatory third shard with %s',
    status => {
      const needs = successfulNeeds();
      needs['test-suite-shard-c'] = { result: status };
      const result = runGate(needs);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('test-suite-shard-c');
      expect(result.stderr).toContain(status);
    },
  );

  it.each(['failure', 'cancelled', 'timed_out', 'neutral', 'action_required', 'skipped'])(
    'rejects a mandatory fourth shard with %s',
    status => {
      const needs = successfulNeeds();
      needs['test-suite-shard-d'] = { result: status };
      const result = runGate(needs);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('test-suite-shard-d');
      expect(result.stderr).toContain(status);
    },
  );

  it.each(['test-suite-shard-a', 'test-suite-shard-b', 'test-suite-shard-c', 'test-suite-shard-d',
    'hooks', 'web-smoke', 'security-analysis', 'pirate-audio-reproducibility', 'tauri-frontend-build'])(
    'rejects a skipped PR job relied on for deferred coverage: %s', job => {
      const needs = successfulNeeds();
      needs[job] = { result: 'skipped' };
      const result = runGate(needs);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(job);
    },
  );

  it.each(['failure', 'cancelled', 'skipped', 'missing'])('rejects a %s campaign shard', status => {
    const needs = successfulNeeds();
    const job = 'test-suite-shard-corpus';
    if (status === 'missing') delete needs[job];
    else needs[job] = { result: status };
    const result = runGate(needs);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(job);
  });

  it('rejects a missing mandatory child', () => {
    const needs = successfulNeeds();
    delete needs.hooks;
    const result = runGate(needs);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('hooks');
    expect(result.stderr).toContain('missing');
  });

  it('allows a skipped macOS job only when a PR has no desktop changes', () => {
    const result = runGate(successfulNeeds('false'), { desktopChanged: 'false' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects a skipped macOS job when desktop changes require it', () => {
    const needs = successfulNeeds('true');
    needs['tauri-macos-build'] = { result: 'skipped' };
    const result = runGate(needs);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('tauri-macos-build');
  });

  describe('when GitHub has no macOS machine', () => {
    // What GitHub sent for run 51089052135, whose macOS job waited 15 minutes and was never picked up: `needs` said
    // `abandoned`, a result its documentation does not list, while the job's own record said `cancelled`.
    const NEVER_PICKED_UP = ['abandoned', 'cancelled'];
    const NO_MACHINE = JSON.stringify({ conclusion: 'cancelled', runner_id: 0, steps: 0 });
    const withMacos = (result: string): Needs => ({ ...successfulNeeds('true'), 'tauri-macos-build': { result } });

    it.each(NEVER_PICKED_UP.flatMap(needsResult => [
      ['pull_request', needsResult, 'refs/pull/1075/merge'],
      ['push', needsResult, 'refs/heads/main'],
    ]))('accepts a %s whose macOS build is %s, and says how to check it on a Mac', (eventName, needsResult, ref) => {
      const result = runGate(withMacos(needsResult), { eventName, ref, macosJob: NO_MACHINE });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('::warning title=macOS build not run::');
      expect(result.stdout).toContain('yarn tauri:build:mac-app');
    });

    it.each([
      ['a machine picked it up', { conclusion: 'cancelled', runner_id: 1001, steps: 0 }],
      ['it was cancelled partway through', { conclusion: 'cancelled', runner_id: 1001, steps: 7 }],
      ['a newer push cancelled the run', { conclusion: 'cancelled', runner_id: null, steps: 0 }],
      ['the record disagrees that it was cancelled', { conclusion: 'failure', runner_id: 0, steps: 0 }],
    ])('still rejects a cancelled build when %s', (_reason, job) => {
      for (const needsResult of NEVER_PICKED_UP) {
        const result = runGate(withMacos(needsResult), { macosJob: JSON.stringify(job) });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`tauri-macos-build: expected success, received ${needsResult}`);
      }
    });

    it.each(['', 'not json', 'null', '[]'])('rejects a cancelled build when the job record is unreadable: %j', macosJob => {
      for (const needsResult of NEVER_PICKED_UP) {
        const result = runGate(withMacos(needsResult), { macosJob });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('tauri-macos-build');
      }
    });

    it.each(['failure', 'timed_out', 'skipped'])('never excuses a %s macOS build', status => {
      const result = runGate(withMacos(status), { macosJob: NO_MACHINE });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(status);
    });

    it('excuses only the macOS build', () => {
      const result = runGate({ ...withMacos('cancelled'), hooks: { result: 'abandoned' } }, { macosJob: NO_MACHINE });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('hooks');
      expect(result.stderr).not.toContain('tauri-macos-build');
    });
  });

  it('allows a skipped macOS job on a push to main with no desktop changes', () => {
    const result = runGate(successfulNeeds('false'), {
      eventName: 'push',
      ref: 'refs/heads/main',
      desktopChanged: 'false',
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects a skipped macOS job on a push to main when desktop changes require it', () => {
    const needs = successfulNeeds('true');
    needs['tauri-macos-build'] = { result: 'skipped' };
    const result = runGate(needs, {
      eventName: 'push',
      ref: 'refs/heads/main',
      desktopChanged: 'true',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('tauri-macos-build');
  });

  it('allows the pirate-audio job to skip outside pull requests', () => {
    const needs = successfulNeeds('false');
    needs['pirate-audio-reproducibility'] = { result: 'skipped' };
    const result = runGate(needs, {
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/codex/issue-1075-ci-merge-gate',
      desktopChanged: 'false',
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects a skipped pirate-audio job on a pull request', () => {
    const needs = successfulNeeds();
    needs['pirate-audio-reproducibility'] = { result: 'skipped' };
    const result = runGate(needs);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('pirate-audio-reproducibility');
  });
});
