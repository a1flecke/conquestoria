import { publish } from '@/kernel/event-bus';
import { workingStateOf } from '@/core/working-state';
import { owned } from './owned-state';
import { expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy.commands';
import { canDonateToContest, donateToContest, getOpenGrandContest } from '@/domain/victory/grand-contest-actions.queries';
import { GRAND_CONTEST_RULES } from '@/domain/cities/grand-contests.catalog';
import { buildGrandContestPanelView } from '@/domain/victory/grand-contest.view';
import { processGrandContestsTurn } from '@/domain/victory/grand-contest.turn';
import {
  getBreachPreview, getBreachTargetCityIds, getLastStandPreview, getRallyPreview, getSeizeTheMomentEligibleUnits,
  issueBreach, issueLastStand, issueRally, issueSeizeTheMoment,
} from '@/domain/generals/great-general-abilities.queries';
import { isCityBreachedBy } from '@/domain/combat/city-breach.queries';
import { resolveGeneralDefinition } from '@/domain/generals/great-general.catalog';
import { getEffectiveCommandStats } from '@/domain/generals/great-general.queries';
import { hexKey, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { buildSpawnPlacementIndex, isLegalSpawnTile } from '@/domain/units/spawn-placement.queries';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';
import { researchEraVariant } from './corpus-orders';
import { fixtureValue } from './fixture-value';
import { setTileVisibility } from './viewer-knowledge-fixtures';

// Complete the opening era so the contest's prerequisite tech is available.
// Keep the real treasuries, enrolment, calendar and round-end publication.
export function contestVariant(snapshot: GameState): GameState {
  const state = researchEraVariant(snapshot, GRAND_CONTEST_RULES.minEra + 1);
  return processGrandContestsTurn({ ...state, settings: { ...state.settings, grandContests: 'on' } }).state;
}

export const donations: CorpusActionFamily = {
  family: 'Grand Contest donation',
  probes(state, actorId) {
    const contest = getOpenGrandContest(state);
    const status = buildGrandContestPanelView(state, actorId)?.viewerStatus;
    const quick = status?.kind === 'entrant' ? status.options.map(o => o.amount) : [];
    const gold = fixtureValue(state.civilizations[actorId]).gold;
    const limit = Math.floor(gold);
    const amounts = contest ? new Set([0, 1.5, 1, limit, limit + 1, ...quick]) : [1];
    return [...amounts].map(amount => {
      const check = canDonateToContest(state, actorId, amount);
      return {
        label: actorId + ' gives ' + amount,
        offered: quick.includes(amount) || check.ok,
        execute() {
          const bus = new EventBus();
          const events: unknown[] = [];
          bus.on('grand-contest:donated', event => { events.push(event); });
          const result = donateToContest(state, actorId, amount);
          if (result.ok) publish(bus, result.events);
          if (!result.ok) {
            expect(result).toEqual(check);
            expect(events).toEqual([]);
            return result;
          }
          const before = fixtureValue(contest);
          const after = fixtureValue(getOpenGrandContest(result.state));
          expect(events).toEqual([{ civId: actorId, contestId: before.contestId, edition: before.edition, amount }]);
          expect(result.state.civilizations[actorId]?.gold).toBe(gold - amount);
          expect(after.entrants[actorId]?.donated).toBe(fixtureValue(before.entrants[actorId]).donated + amount);
          expect(after.published).toEqual(before.published);
          for (const rival of Object.keys(state.civilizations)) {
            if (rival !== actorId) expect(buildGrandContestPanelView(result.state, rival)).toEqual(buildGrandContestPanelView(state, rival));
          }
          return result;
        },
      };
    });
  },
};

// Place a siege commander and an exhausted warrior beside a real hostile city.
// A second sweep after Rally exercises every command during cooldown.
export function* commandVariants(snapshot: GameState): Generator<GameState> {
  const actor = Object.values(snapshot.civilizations).find(civ => !civ.isEliminated);
  if (!actor) return;
  const index = buildSpawnPlacementIndex(snapshot, actor.id);
  for (const city of Object.values(snapshot.cities)) {
    if (city.owner === actor.id || !snapshot.civilizations[city.owner] || snapshot.civilizations[city.owner]?.isEliminated) continue;
    const position = mapNeighbors(snapshot.map, city.position).find(coord =>
      (['great_general', 'warrior'] as const).every(unitType =>
        isLegalSpawnTile(snapshot, { unitType, ownerId: actor.id, stacking: 'empty-only' }, coord, index)));
    if (!position) continue;
    const state = workingStateOf(declareMajorWar(structuredClone(snapshot), actor.id, city.owner).state);
    setTileVisibility(state, actor.id, city.position, 'visible');
    const general = createUnit('great_general', actor.id, position, state.idCounters);
    const warrior = createUnit('warrior', actor.id, position, state.idCounters);
    state.units[general.id] = { ...general, generalDefinitionId: 'gen_mehmed' };
    state.units[warrior.id] = {
      ...warrior, health: 60, hasActed: true, movementPointsLeft: 0,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    };
    owned(state.civilizations, actor.id).units.push(general.id, warrior.id);
    yield state;
    yield issueRally(state, general.id);
    return;
  }
}

export const commands: CorpusActionFamily = {
  family: 'Great General abilities',
  probes(state, actorId) {
    const probes: CorpusProbe[] = [];
    for (const general of Object.values(state.units)) {
      if (general.owner !== actorId || general.type !== 'great_general') continue;
      const id = general.id;
      function probe(action: string, target: string, offered: boolean, issue: (s: GameState) => GameState, verify: (s: GameState) => void) {
        probes.push({
          action, label: [actorId, id, action, target].join(' '), offered,
          execute() {
            const next = issue(state);
            if (next === state) return { ok: false };
            expect(next.units[id]?.generalCommandChargesUsed).toBe((general.generalCommandChargesUsed ?? 0) + 1);
            verify(next);
            expect(issue(deepFreeze(next)) === next).toBe(true);
            return { ok: true, state: next };
          },
        });
      }

      const rally = getRallyPreview(state, id);
      probe('rally', '', rally.eligibility.eligible && rally.targets.length > 0, s => issueRally(s, id), next => {
        for (const t of rally.targets) expect(next.units[t.unitId]).toMatchObject({
          owner: actorId, health: t.healthAfter, landSupply: { state: t.stageAfter }, rallyProtectedThisRound: true,
        });
      });

      const definition = resolveGeneralDefinition(state, general.generalDefinitionId);
      const range = definition ? getEffectiveCommandStats(general, definition).commandRange : 0;
      for (const coord of mapHexesInRange(state.map, general.position, range)) {
        const hold = getLastStandPreview(state, id, coord);
        probe('last-stand', hexKey(coord), hold.eligibility.eligible && hold.targets.length > 0, s => issueLastStand(s, id, coord), next => {
          for (const t of hold.targets) expect(next.units[t.unitId]).toMatchObject({
            owner: actorId, lastStandHold: { expiresTurn: state.turn + hold.durationTurns },
          });
        });
      }

      const seize = getSeizeTheMomentEligibleUnits(state, id);
      const candidates = seize.eligible.map(t => t.unitId);
      const spendable = seize.eligible.filter(t => t.spendable).map(t => t.unitId);
      const selections = [[], ...candidates.map(unitId => [unitId])];
      if (candidates.length) selections.push(candidates.flatMap(i => [i, i]));
      for (const ids of selections) {
        const expected = spendable.filter(i => ids.includes(i)).slice(0, seize.capacity);
        probe('seize', ids.join(','), seize.eligibility.eligible && expected.length > 0, s => issueSeizeTheMoment(s, id, ids), next => {
          for (const unitId of expected) expect(next.units[unitId]).toMatchObject({
            owner: actorId, seizeGrantedBy: { turn: state.turn, generalDefinitionId: general.generalDefinitionId },
          });
        });
      }

      const targets = getBreachTargetCityIds(state, id);
      for (const cityId of Object.keys(state.cities)) {
        const preview = getBreachPreview(state, id, cityId);
        probe('breach', cityId, targets.includes(cityId), s => {
          expect(preview.denial === undefined).toBe(targets.includes(cityId));
          return issueBreach(s, id, cityId);
        }, next => expect(isCityBreachedBy(fixtureValue(next.cities[cityId]), actorId)).toBe(true));
      }
    }
    return probes;
  },
};
