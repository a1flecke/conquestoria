import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const imports = (source: string) => [...source.matchAll(/from ['"]([^'"]+)['"]/g)].map(match => match[1]);

describe('domination architecture boundaries', () => {
  it('keeps the rule kernel a leaf over its types and the kernel', () => {
    expect([...new Set(imports(read('src/domain/victory/domination-rules.queries.ts')))]).toEqual([
      './domination.types',
      '@/kernel/compare',
    ]);
  });

  it('keeps authoritative sovereignty and victory queries out of UI and AI', () => {
    const forbidden = /\b(getDominationActorFact|buildDominationActorFacts|getDominationProgress|checkDominationVictory|getDominationResolutionBlocker|finalizeDominationVictory|finalizeScienceVictory|finalizeLegacyVictory)\b/;
    for (const path of [
      'src/application/advisor-system.ts',
      'src/adapters/ui/vassalage-controls.ts',
      'src/adapters/ui/victory-panel.ts',
      'src/adapters/ui/victory-progress-panel.ts',
      'src/domain/victory/domination.view.ts',
    ]) {
      expect(read(path), path).not.toMatch(forbidden);
    }
  });

  it('limits foreign sovereignty reads to source-owned report acquisition', () => {
    const knowledge = read('src/domain/victory/domination-knowledge.queries.ts');
    expect(knowledge).toContain('function ownFact');
    expect(knowledge).toContain('getDominationActorFact(state, observerId)');
    expect(knowledge).not.toContain('getDominationActorFact(state, civId)');

    const intel = read('src/domain/victory/domination-intel.commands.ts');
    expect(intel).toContain('function recordDominationPoliticalReport');
    expect(intel).toContain('getDominationActorFact(state, contenderId)');
  });

  it('uses canonical liveness rather than civilization roster fields in the victory adapter', () => {
    const victory = read('src/domain/victory/victory.queries.ts');
    expect(victory).not.toMatch(/civilizations(?:\[[^\]]+\]|\.[A-Za-z0-9_]+)\.(?:cities|units)/);
    expect(read('src/domain/victory/domination-sovereignty.queries.ts')).toContain('getCivilizationLiveness');
  });
});
