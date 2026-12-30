import { vi } from 'vitest';
import * as scheduler from '@/engine/ai/ai-round-scheduler';
import * as prediction from '@/engine/ai/ai-tactics-prediction';
import * as attacks from '@/engine/ai/ai-unit-attack-execution';
import * as mobility from '@/domain/units/movement.commands';
import * as transport from '@/domain/units/transport.commands';
import * as airborne from '@/systems/airborne-system';
import * as air from '@/systems/air-operations-system';
import * as bombard from '@/domain/combat/city-bombardment.commands';
import * as pillage from '@/domain/logistics/pillage.commands';
import * as planning from '@/domain/cities/production-queue.commands';
import * as completion from '@/systems/unit-production-completion';
import * as rush from '@/systems/rush-buy-system';
import * as production from '@/engine/ai/ai-production';
import * as donations from '@/domain/victory/grand-contest-actions.queries';
import * as upgrades from '@/systems/unit-upgrade-system';
import * as healing from '@/domain/units/healing.commands';
import * as diplomacy from '@/domain/diplomacy/diplomacy.commands';
import * as breakaway from '@/systems/breakaway-system';
import * as settlement from '@/systems/settlement-system';
import * as command from '@/domain/generals/great-general-abilities.queries';
import * as outposts from '@/domain/units/outpost.commands';
import * as policies from '@/domain/governance/governance-policy.queries';
import * as governors from '@/domain/governance/governor.queries';
import * as missions from '@/systems/espionage-remote-targets';
import * as espionage from '@/systems/espionage-system';
import * as trade from '@/domain/minor-civs/quest-aware-trade.commands';
import * as procurement from '@/domain/economy/resource-procurement.commands';
import * as founding from '@/systems/city-founding-system';
import * as workers from '@/domain/units/worker-actions.commands';
import * as standingOrders from '@/engine/turn/round-phases/per-civ/standing-orders';
import { getSeenForeignOccupiedKeys } from '@/domain/units/movement-validation.queries';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/domain/units/occupancy.queries';
import { hexKey } from '@/kernel/hex-utils';
import type { GameState, HexCoord } from '@/core/types';

export const inventory = {
  'Ordinary movement': ['move'],
  'Transport load / unload': ['load', 'unload'],
  'Paradrop': ['paradrop'],
  'Air assault': ['airAssault'],
  'Unit attack': ['attack'],
  'City assault / capture / bombard / hold siege': ['assault', 'bombard'],
  'Pillage': ['pillage'],
  'Production queue add / reorder': ['queue', 'reorder'],
  'Production completion': ['complete'],
  'Rush-buy': ['rush'],
  'Grand Contest donation': ['donate'],
  'Unit upgrade': ['upgrade'],
  'Rest order': ['rest'],
  'Diplomatic actions / requests': ['treaty', 'reabsorb'],
  'Tribute demand': ['tribute'],
  'War declaration / peace / settlement': ['war', 'peace', 'settlement'],
  'Great General abilities': ['rally', 'lastStand', 'breach', 'seize'],
  'Air strike': ['strike'],
  'Air recon / patrol / intercept stance / rebase': ['recon', 'patrol', 'intercept', 'rebase'],
  'Expedition outpost': ['outpost'],
  'Worker improvement replacement': ['worker'],
  'Governance policy': ['policy'],
  'Governor assignment': ['governor', 'relocate'],
  'Espionage missions': ['mission'],
  'Go public about a traced incident': ['publish'],
  // basic-ai sets procurement terms on a successful assignment (#1509).
  'Trade route assignment': ['route', 'procurement'],
} as const;

export type Family = (typeof inventory)[keyof typeof inventory][number] | 'found';
export type Usage = Record<Family, {
  attempts: number;
  successes: number;
  denials: number;
  /** Of the denials, those a unit the actor could not see caused (#1934). Every other denial it could have foreseen. */
  hidden?: number;
  reasons?: Record<string, number>;
}>;
export function emptyUsage(): Usage {
  return Object.fromEntries([...Object.values(inventory).flat(), 'found']
    .map(family => [family, { attempts: 0, successes: 0, denials: 0 }])) as Usage;
}

export function mergeUsage(target: Usage, source: Usage) {
  for (const family of Object.keys(target) as Family[]) {
    target[family].attempts += source[family].attempts;
    target[family].successes += source[family].successes;
    target[family].denials += source[family].denials;
    const hidden = (target[family].hidden ?? 0) + (source[family].hidden ?? 0);
    if (hidden) target[family].hidden = hidden;
    for (const [reason, count] of Object.entries(source[family].reasons ?? {})) {
      const reasons = target[family].reasons ??= {};
      reasons[reason] = (reasons[reason] ?? 0) + count;
    }
  }
}

export function usageFailures(usage: Usage, required: readonly Family[]): string[] {
  const errors: string[] = [];
  for (const family of Object.keys(usage) as Family[]) {
    const { attempts, successes, denials, reasons } = usage[family];
    const hidden = usage[family].hidden ?? 0;
    if (!successes && (attempts || required.includes(family))) {
      errors.push(family + ': zero uses in ' + attempts + ' attempts');
    }
    const why = reasons ? ' (' + Object.entries(reasons).map(([reason, count]) => reason + ' ' + count).join(', ') + ')' : '';
    // #1934: an executor refusal the AI could have foreseen from what it knew is a decision made on the wrong state,
    // so none is allowed. A 1% allowance hid 160 of them a campaign for months, under the floor of every scenario.
    if (denials - hidden > 0) errors.push(family + ': ' + (denials - hidden) + '/' + attempts + ' denied for a reason the AI could see' + why);
    // Large samples catch even small systematic drift. No family gets a
    // free first refusal in a small sample.
    if (hidden * 100 > attempts) errors.push(family + ': ' + hidden + '/' + attempts + ' denied by a unit the AI could not see' + why);
  }
  return errors;
}

/**
 * #1934: whether a unit the mover's owner could not see, standing on one of `tiles`, caused a refusal. A hidden
 * blocker is the one refusal the AI cannot foresee: a move into fog finds what was there.
 */
export function refusedByHiddenUnit(state: GameState, moverOwner: string, tiles: readonly HexCoord[]): boolean {
  const seen = getSeenForeignOccupiedKeys(state, moverOwner, moverOwner);
  const occupancy = buildUnitOccupancy(state.units);
  return tiles.some(tile => !seen.has(hexKey(tile))
    && getUnitIdsAtCoord(occupancy, tile).some(id => state.units[id]?.owner !== moverOwner));
}

// Only observe synchronous executor calls during major AI turns. A simulated
// lookahead invokes the very same executors but cannot spend a real action.
export function captureAIUsage<T>(
  run: () => T,
  onPurchase?: (civId: string, cost: number) => void,
  onProduction?: (state: GameState, civId: string) => void,
  onDonation?: (civId: string, amount: number) => void,
) {
  const usage = emptyUsage();
  let active = false;
  const grants = new Set<string>();
  const spies: { mockClear(): void; mockRestore(): void }[] = [];
  function record(family: Family, accepted: boolean, result?: unknown, hidden = false) {
    const row = usage[family];
    row.attempts++;
    if (accepted) row.successes++;
    else {
      row.denials++;
      if (hidden) row.hidden = (row.hidden ?? 0) + 1;
      const reason = result && typeof result === 'object' && 'reason' in result ? result.reason : undefined;
      if (typeof reason === 'string') {
        const reasons = row.reasons ??= {};
        reasons[reason] = (reasons[reason] ?? 0) + 1;
      }
    }
  }
  type Method<M, K extends keyof M> = Extract<M[K], (...args: never[]) => unknown>;
  type Args<M, K extends keyof M> = Parameters<Method<M, K>>;
  type Result<M, K extends keyof M> = ReturnType<Method<M, K>>;
  function wrap<M extends object, K extends keyof M & string>(
    module: M, key: K,
    observe: (invoke: () => Result<M, K>, ...args: Args<M, K>) => Result<M, K>,
  ) {
    const original = module[key];
    if (typeof original !== 'function') throw new Error('Missing AI executor ' + key);
    // Vitest cannot infer the callable keys on a generic module. Keep the
    // concrete export signature on both sides of this dynamic spy boundary.
    const spy = vi.spyOn(module as Record<string, (...args: unknown[]) => unknown>, String(key));
    spies.push(spy);
    spy.mockImplementation((...args) => observe(() => original(...args), ...args as Args<M, K>));
  }
  function watch<M extends object, K extends keyof M & string>(
    module: M, key: K, family: Family | ((...args: Args<M, K>) => Family),
    accepted: (result: Result<M, K>, ...args: Args<M, K>) => boolean,
    attacker?: (...args: Args<M, K>) => string,
    hidden?: (result: Result<M, K>, ...args: Args<M, K>) => boolean,
  ) {
    wrap(module, key, (invoke, ...args) => {
      const result = invoke();
      if (active) {
        const ok = accepted(result, ...args);
        record(typeof family === 'string' ? family : family(...args), ok, result, !ok && !!hidden?.(result, ...args));
        if (ok && attacker && grants.delete(attacker(...args))) usage.seize.successes++;
      }
      return result;
    });
  }
  const ok = (value: { ok: boolean }) => value.ok;
  const changed = (after: GameState, before: GameState) => after !== before;
  try {
    wrap(scheduler, 'processNonHumanMajorRound', invoke => {
      active = true;
      try { return invoke(); } finally {
        active = false;
        grants.clear();
        // Do not retain campaign states through Vitest's call history.
        for (const spy of spies) spy.mockClear();
      }
    });
    wrap(prediction, 'applyPredictedAction', invoke => {
      const prior = active;
      active = false;
      try { return invoke(); } finally { active = prior; }
    });
    // Observe before the treasury pass, so removing that entire pass still leaves the evidence.
    if (onProduction) wrap(production, 'applyAIProductionWithReport', (invoke, _state, civId) => {
      const planned = invoke();
      if (active) onProduction(planned.state, civId);
      return planned;
    });
    // #1934: the standing orders (an AI journey's walk) are AI decisions made outside its scheduler turn.
    wrap(standingOrders, 'applyStandingOrders', (invoke, _state, turn) => {
      const prior = active;
      active = turn.civ.isHuman === false;
      try { return invoke(); } finally { active = prior; }
    });
    watch(mobility, 'executeUnitMove', 'move', ok, undefined, (result, state, unitId) =>
      !result.ok && result.reason === 'occupied' && refusedByHiddenUnit(state, state.units[unitId]?.owner ?? '', result.path.slice(1)));
    // A caller that asks the resolver first executes the move it was given: refused only if the executor disagrees.
    watch(mobility, 'executeValidatedUnitMove', 'move', ok);
    watch(transport, 'loadUnitOntoTransport', 'load', ok);
    watch(transport, 'unloadUnitFromTransport', 'unload', ok, undefined, (result, state, _transportId, cargoId, destination) =>
      !result.ok && result.reason === 'destination-occupied' && refusedByHiddenUnit(state, state.units[cargoId]?.owner ?? '', [destination]));
    watch(airborne, 'executeParadrop', 'paradrop', ok);
    watch(airborne, 'executeAirAssault', 'airAssault', ok);
    watch(air, 'resolveAirStrike', 'strike', ok);
    watch(air, 'resolveReconMission', 'recon', ok);
    watch(air, 'resolvePatrolMission', 'patrol', ok);
    watch(air, 'startIntercept', 'intercept', ok);
    watch(air, 'rebaseAircraft', 'rebase', ok);
    watch(attacks, 'executeAIUnitAttack', 'attack', (result, state) => result.state !== state, (_, id) => id);
    watch(attacks, 'occupyMajorCity', 'assault', (result, state) => result.state !== state, (_, _city, id) => id);
    watch(bombard, 'resolveUnitCityBombardment', 'bombard', ok, (_, input) => input.attackerUnitId);
    watch(command, 'issueRally', 'rally', changed);
    watch(command, 'issueLastStand', 'lastStand', changed);
    watch(command, 'issueBreach', 'breach', changed);
    wrap(command, 'issueSeizeTheMoment', (invoke, before, _general, ids) => {
      const after = invoke();
      if (active) {
        if (after === before) record('seize', false);
        else for (const id of ids) {
          if (after.units[id]?.seizeGrantedBy?.turn !== before.turn || grants.has(id)) continue;
          grants.add(id);
          usage.seize.attempts++;
        }
      }
      return after;
    });
    watch(pillage, 'applyPillageToState', 'pillage', ok);
    watch(planning, 'enqueueCityProduction', 'queue', ok);
    watch(planning, 'reorderCityProductionCommand', 'reorder', ok);
    // Natural production resolves in the world phase, outside the AI scheduler.
    wrap(completion, 'completeUnitProduction', (invoke, state, input) => {
      const result = invoke();
      if (state.civilizations[input.civId]?.isHuman === false) record('complete', result.ok, result);
      return result;
    });
    watch(rush, 'rushBuyActiveProduction', 'rush', (result, _state, civId) => {
      if (result.ok) onPurchase?.(civId, result.cost);
      return result.ok;
    });
    watch(donations, 'donateToContest', 'donate', (result, _state, civId, amount) => {
      if (result.ok) onDonation?.(civId, amount);
      return result.ok;
    });
    watch(upgrades, 'applyUnitUpgradeToState', 'upgrade', result => result.upgraded);
    watch(healing, 'restUnit', 'rest', (after, before) => after !== before);
    watch(diplomacy, 'declareMajorWar', 'war', (outcome, before) => outcome.state !== before);
    watch(
      diplomacy,
      'applyDiplomaticAction',
      (_, _from, _to, action) => {
        if (action === 'declare_war') return 'war';
        if (action === 'request_peace') return 'peace';
        if (action === 'demand_tribute') return 'tribute';
        if (action === 'reabsorb_breakaway') return 'reabsorb';
        return 'treaty';
      },
      (result, before, _from, _to, action) =>
        action === 'declare_war' ? result.ok && result.state !== before : result.ok,
    );
    watch(breakaway, 'applyReabsorbBreakawayAction', 'reabsorb', ok);
    // Consent is the recipient's choice. A legal proposal counts even if declined.
    watch(diplomacy, 'proposeTreatyAgreement', (_, _from, _to, kind) => kind === 'peace' ? 'peace' : 'treaty',
      (outcome, before, from, to, kind) => outcome.state !== before ||
        diplomacy.resolveDiplomaticAction(before, from, to, kind === 'peace' ? 'request_peace' : kind).ok);
    watch(settlement, 'proposeSettlement', 'settlement', (outcome, before, from, to, terms) =>
      outcome.state !== before || settlement.validateSettlementOffer(before, from, to, terms).ok);
    watch(outposts, 'performEstablishOutpost', 'outpost', ok);
    watch(policies, 'setGovernancePolicy', 'policy', ok);
    watch(governors, 'assignGovernor', 'governor', ok);
    watch(governors, 'moveGovernor', 'relocate', ok);
    watch(missions, 'startMissionForCiv', 'mission', ok);
    watch(espionage, 'goPublicAboutIncident', 'publish', ok);
    watch(trade, 'establishQuestAwareRoute', 'route', ok);
    watch(procurement, 'setRouteProcurement', 'procurement', changed);
    watch(founding, 'foundCityInState', 'found', (result, state) => result.state !== state);
    watch(workers, 'applyWorkerAction', 'worker', ok);
    return { result: run(), usage };
  } finally {
    for (const spy of spies.reverse()) spy.mockRestore();
  }
}
