/**
 * #1985 — every action family of `docs/action-contract-inventory.md`, run against generated corpus snapshots.
 *
 * A registered family turns one frozen snapshot into probes. Each probe asks the family's preview or query
 * whether an action is offered, then runs the real executor against the SAME unchanged snapshot. Offered must
 * be accepted, and withheld must be refused (df9ffcfef was a capture the preview withheld and the executor
 * accepted). An accepted action's result must keep every `GAME_STATE_INVARIANTS` entry. The snapshot is deep
 * frozen, so an executor that writes to its input throws.
 *
 * `CORPUS_FAMILY_COVERAGE` classifies every inventory row: registered here, or deferred with a reason.
 * `corpusFamilyCoverageProblems` fails a row in neither, and a classification naming no row.
 */
import { readFileSync } from 'node:fs';
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { EventBus } from '@/core/event-bus';
import { deepFreeze } from '@/systems/published-state-freeze';
import { collectGameStateViolations, formatGameStateViolations } from '@/systems/state-invariants';
import { hexKey, mapNeighbors } from '@/systems/hex-utils';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import { getPlayerMovementRange } from '@/systems/unit-movement-explainer';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { assertRejectedByEveryExecutor } from './rejected-action-bypass';
import { getBlockingMapEntityAt } from '@/systems/unit-movement-legality';
import { resolveCityInteraction } from '@/systems/city-interaction';
import { beginMajorCityAssault, resolveMajorCityCapture } from '@/systems/city-capture-system';
import { getAttackTargets, resolveUnitVsUnitAttack } from '@/systems/attack-targeting';
import { getQueueableProductionForCity } from '@/systems/city-production-eligibility';
import { enqueueCityProduction, MAX_CITY_QUEUE_ITEMS } from '@/systems/planning-system';
import { BUILDINGS } from '@/systems/city-building-catalog';
import { TRAINABLE_UNITS } from '@/systems/city-unit-catalog';
import { getRushBuyQuote } from '@/systems/economy-system';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { applyUnitUpgradeToState, evaluateUnitUpgrade } from '@/systems/unit-upgrade-system';
import { GOVERNANCE_POLICY_DEFINITIONS } from '@/systems/governance-policy-definitions';
import { getGovernancePolicyEligibility, isGovernancePolicyActive, setGovernancePolicy } from '@/systems/governance-policy-system';
import { OFFERED_DIPLOMATIC_ACTIONS } from '@/systems/diplomacy-actions';
import { applyDiplomaticAction, declareMajorWar, getAvailableDiplomaticActions } from '@/systems/diplomacy-system';
import { canLoadUnitOntoTransport, isNavalTransportUnit, loadUnitOntoTransport } from '@/systems/transport-system';
import { isMajorCivOwner } from '@/core/owner-kind';
import { restOrder, tributeDemand } from './corpus-orders';
import { airStrike, airSupport } from './corpus-aircraft';
import { airAssault, paradrop } from './corpus-airborne';
import { commands, donations } from './corpus-commands';
import { pillage, outpost } from './corpus-tile-actions';
import { governors } from './corpus-governors';
import { tradeAssignment, routeControls } from './corpus-trade';
import { warResolution } from './corpus-war';
import { missions, goPublic } from './corpus-espionage';
import { autoExplore, journeys } from './corpus-automation';

/** One action against the frozen snapshot: what the preview says, and what the executor did. */
export interface CorpusProbe {
  /** Ordering unit for families that must exercise every independent walker. */
  walkerId?: string;
  /** Optional per-action coverage for families with multiple transitions. */
  action?: string;
  /** Actor, family and action, so a failure can be reproduced. */
  label: string;
  offered: boolean;
  /** Runs the executor. `state` is its result when it accepted. */
  execute: () => { ok: boolean; state?: GameState; reason?: string };
}

export interface CorpusActionFamily {
  /** The inventory row's name, up to its first " (". */
  family: string;
  probes: (state: GameState, actorId: string) => CorpusProbe[];
}

type Execution = ReturnType<CorpusProbe['execute']>;

const silentBus = () => new EventBus();

function ownUnits(state: GameState, actorId: string): Unit[] {
  return Object.values(state.units).filter(unit => unit.owner === actorId && !unit.transportId && !unit.airBase);
}

function ownCityIds(state: GameState, actorId: string): string[] {
  return Object.values(state.cities).filter(city => city.owner === actorId).map(city => city.id);
}

function majorIds(state: GameState): string[] {
  return Object.keys(state.civilizations).filter(id => isMajorCivOwner(id) && !state.civilizations[id]?.isEliminated);
}

const at = (coord: HexCoord) => `(${coord.q},${coord.r})`;

export const movement: CorpusActionFamily = {
  family: 'Ordinary movement',
  probes: (state, actorId) => {
    const actor = moveActor(state, actorId);
    const occupiedBy = new Map<string, string[]>();
    for (const other of Object.values(state.units)) {
      if (other.transportId || other.airBase) continue;
      const key = hexKey(other.position);
      occupiedBy.set(key, [...(occupiedBy.get(key) ?? []), other.owner]);
    }
    return ownUnits(state, actorId).flatMap(unit => {
      const range = getMovementRangeDetails(state, unit.id);
      const preview = actor === 'player' ? getPlayerMovementRange(state, unit.id, range) : range;
      const offered = new Set(preview.reachable.map(hexKey));
      // Try even distant tiles withheld from the player, plus every neighbouring denial.
      const candidates = new Map<string, HexCoord>();
      for (const coord of [...range.reachable, ...mapNeighbors(state.map, unit.position)]) candidates.set(hexKey(coord), coord);
      return [...candidates.values()].flatMap((coord): CorpusProbe[] => {
        const label = `${actorId} moves ${unit.type} ${unit.id} to ${at(coord)}`;
        const blocker = getBlockingMapEntityAt(state, unit, coord);
        // A city or camp may be an assault tap. Ordinary arrival must still fail for every actor.
        if (blocker) return [{
          label,
          action: blocker.reason,
          offered: false,
          execute: () => {
            assertRejectedByEveryExecutor(label, (['player', 'ai', 'automation'] as const).map(source => ({
              executor: source,
              attempt: () => executeUnitMove(state, unit.id, coord, { actor: source, civId: actorId, bus: silentBus() }),
            })), blocker.reason);
            return { ok: false, reason: blocker.reason };
          },
        }];
        // Foreign units in the range are attack taps, covered by the attack family.
        if (occupiedBy.get(hexKey(coord))?.some(owner => owner !== actorId)) return [];
        return [{
          label,
          offered: offered.has(hexKey(coord)),
          execute: (): Execution => {
            const result = executeUnitMove(state, unit.id, coord, { actor, civId: actorId, bus: silentBus() });
            return result.ok ? { ok: true, state: result.state } : { ok: false, reason: result.reason };
          },
        }];
      });
    });
  },
};

/** A human seat moves as the player (one step at a time into unexplored land); everyone else as the AI. */
function moveActor(state: GameState, civId: string): 'player' | 'ai' {
  return state.civilizations[civId]?.isHuman ? 'player' : 'ai';
}

export const cityAssault: CorpusActionFamily = {
  family: 'City assault / capture / bombard / hold siege',
  probes: (state, actorId) => ownUnits(state, actorId).flatMap(unit => Object.values(state.cities)
    .filter(city => city.owner !== actorId && isMajorCivOwner(city.owner))
    .filter(city => mapNeighbors(state.map, unit.position).some(coord => hexKey(coord) === hexKey(city.position)))
    .map(city => {
      const offered = resolveCityInteraction(state, unit, city).available.some(action => action.kind === 'capture');
      const based = Object.values(state.units).some(u => u.airBase?.kind === 'city' && u.airBase.cityId === city.id);
      return {
        action: based ? 'airfield' : undefined,
        label: `${actorId} ${unit.type} ${unit.id} captures ${city.owner}'s ${city.id}`,
        offered,
        execute: (): Execution => {
          const bus = silentBus();
          const result = beginMajorCityAssault(state, unit.id, city.id, { actor: 'player', civId: actorId, bus });
          // Counter-fire resolves an accepted attack. A successful advance is
          // transient until the player chooses the city's disposition.
          if (!result.ok) return result.reason === 'repelled-by-city-defense'
            ? { ok: true, state: result.state } : { ok: false, reason: result.reason };
          const capture = resolveMajorCityCapture(result.state, city.id, actorId, 'occupy', state.turn, bus);
          return { ok: true, state: capture.state };
        },
      };
    })),
};

const unitAttack: CorpusActionFamily = {
  family: 'Unit attack',
  probes: (state, actorId) => ownUnits(state, actorId).flatMap(unit => getAttackTargets(state, unit)
    .flatMap(target => target.result.targetType === 'unit' ? [target.result.targetUnitId] : [])
    .map(defenderId => ({
      label: `${actorId} ${unit.type} ${unit.id} attacks ${defenderId}`,
      offered: true,
      execute: (): Execution => {
        const result = resolveUnitVsUnitAttack(state, unit, state.units[defenderId]);
        return result.ok ? { ok: true } : { ok: false, reason: result.reason };
      },
    }))),
};

const productionQueue: CorpusActionFamily = {
  family: 'Production queue add / reorder',
  probes: (state, actorId) => ownCityIds(state, actorId).flatMap(cityId => {
    const queueable = getQueueableProductionForCity(state, cityId);
    const offered = new Set([...(queueable?.buildings ?? []).map(b => b.id), ...(queueable?.units ?? []).map(u => u.type)]);
    const queue = state.cities[cityId]?.productionQueue ?? [];
    const hasRoom = queue.length < MAX_CITY_QUEUE_ITEMS;
    return [...Object.keys(BUILDINGS), ...TRAINABLE_UNITS.map(entry => entry.type)]
      .map(itemId => ({
        label: `${actorId} queues ${itemId} in ${cityId}`,
        // The Build tab lists what the city may build; a duplicate or a full queue is refused with its own copy.
        offered: offered.has(itemId) && hasRoom && !(isOneTimeBuilding(itemId) && queue.includes(itemId)),
        execute: (): Execution => {
          const result = enqueueCityProduction(state, cityId, itemId);
          if (result.ok) return { ok: true, state: result.state };
          return { ok: false, reason: result.reason };
        },
      }));
  }),
};

/** The enqueue dedup rule: a building that persists is queued once; a unit or a consumed building may repeat. */
function isOneTimeBuilding(itemId: string): boolean {
  const building = BUILDINGS[itemId];
  return Boolean(building && !building.consumedOnCompletion);
}

const rushBuy: CorpusActionFamily = {
  family: 'Rush-buy',
  probes: (state, actorId) => ownCityIds(state, actorId).map(cityId => {
    const quote = getRushBuyQuote(state, actorId, cityId);
    return {
      label: `${actorId} rush-buys ${quote.itemId ?? 'nothing'} in ${cityId}`,
      offered: quote.available,
      execute: (): Execution => {
        const result = rushBuyActiveProduction(state, actorId, cityId, silentBus());
        return result.success ? { ok: true, state: result.state } : { ok: false, reason: result.reason };
      },
    };
  }),
};

const unitUpgrade: CorpusActionFamily = {
  family: 'Unit upgrade',
  probes: (state, actorId) => ownUnits(state, actorId).flatMap(unit => {
    const target = TRAINABLE_UNITS.find(entry => entry.type === unit.type)?.upgradesTo as UnitType | undefined;
    if (!target) return [];
    return [{
      label: `${actorId} upgrades ${unit.type} ${unit.id} to ${target}`,
      offered: evaluateUnitUpgrade(state, unit.id, target).canUpgrade,
      execute: (): Execution => {
        const result = applyUnitUpgradeToState(state, unit.id, target);
        return result.upgraded ? { ok: true, state: result.state } : { ok: false, reason: result.reason };
      },
    }];
  }),
};

const governancePolicy: CorpusActionFamily = {
  family: 'Governance policy',
  probes: (state, actorId) => GOVERNANCE_POLICY_DEFINITIONS.map(({ id }) => {
    const enabled = !isGovernancePolicyActive(state, actorId, id);
    return {
      label: `${actorId} ${enabled ? 'adopts' : 'repeals'} ${id}`,
      offered: getGovernancePolicyEligibility(state, actorId, id, enabled).ok,
      execute: (): Execution => {
        const result = setGovernancePolicy(state, actorId, id, enabled);
        return result.success ? { ok: true, state: result.state } : { ok: false, reason: result.message };
      },
    };
  }),
};

const diplomaticActions: CorpusActionFamily = {
  family: 'Diplomatic actions / requests',
  probes: (state, actorId) => majorIds(state).filter(id => id !== actorId).flatMap(targetId => {
    const offered = new Set(getAvailableDiplomaticActions(state, actorId, targetId));
    return OFFERED_DIPLOMATIC_ACTIONS.map(action => ({
      label: `${actorId} → ${targetId}: ${action}`,
      offered: offered.has(action),
      execute: (): Execution => {
        const result = applyDiplomaticAction(state, actorId, targetId, action, silentBus());
        return result.ok ? { ok: true, state: result.state } : { ok: false, reason: result.reason };
      },
    }));
  }),
};

const transportLoad: CorpusActionFamily = {
  family: 'Transport load / unload',
  probes: (state, actorId) => {
    const units = ownUnits(state, actorId);
    return units.filter(isNavalTransportUnit).flatMap(transport => units
      .filter(unit => unit.id !== transport.id && !isNavalTransportUnit(unit))
      .filter(unit => hexKey(unit.position) === hexKey(transport.position)
        || mapNeighbors(state.map, transport.position).some(coord => hexKey(coord) === hexKey(unit.position)))
      .map(unit => ({
        label: `${actorId} loads ${unit.type} ${unit.id} onto ${transport.id}`,
        offered: canLoadUnitOntoTransport(state, unit.id, transport.id).ok,
        execute: (): Execution => {
          const result = loadUnitOntoTransport(state, unit.id, transport.id);
          return result.ok ? { ok: true, state: result.state } : { ok: false, reason: result.reason };
        },
      })));
  },
};

export const CORPUS_ACTION_FAMILIES: readonly CorpusActionFamily[] = [
  movement, cityAssault, unitAttack, productionQueue, rushBuy, unitUpgrade, governancePolicy, diplomaticActions,
  transportLoad, restOrder, tributeDemand, warResolution, missions, goPublic,
  pillage, outpost, commands, donations, paradrop, airAssault, airStrike, airSupport,
  governors, tradeAssignment, routeControls, autoExplore, journeys,
];

/**
 * Every inventory row, keyed by its name up to the first " (": registered, or deferred with the reason the
 * corpus cannot probe it yet. A new row fails `corpusFamilyCoverageProblems` until it is classified here.
 */
export const CORPUS_FAMILY_COVERAGE: Readonly<Record<string, { registered: true } | { deferred: string }>> = {
  'Ordinary movement': { registered: true },
  'Transport load / unload': { registered: true },
  'Paradrop': { registered: true },
  'Air assault': { registered: true },
  'Unit attack': { registered: true },
  'City assault / capture / bombard / hold siege': { registered: true },
  'Pillage': { registered: true },
  'Production queue add / reorder': { registered: true },
  'Production completion': { deferred: 'a turn-time transition with no offer; processTurn exercises it every corpus round' },
  'Rush-buy': { registered: true },
  'Grand Contest donation': { registered: true },
  'Authored freight investment': { deferred: 'a DEV scenario comparison with no player or AI executor in a generated game' },
  'Unit upgrade': { registered: true },
  'Rest order': { registered: true },
  'Diplomatic actions / requests': { registered: true },
  'Tribute demand': { registered: true },
  'War declaration / peace / settlement': { registered: true },
  'Great General abilities': { registered: true },
  'Air strike': { registered: true },
  'Air recon / patrol / intercept stance / rebase': { registered: true },
  'Auto-explore': { registered: true },
  'Journey / automation orders': { registered: true },
  'Expedition outpost': { registered: true },
  'Governance policy': { registered: true },
  'Governor assignment': { registered: true },
  'Espionage missions': { registered: true },
  'Go public about a traced incident': { registered: true },
  'Trade route assignment': { registered: true },
  'Instant resource purchase': { deferred: 'contained: the panel wires no purchase callback, so there is no executor to probe' },
  'Trade route owner controls': { registered: true },
};

const INVENTORY = 'docs/action-contract-inventory.md';

/** The family names of the inventory's table, each up to its first " (". */
export function readInventoryFamilies(markdown = readFileSync(INVENTORY, 'utf8')): string[] {
  const lines = markdown.split('\n');
  const header = lines.findIndex(line => line.startsWith('| Action family |'));
  if (header < 0) throw new Error(`${INVENTORY}: no "| Action family |" table`);
  const rows: string[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const name = line.split('|')[1]?.trim() ?? '';
    rows.push(name.split(' (')[0] ?? name);
  }
  return rows;
}

export function corpusFamilyCoverageProblems(
  inventory: readonly string[],
  coverage: Readonly<Record<string, { registered: true } | { deferred: string }>> = CORPUS_FAMILY_COVERAGE,
  families: readonly CorpusActionFamily[] = CORPUS_ACTION_FAMILIES,
): string[] {
  const problems: string[] = [];
  for (const row of inventory) {
    if (!Object.hasOwn(coverage, row)) problems.push(`inventory family "${row}" is neither registered nor deferred in CORPUS_FAMILY_COVERAGE`);
  }
  for (const [name, entry] of Object.entries(coverage)) {
    if (!inventory.includes(name)) problems.push(`CORPUS_FAMILY_COVERAGE names "${name}", which is not an inventory family`);
    const isRegistered = families.some(family => family.family === name);
    if ('registered' in entry && !isRegistered) problems.push(`"${name}" is marked registered but CORPUS_ACTION_FAMILIES has no such family`);
    if ('deferred' in entry && isRegistered) problems.push(`"${name}" is registered but still marked deferred`);
  }
  return problems;
}

/** Per family, how many offered and withheld probes the corpus produced: a family the corpus never offers is vacuous. */
export type CorpusFamilyTally = Map<string, { offered: number; withheld: number }>;

/**
 * Registered families the whole corpus never offers, with why. Two-way: a registered family missing here must be
 * offered at least once, and a family listed here that starts being offered fails until it is removed, so the
 * table never hides coverage the corpus has gained.
 */
export const CORPUS_KNOWN_VACUOUS: Readonly<Record<string, string>> = {
  'Transport load / unload': 'no corpus civilization builds a naval transport by round 160',
};

export function corpusVacuityProblems(
  tally: CorpusFamilyTally,
  knownVacuous: Readonly<Record<string, string>> = CORPUS_KNOWN_VACUOUS,
  families: readonly CorpusActionFamily[] = CORPUS_ACTION_FAMILIES,
): string[] {
  const problems: string[] = [];
  for (const { family } of families) {
    const offered = tally.get(family)?.offered ?? 0;
    const expectedVacuous = Object.hasOwn(knownVacuous, family);
    if (offered === 0 && !expectedVacuous) problems.push(`"${family}" was never offered across the corpus: its coverage is vacuous`);
    if (offered > 0 && expectedVacuous) problems.push(`"${family}" is in CORPUS_KNOWN_VACUOUS but was offered ${offered} times: remove it from the table`);
  }
  for (const name of Object.keys(knownVacuous)) {
    if (!families.some(family => family.family === name)) problems.push(`CORPUS_KNOWN_VACUOUS names "${name}", which is not a registered family`);
  }
  return problems;
}

/**
 * Runs every probe of every family for every living major civilization against `snapshot`, collecting every
 * disagreement rather than stopping at the first.
 */
export function runCorpusActionFamilies(
  snapshot: GameState,
  context: string,
  tally: CorpusFamilyTally,
  families: readonly CorpusActionFamily[] = CORPUS_ACTION_FAMILIES,
): string[] {
  const state = deepFreeze(structuredClone(snapshot));
  const failures: string[] = [];
  for (const family of families) {
    const counts = tally.get(family.family) ?? { offered: 0, withheld: 0 };
    tally.set(family.family, counts);
    for (const actorId of majorIds(state)) {
      const probes = family.probes(state, actorId);
      if (family === autoExplore || family === journeys) {
        const covered = new Set(probes.map(probe => probe.walkerId));
        for (const unit of ownUnits(state, actorId)) {
          if (!covered.has(unit.id)) failures.push(`${context}: ${family.family}: ${actorId} skipped ${unit.id}`);
        }
      }
      for (const probe of probes) {
        if (probe.offered) counts.offered += 1; else counts.withheld += 1;
        if (probe.action) {
          const key = family.family + ': ' + probe.action;
          const action = tally.get(key) ?? { offered: 0, withheld: 0 };
          action[probe.offered ? 'offered' : 'withheld'] += 1;
          tally.set(key, action);
        }
        let result: Execution;
        try {
          result = probe.execute();
        } catch (error) {
          failures.push(`${context}: ${family.family}: ${probe.label} threw ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (probe.offered && !result.ok) {
          failures.push(`${context}: ${family.family}: offered ${probe.label}, but the executor refused (${result.reason ?? 'no reason'})`);
        } else if (!probe.offered && result.ok) {
          failures.push(`${context}: ${family.family}: withheld ${probe.label}, but the executor accepted it`);
        } else if (result.ok && result.state) {
          const violations = collectGameStateViolations(result.state);
          if (violations.length > 0) {
            failures.push(`${context}: ${family.family}: ${probe.label} broke ${formatGameStateViolations(violations)}`);
          }
        }
      }
    }
  }
  return failures;
}

/** The snapshot with every pair of living major civilizations at war, through the real war declaration. */
export function atWarVariant(snapshot: GameState): GameState {
  let state = structuredClone(snapshot);
  const ids = majorIds(state);
  for (const [index, attacker] of ids.entries()) {
    for (const defender of ids.slice(index + 1)) state = declareMajorWar(state, attacker, defender);
  }
  return state;
}
