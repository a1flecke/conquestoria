import { fixtureValue } from '../helpers/fixture-value';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { simTimeout } from '../helpers/sim-timeout';

const ROOT = resolve(process.cwd());
const SCRIPT = resolve(ROOT, 'scripts/verification-impact.mjs');
const CONFIG = resolve(ROOT, 'scripts/data/verification-impact.json');
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

function run(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
}

function impact(...args: string[]) {
  const result = run('--json', ...args);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    base: string;
    changed: Array<{ path: string; status: string }>;
    evidence: Array<{ id: string; commands: string[]; why: string }>;
    diagnostics: Array<{ id: string; commands: string[]; when: string }>;
    mirroredTests: Array<{ source: string; test: string }>;
  };
}

const RULE_SWEEP_SOLO_MS = 3_000;
// Eight `node verify-merge-gate.mjs` spawns: 656 ms solo on the dev Mac (2026-12-19).
const MERGE_GATE_SPAWNS_SOLO_MS = 1_000;

const ids = (payload: ReturnType<typeof impact>) => payload.evidence.map(entry => entry.id);
const mirrorFor = (source: string) => `tests/${source.slice('src/'.length).replace(/\.ts$/, '.test.ts')}`;

describe('#1232 verification impact map', () => {
  it('maps a single AI source file to the current-policy evidence', () => {
    const payload = impact('--changed', 'M:src/engine/ai/basic-ai.ts');
    expect(ids(payload)).toEqual(['architecture', 'src-rules', 'related-tests', 'ai-fast', 'ai-playability', 'build']);
    expect(payload.mirroredTests).toEqual([{ source: 'src/engine/ai/basic-ai.ts', test: 'tests/engine/ai/basic-ai.test.ts' }]);
    expect(payload.changed).toEqual([{ path: 'src/engine/ai/basic-ai.ts', status: 'M' }]);
  });

  it('unions multiple files without duplicating evidence', () => {
    const payload = impact('--changed', 'M:src/engine/ai/basic-ai.ts', '--changed', 'M:src/adapters/storage/save-manager.ts');
    const list = ids(payload);
    expect(list).toContain('src-rules');
    expect(list).toContain('ai-playability');
    expect(list).toContain('perf-report'); // src/adapters/storage/** is in performance-budgets frontmatter
    expect(list).toContain('build-tauri'); // save import/export per AGENTS.md
    expect(new Set(list).size).toBe(list.length);
  });

  it('is deterministic and ordered with baseline last', () => {
    const first = run('--json', '--changed', 'M:src/engine/ai/basic-ai.ts').stdout;
    const second = run('--json', '--changed', 'M:src/engine/ai/basic-ai.ts').stdout;
    expect(first).toBe(second);
    const list = ids(impact('--changed', 'M:src/engine/ai/basic-ai.ts'));
    expect(list.at(-1)).toBe('build');
    expect(ids(impact('--changed', 'M:scripts/verify-before-push.sh'))).toContain('durable-full');
  });

  it('lists only mirrored tests that actually exist', () => {
    const sources = ['src/engine/ai/basic-ai.ts', 'src/systems/diplomacy-requests.ts'];
    const args = sources.flatMap(source => ['--changed', `M:${source}`]);
    const payload = impact(...args);
    const expected = sources.filter(source => existsSync(join(ROOT, mirrorFor(source)))).map(mirrorFor).sort();
    expect(payload.mirroredTests.map(entry => entry.test).sort()).toEqual(expected);
    for (const entry of payload.mirroredTests) expect(existsSync(join(ROOT, entry.test))).toBe(true);
  });

  it('requires only the baseline for an unknown path', () => {
    expect(ids(impact('--changed', 'M:docs/notes/unknown.md'))).toEqual(['build']);
  });

  it('flags added, removed and renamed tests (but not edited tests) for shard allocation', () => {
    expect(ids(impact('--changed', 'A:tests/scripts/brand-new.test.ts'))).toContain('ci-shard-allocation');
    expect(ids(impact('--changed', 'R:tests/scripts/renamed.test.ts'))).toContain('ci-shard-allocation');
    expect(ids(impact('--changed', 'D:tests/scripts/removed.test.ts'))).toContain('ci-shard-allocation');
    expect(ids(impact('--changed', 'M:tests/scripts/ci-test-shard-selection.test.ts'))).not.toContain('ci-shard-allocation');
  });

  it('emits a stable JSON schema', () => {
    const payload = impact('--changed', 'M:src/engine/ai/basic-ai.ts');
    expect(Object.keys(payload).sort()).toEqual(['base', 'changed', 'diagnostics', 'evidence', 'mirroredTests']);
    for (const entry of payload.evidence) {
      expect(Object.keys(entry).sort()).toEqual(['commands', 'id', 'why']);
      expect(entry.commands.length).toBeGreaterThan(0);
      expect(entry.why.length).toBeGreaterThan(0);
    }
  });

  it('exercises every declared rule', () => {
    const config = JSON.parse(readFileSync(CONFIG, 'utf8')) as {
      rules: Array<{ id: string; require: string[] }>;
    };
    const fixtures: Record<string, string> = {
      'verification-infrastructure': 'M:scripts/verification-supervisor.py',
      'src-files': 'M:src/engine/ai/basic-ai.ts',
      'architecture-layers': 'M:architecture/layers.mjs',
      'ai-behavior': 'M:src/engine/ai/basic-ai.ts',
      'ai-and-actor-behavior': 'M:src/systems/barbarian-system.ts',
      'ai-long-horizon': 'M:tests/simulation/long-horizon/campaign-matrix.ts',
      'performance-paths': 'M:src/engine/turn/turn-manager.ts',
      'wonder-content': 'M:src/domain/world/natural-wonders.catalog.ts',
      'dual-release': 'M:src/adapters/platform/browser-save-file-adapter.ts',
      'macos-app-package': 'M:src-tauri/tauri.conf.json',
      'audio-sfx': 'M:public/audio/sfx/example.ogg',
      'docs-lifecycle': 'M:docs/superpowers/plans/README.md',
      hooks: 'M:tests/hooks/run.sh',
      'shard-manifest': 'M:scripts/ci-test-shards.json',
      'new-or-renamed-tests': 'A:tests/scripts/brand-new.test.ts',
    };
    expect(Object.keys(fixtures).sort()).toEqual(config.rules.map(rule => rule.id).sort());
    for (const rule of config.rules) {
      const list = ids(impact('--changed', fixtureValue(fixtures[rule.id])));
      for (const id of rule.require) expect(list, `${rule.id} should require ${id}`).toContain(id);
    }
    expect(ids(impact('--changed', 'M:.agents/hooks/pre-run-command.sh'))).toContain('hooks');
    expect(ids(impact('--changed', 'M:.agents/hooks.json'))).toContain('hooks');
  }, simTimeout(RULE_SWEEP_SOLO_MS));

  it('rejects an impact map whose commands do not exist', () => {
    const directory = mkdtempSync(join(tmpdir(), 'verification-impact-'));
    temporaryDirectories.push(directory);
    const write = (name: string, command: string) => {
      const path = join(directory, name);
      writeFileSync(path, JSON.stringify({
        schema: 1,
        baseline: ['build'],
        evidence: [{ id: 'build', commands: [command], why: 'fixture' }],
        rules: [],
      }));
      return path;
    };

    const badScript = run('--config', write('bad-package.json', './scripts/run-with-mise.sh yarn not-a-real-script'), '--changed', 'M:src/engine/ai/basic-ai.ts');
    expect(badScript.status).toBe(2);
    expect(badScript.stderr).toContain('missing package script');

    const badFile = run('--config', write('bad-file.json', 'scripts/does-not-exist.sh'), '--changed', 'M:src/engine/ai/basic-ai.ts');
    expect(badFile.status).toBe(2);
    expect(badFile.stderr).toContain('missing repo script');
  });

  // --- #1362: verify:impact is the single executable verification contract -------------------------------------

  it('keeps ai-long a narrow requirement: broad AI, economy and orchestration edits do not require it', () => {
    for (const changed of ['M:src/engine/ai/ai-diplomacy.ts', 'M:src/engine/ai/basic-ai.ts', 'M:src/systems/economy-system.ts', 'M:src/engine/turn/turn-manager.ts', 'M:src/systems/faction-pressure.ts']) {
      expect(ids(impact('--changed', changed)), changed).not.toContain('ai-long');
    }
    expect(ids(impact('--changed', 'M:tests/simulation/long-horizon/campaign-scenarios.ts'))).toContain('ai-long');
    expect(ids(impact('--changed', 'M:scripts/run-ai-long-horizon.sh'))).toContain('ai-long');
  });

  it('lists the long-horizon suite only as an optional diagnostic, for AI source changes, never as required evidence', () => {
    const ai = impact('--changed', 'M:src/engine/ai/ai-diplomacy.ts');
    expect(ai.diagnostics.map(entry => entry.id)).toEqual(['ai-long-campaign']);
    expect(ids(ai)).not.toContain('ai-long-campaign');
    expect(fixtureValue(ai.diagnostics[0]).when).toMatch(/NOT required/);
    expect(impact('--changed', 'M:src/systems/economy-system.ts').diagnostics).toEqual([]);
    const text = run('--changed', 'M:src/engine/ai/ai-diplomacy.ts').stdout;
    expect(text).toContain('Optional diagnostics');
    expect(text.indexOf('Required evidence')).toBeLessThan(text.indexOf('Optional diagnostics'));
  });

  it('an unrelated file gains no unrelated evidence and no diagnostics', () => {
    const payload = impact('--changed', 'M:docs/some-note.md');
    expect(ids(payload)).toEqual(['build']);
    expect(payload.diagnostics).toEqual([]);
  });

  it('reuses one proof when two rules require it, and pairs every durable runner with its :status readback', () => {
    const payload = impact('--changed', 'M:src/engine/ai/ai-round-scheduler.ts', '--changed', 'M:src/adapters/storage/save-manager.ts');
    expect(ids(payload).filter(id => id === 'perf-report')).toHaveLength(1);
    const tools = impact('--changed', 'M:scripts/edit-check.mjs', '--changed', 'M:package.json');
    expect(ids(tools).filter(id => id === 'durable-full')).toHaveLength(1);
    const config = JSON.parse(readFileSync(CONFIG, 'utf8')) as { evidence: Array<{ id: string; commands: string[] }>; diagnostics: Array<{ id: string; commands: string[] }> };
    for (const entry of [...config.evidence, ...config.diagnostics]) {
      for (const runner of ['test:durable', 'test:ai-long', 'test:ai-playability']) {
        if (entry.commands.some(command => new RegExp(`yarn\\s+${runner}(?!:)`).test(command))) {
          expect(entry.commands.some(command => command.includes(`${runner}:status`)), `${entry.id} needs ${runner}:status`).toBe(true);
        }
      }
    }
  });

  describe('a deliberately invalid contract is rejected', () => {
    const base = () => ({
      schema: 1,
      baseline: ['build'],
      evidence: [
        { id: 'build', commands: ['./scripts/run-with-mise.sh yarn build'], why: 'CLAUDE.md → Required Verification' },
        { id: 'extra', commands: ['./scripts/run-with-mise.sh yarn test:hooks'], why: 'AGENTS.md → hooks' },
      ],
      diagnostics: [] as Array<Record<string, unknown>>,
      rules: [{ id: 'r', match: ['src/**'], require: ['extra'], why: 'AGENTS.md → src' }] as Array<Record<string, unknown>>,
    });
    const reject = (mutate: (config: ReturnType<typeof base>) => void) => {
      const directory = mkdtempSync(join(tmpdir(), 'verification-contract-'));
      temporaryDirectories.push(directory);
      const config = base();
      mutate(config);
      const path = join(directory, 'map.json');
      writeFileSync(path, JSON.stringify(config));
      return run('--config', path, '--changed', 'M:src/engine/ai/basic-ai.ts');
    };

    it('accepts the base fixture (so each rejection below is caused by its own mutation)', () => {
      expect(reject(() => {}).status).toBe(0);
    });

    it('evidence that no rule requires is an obsolete machine rule', () => {
      const result = reject(config => { config.rules = []; });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('obsolete machine rule');
    });

    it('a durable runner without its :status readback cannot be proven or reused', () => {
      const result = reject(config => { fixtureValue(config.evidence[1]).commands = ['./scripts/run-with-mise.sh yarn test:ai-playability']; });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('test:ai-playability:status');
    });

    it('a rule suggesting an unknown diagnostic, or a diagnostic reusing an evidence id, fails', () => {
      expect(reject(config => { fixtureValue(config.rules[0]).suggest = ['nope']; }).stderr).toContain('unknown diagnostic');
      expect(reject(config => { config.diagnostics = [{ id: 'extra', commands: [], when: 'x', source: 'AGENTS.md' }]; }).stderr).toContain('both required evidence and a diagnostic');
    });

    it('a rule citing a deleted or renamed policy surface fails', () => {
      const result = reject(config => { fixtureValue(config.evidence[1]).why = '.claude/rules/renamed-away.md → something'; });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('no longer exists');
    });

    it('a diagnostic whose cited section was removed from its prose fails', () => {
      const result = reject(config => {
        config.diagnostics = [{ id: 'd', commands: ['./scripts/run-with-mise.sh yarn test:hooks'], when: 'sometimes', source: 'AGENTS.md → A heading nobody wrote' }];
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('no longer contains the cited section');
    });
  });
});

// #2126: the CI-only decision. Each `ciOnly` entry in the impact contract is a job the local push gate never runs and
// the merge gate always requires, so leaving it to CI costs at most one CI round trip, never an unverified merge.
type CiOnlyEntry = {
  id: string;
  jobs: string[];
  tests?: 'SLOW_TEST_FILES';
  ciMarker: string;
  localMarkers: string[];
  localCost: string;
  localCover: string;
  ciRecord: string;
  why: string;
};

const readRepo = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const codeLines = (text: string) => text.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');

function workflowJob(workflow: string, id: string) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${id}:`);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^  \S/.test(fixtureValue(lines[end]))) end += 1;
  return lines.slice(start, end).join('\n');
}

function mergeGateNeeds(workflow: string) {
  const block = workflowJob(workflow, 'merge-gate') ?? '';
  const needs = /\n    needs:\n((?: {6}- \S+\n)+)/.exec(block);
  return needs ? fixtureValue(needs[1]).split('\n').map(line => line.replace(/^ {6}- /, '').trim()).filter(Boolean) : [];
}

// The `<mode>)` arm of a shell `case`, up to its `;;`.
function caseArm(text: string, mode: string) {
  const start = text.indexOf(`\n  ${mode})\n`);
  if (start < 0) return '';
  const end = text.indexOf('\n    ;;', start);
  return end < 0 ? '' : text.slice(start, end);
}

// The code the local push gate runs (`require-green-before-push.sh` → `verify-before-push.sh --regular` →
// `yarn test:regular` → run-test-suite.sh `regular` → the regular tier or the publication subset, the hook suite when
// verify:impact requires it, then `yarn build`). The route itself is pinned by the test below.
function pushGateCode() {
  const scripts = JSON.parse(readRepo('package.json')).scripts as Record<string, string>;
  return [
    scripts['test:regular'],
    scripts.build,
    readRepo('.claude/hooks/require-green-before-push.sh'),
    readRepo('.githooks/pre-push'),
    readRepo('scripts/verify-before-push.sh'),
    caseArm(readRepo('scripts/run-test-suite.sh'), 'regular'),
    caseArm(readRepo('scripts/run-tests-by-local-tier.sh'), 'regular'),
    readRepo('scripts/edit-check.mjs'),
    readRepo('scripts/hook-tests-required.sh'),
    readRepo('scripts/run-verified-build.sh'),
  ].map(line => codeLines(fixtureValue(line))).join('\n');
}

function slowTestFiles() {
  const match = /^SLOW_TEST_FILES="([^"]*)"/m.exec(readRepo('scripts/run-tests-by-local-tier.sh'));
  return match ? fixtureValue(match[1]).split(/\s+/).filter(Boolean) : [];
}

function ciOnlyProblems(
  entries: CiOnlyEntry[],
  { workflow, pushCode, shards, slow }: { workflow: string; pushCode: string; shards: Record<string, string[]>; slow: string[] },
) {
  const problems: string[] = [];
  const needs = mergeGateNeeds(workflow);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) problems.push(`${entry.id}: duplicate entry`);
    seen.add(entry.id);
    for (const field of ['ciMarker', 'localCost', 'localCover', 'ciRecord', 'why'] as const) {
      if (typeof entry[field] !== 'string' || entry[field].trim().length === 0) problems.push(`${entry.id}: no ${field}`);
    }
    if (!Array.isArray(entry.jobs) || entry.jobs.length === 0) problems.push(`${entry.id}: no jobs`);
    if (!Array.isArray(entry.localMarkers) || entry.localMarkers.length === 0) problems.push(`${entry.id}: no localMarkers`);
    for (const job of entry.jobs ?? []) {
      const block = workflowJob(workflow, job);
      if (block === null) problems.push(`${entry.id}: CI job ${job} does not exist`);
      else if (!block.includes(entry.ciMarker)) problems.push(`${entry.id}: CI job ${job} does not run ${entry.ciMarker}`);
      if (!needs.includes(job)) problems.push(`${entry.id}: merge-gate does not need ${job}`);
    }
    for (const marker of entry.localMarkers ?? []) {
      if (pushCode.includes(marker)) problems.push(`${entry.id}: the local push gate runs ${marker}`);
    }
    if (entry.tests === 'SLOW_TEST_FILES') {
      if (slow.length === 0) problems.push(`${entry.id}: SLOW_TEST_FILES is empty or missing`);
      for (const file of slow) {
        const owners = entry.jobs.filter(job => shards[job]?.includes(file));
        if (owners.length !== 1) problems.push(`${entry.id}: ${file} is in ${owners.length} of its CI shards, not exactly 1`);
      }
    }
  }
  return problems;
}

describe('#2126 CI-only jobs', () => {
  const entries = () => (JSON.parse(readFileSync(CONFIG, 'utf8')) as { ciOnly: CiOnlyEntry[] }).ciOnly;
  // A profile run regenerates the shard file, so it alone may find a renamed slow test that no shard lists yet.
  const awaitsAllocation = (file: string, shards: Record<string, string[]>) =>
    process.env.CI_SHARD_PROFILE === '1' && existsSync(resolve(ROOT, file)) && !Object.values(shards).flat().includes(file);
  const realInputs = () => {
    const { shards } = JSON.parse(readRepo('scripts/ci-test-shards.json')) as { shards: Record<string, string[]> };
    return {
      workflow: readRepo('.github/workflows/deploy.yml'),
      pushCode: pushGateCode(),
      shards,
      slow: slowTestFiles().filter(file => !awaitsAllocation(file, shards)),
    };
  };

  it('pins the route the local push gate takes, so the scan below reads the code it runs', () => {
    const scripts = JSON.parse(readRepo('package.json')).scripts as Record<string, string>;
    expect(readRepo('.claude/hooks/require-green-before-push.sh')).toMatch(/"\$VERIFY" --regular/);
    const verify = codeLines(readRepo('scripts/verify-before-push.sh'));
    expect(verify).toContain('regular) TEST_YARN_SCRIPT=test:regular;');
    expect(verify).toMatch(/yarn build\n/);
    expect(scripts['test:regular']).toBe('sh scripts/run-test-suite.sh regular');
    expect(scripts.build).toBe('sh scripts/run-verified-build.sh');
    const arm = caseArm(readRepo('scripts/run-test-suite.sh'), 'regular');
    expect(arm).toContain('scripts/run-tests-by-local-tier.sh regular');
    expect(arm).toContain('scripts/hook-tests-required.sh');
    const tier = caseArm(readRepo('scripts/run-tests-by-local-tier.sh'), 'regular');
    expect(tier).toContain('$SLOW_TEST_FILES');
    expect(tier).toContain('--exclude');
  });

  it('every CI-only job runs on CI, is required by merge-gate, and is absent from the local push gate', () => {
    expect(entries().map(entry => entry.id)).toEqual(
      ['intensive-simulations', 'web-smoke', 'security-analysis', 'pirate-audio-reproducibility'],
    );
    expect(ciOnlyProblems(entries(), realInputs())).toEqual([]);
  });

  it('merge-gate rejects a failure of every CI-only job', () => {
    const workflow = readRepo('.github/workflows/deploy.yml');
    const needs = Object.fromEntries(mergeGateNeeds(workflow).map(job => [job, { result: 'success' } as Record<string, unknown>]));
    for (const job of entries().flatMap(entry => entry.jobs)) {
      const result = spawnSync(process.execPath, [resolve(ROOT, 'scripts/verify-merge-gate.mjs')], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          GATE_NEEDS_JSON: JSON.stringify({ ...needs, [job]: { result: 'failure' } }),
          GATE_EVENT_NAME: 'pull_request',
        },
      });
      expect(result.status, `${job}: ${result.stdout}`).toBe(1);
      expect(result.stderr).toContain(job);
    }
  }, simTimeout(MERGE_GATE_SPAWNS_SOLO_MS));

  it('catches a CI-only job the push gate runs, a job merge-gate drops, a missing job and an unassigned slow file', () => {
    const inputs = realInputs();
    const [entry] = entries().filter(candidate => candidate.id === 'web-smoke');
    expect(ciOnlyProblems([fixtureValue(entry)], { ...inputs, pushCode: `${inputs.pushCode}\nyarn test:web-smoke\n` }))
      .toEqual(['web-smoke: the local push gate runs test:web-smoke']);
    expect(ciOnlyProblems([fixtureValue(entry)], { ...inputs, workflow: inputs.workflow.replace(/^ {6}- web-smoke\n/m, '') }))
      .toEqual(['web-smoke: merge-gate does not need web-smoke']);
    expect(ciOnlyProblems([{ ...fixtureValue(entry), jobs: ['web-smoke-gone'] }], inputs)).toEqual([
      'web-smoke: CI job web-smoke-gone does not exist',
      'web-smoke: merge-gate does not need web-smoke-gone',
    ]);
    const [intensive] = entries().filter(candidate => candidate.id === 'intensive-simulations');
    expect(ciOnlyProblems([fixtureValue(intensive)], { ...inputs, slow: [...inputs.slow, 'tests/simulation/not-assigned.test.ts'] }))
      .toEqual(['intensive-simulations: tests/simulation/not-assigned.test.ts is in 0 of its CI shards, not exactly 1']);
  });
});
