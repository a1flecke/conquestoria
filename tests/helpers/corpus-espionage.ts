import { workingStateOf } from '@/core/working-state';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { createEspionageCivState, createSpyFromUnit, getAvailableMissions, getMissionStartDenial, missionRequiresPlacedSpy } from '@/systems/espionage-system';
import { getRemoteMissionTargetsForViewer, startMissionForCiv } from '@/systems/espionage-remote-targets';
import { getGoPublicDenial, goPublicAboutIncident, recordOperationIncident } from '@/systems/espionage-counterintel';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { makeMet, setTileVisibility, signTreatyForTest } from './viewer-knowledge-fixtures';
import { fixtureValue } from './fixture-value';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';

// Remote technologies arrive after the campaigns end. Exercise the complete
// catalog on a separate copy, keeping the real map, players and city ownership.
export function espionageVariant(snapshot: GameState): GameState {
  const state = workingStateOf(snapshot);
  const living = Object.values(state.civilizations).filter(c => !c.isEliminated);
  const victim = living.find(c => c.cities.length);
  const [actor, partner] = living.filter(c => c !== victim);
  if (!actor || !victim || !partner) return state;
  const city = fixtureValue(state.cities[fixtureValue(victim.cities[0])]);
  makeMet(state, actor.id, victim.id);
  setTileVisibility(state, actor.id, city.position, 'fog');
  makeMet(state, actor.id, partner.id);
  if (!actor.diplomacy.treaties.some(t => t.civA === partner.id || t.civB === partner.id)) {
    signTreatyForTest(state, actor.id, partner.id);
  }
  let esp = state.espionage?.[actor.id] ?? createEspionageCivState();
  for (const status of ['idle', 'stationed', 'captured'] as const) {
    if (status === 'stationed' && Object.values(esp.spies).some(s => s.infiltrationCityId === city.id)) continue;
    const created = createSpyFromUnit(esp, 'corpus-' + status, actor.id, 'spy_scout', state.gameId + status);
    esp = created.state;
    const spy = created.spy;
    spy.status = status;
    if (status !== 'idle') {
      spy.targetCivId = victim.id;
      spy.targetCityId = city.id;
      if (status === 'stationed') spy.infiltrationCityId = city.id;
    }
  }
  state.espionage = { ...state.espionage, [actor.id]: esp };
  return recordOperationIncident(state, {
    civId: actor.id, targetCivId: victim.id, cityId: city.id, missionType: 'cyber_attack',
    effect: { kind: 'production-lockout', turns: 3 },
  });
}

export const missions: CorpusActionFamily = {
  family: 'Espionage missions',
  probes(state, actorId) {
    const esp = state.espionage?.[actorId];
    if (!esp) return [];
    const probes: CorpusProbe[] = [];
    for (const spy of Object.values(esp.spies)) {
      const techs = spy.id.startsWith('corpus-') ? TECH_TREE.map(t => t.id) : fixtureValue(state.civilizations[actorId]).techState.completed;
      for (const mission of getAvailableMissions(techs)) {
        const placed = missionRequiresPlacedSpy(mission);
        const denial = getMissionStartDenial(esp, spy.id, mission, undefined, undefined, { targetToBeChosen: !placed });
        const choices = placed ? [{ civId: spy.targetCivId ?? undefined, cityId: spy.targetCityId ?? undefined }]
          : getRemoteMissionTargetsForViewer(state, actorId, mission);
        for (const target of [...choices, { civId: actorId, cityId: 'missing-city' }]) {
          const stale = target.cityId === 'missing-city';
          probes.push({
            action: placed ? 'placed' : 'remote',
            label: [actorId, spy.id, mission, target.civId, target.cityId].join('/'),
            offered: !stale && !denial,
            execute() {
              const result = startMissionForCiv(state, actorId, spy.id, mission, undefined, target.civId, target.cityId);
              if (!result.ok) {
                expect(result.state === esp).toBe(true);
                if (!stale) expect(result.reason).toBe(denial);
                return { ok: false, reason: result.reason };
              }
              expect(result.state.spies[spy.id]?.currentMission).toMatchObject({
                type: mission, targetCivId: target.civId, targetCityId: target.cityId,
              });
              return { ok: true, state: { ...state, espionage: { ...state.espionage, [actorId]: result.state } } };
            },
          });
        }
      }
    }
    return probes;
  },
};

export const goPublic: CorpusActionFamily = {
  family: 'Go public about a traced incident',
  probes(state, actorId) {
    const ids = Object.keys(state.espionage?.[actorId]?.attributedIncidents ?? {});
    return [...ids, 'missing-incident'].map(id => {
      const denial = getGoPublicDenial(state, actorId, id);
      return {
        label: actorId + '/' + id, offered: denial === null,
        execute() {
          const result = goPublicAboutIncident(state, actorId, id);
          if (!result.ok) expect(result.reason).toBe(denial);
          else {
            expect(result.partnerCivIds.length).toBeGreaterThan(0);
            expect(goPublicAboutIncident(deepFreeze(result.state), actorId, id)).toEqual({ ok: false, reason: 'already-used' });
          }
          return result;
        },
      };
    });
  },
};
