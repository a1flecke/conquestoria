import { expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState, SettlementTerm } from '@/core/types';
import { applyDiplomaticAction, makeMajorPeace, resolveDiplomaticAction } from '@/systems/diplomacy-system';
import { executeSettlement, validateSettlementOffer } from '@/systems/settlement-system';
import { assertBilateralWar } from '@/systems/state-invariants/entity-invariants';
import { fixtureValue } from './fixture-value';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';

export const warResolution: CorpusActionFamily = {
  family: 'War declaration / peace / settlement',
  probes(state, actorId) {
    const actor = fixtureValue(state.civilizations[actorId]);
    return Object.values(state.civilizations).flatMap((target): CorpusProbe[] => {
      const id = target.id;
      if (actorId === id || target.isEliminated) return [];
      const pair = actorId + ' → ' + id;
      const declaration = resolveDiplomaticAction(state, actorId, id, 'declare_war');
      const canEndWar = actor.diplomacy.atWarWith.includes(id)
        && !actor.diplomacy.vassalage.overlord && !target.diplomacy.vassalage.overlord;
      function check(next: GameState, atWar: boolean) {
        assertBilateralWar(next);
        expect(next.civilizations[actorId]?.diplomacy.atWarWith.includes(id)).toBe(atWar);
        expect(next.civilizations[id]?.diplomacy.atWarWith.includes(actorId)).toBe(atWar);
      }
      // Exercise the committed peace transition directly. A legal proposal
      // can still be declined by the AI or held for a human's answer.
      const probes: CorpusProbe[] = [{
        action: 'declare', label: 'declare war ' + pair, offered: declaration.ok,
        execute() {
          const result = applyDiplomaticAction(state, actorId, id, 'declare_war', new EventBus());
          if (result.ok) {
            expect(result.state === state).toBe(false);
            check(result.state, true);
          } else {
            expect(result.state === state).toBe(true);
            if (!declaration.ok) expect(result.reason).toBe(declaration.reason);
          }
          return result;
        },
      }, {
        action: 'peace', label: 'make peace ' + pair, offered: canEndWar,
        execute() {
          const next = makeMajorPeace(state, actorId, id, new EventBus());
          if (next !== state) check(next, false);
          return { ok: next !== state, state: next };
        },
      }];
      const amount = Math.max(1, Math.floor(actor.gold));
      const payment: SettlementTerm = { kind: 'reparations', fromCivId: actorId, toCivId: id, goldAmount: amount };
      for (const terms of [[payment], [payment, payment]]) {
        const offer = validateSettlementOffer(state, actorId, id, terms);
        const total = amount * terms.length;
        probes.push({
          action: 'settle', label: 'settle ' + pair + ' for ' + terms.length + ' × ' + amount, offered: offer.ok,
          execute() {
            expect(offer.ok).toBe(canEndWar && actor.gold >= total);
            const next = executeSettlement(state, actorId, id, terms, state.turn, new EventBus());
            if (next !== state) {
              check(next, false);
              expect(next.civilizations[actorId]?.gold).toBe(actor.gold - total);
              expect(next.civilizations[id]?.gold).toBe(target.gold + total);
            }
            return { ok: next !== state, state: next };
          },
        });
      }
      return probes;
    });
  },
};
