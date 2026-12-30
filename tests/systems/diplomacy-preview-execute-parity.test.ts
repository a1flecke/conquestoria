import { fixtureValue } from '../helpers/fixture-value';
/**
 * #998 — diplomacy's `getAvailableActions` preview vs `applyDiplomaticAction`'s executor
 * switch. Found via this harness: `propose_embargo` and `propose_league` are both offered by
 * `getAvailableActions` (from era 2 / writing tech respectively — very early), but
 * `applyDiplomaticAction`'s switch has no case for either, so its `default: return state;`
 * makes them a complete, silent no-op. Also independently tracked as #1030 ("dead
 * action-surface entries") — this fix (removing the two from the offered set, #1030's own
 * "Option 2") closes both.
 */
import { describe, it, expect, vi } from 'vitest';
import type { GameState } from '@/core/types';
import { EventBus, announced } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { getAvailableActions, applyDiplomaticAction } from '@/domain/diplomacy/diplomacy.commands';
import { hasArmsControlTreaty } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { assertPreviewExecutable } from '../helpers/preview-execute-parity';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function metCivsAtRelationship(): GameState {
  const state = createNewGame(undefined, 'diplomacy-preview-parity', 'small');
  owned(owned(state.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(t => t.era <= 4).map(t => t.id);
  ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 10;
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 10;
  owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
  owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
  return state;
}

describe('#998 diplomacy preview⇒execute parity', () => {
  it('every action getAvailableActions offers is either applied or produces a communicated outcome', () => {
    const state = metCivsAtRelationship();
    const context = {
      completedTechs: fixtureValue(state.civilizations.player).techState.completed,
      civilizationEra: resolveCivilizationEra(fixtureValue(state.civilizations.player).techState.completed),
      hasArmsControlTreaty: hasArmsControlTreaty(state, 'player'),
    };
    const offered = getAvailableActions(fixtureValue(state.civilizations.player).diplomacy, 'ai-1', context);
    // Sanity: the fixture is actually exercising something, not an empty offer list.
    expect(offered.length).toBeGreaterThan(0);

    assertPreviewExecutable([{
      label: 'diplomacy (player -> ai-1)',
      offered,
      describe: action => action,
      attempt: action => {
        // A proposal to an AI-controlled civ may be genuinely DECLINED (relationship/personality
        // consent) without changing state — that is a real, communicated outcome (a
        // 'diplomacy:*-declined' bus event), not a divergence. Only "changed nothing AND
        // emitted nothing at all" means the action had no execution path whatsoever.
        const bus = new EventBus();
        const emitSpy = vi.spyOn(bus, 'emit');
        const result = announced(bus, applyDiplomaticAction(state, 'player', 'ai-1', action)).state;
        const changedState = result !== state;
        const emittedSomething = emitSpy.mock.calls.length > 0;
        return changedState || emittedSomething
          ? { ok: true }
          : { ok: false, reason: 'applyDiplomaticAction changed nothing and emitted no event at all' };
      },
    }]);
  });
});
