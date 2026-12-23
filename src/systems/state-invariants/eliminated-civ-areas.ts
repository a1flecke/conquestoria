import { requireIndex } from '@/systems/record-entry';
import type { GameState } from '@/core/types';
import type { MajorCivPlanPortfolio } from '@/core/types/ai';
import { invariantViolated } from './invariant-support';

/**
 * #1001 — the declared catalogue of every `GameState` area, classified by what
 * an `isEliminated` civilization may still appear in.
 *
 * Once `civ.isEliminated === true` it retains **no live owned entities and no
 * active obligations**. `eliminateCivilization`
 * (`src/systems/civilization-elimination-system.ts`) is ~130 lines of
 * hand-written teardown across a dozen areas, and nothing enumerated every
 * `GameState` field to prove each is clean — so a new subsystem could be added
 * with no teardown line and no test would notice.
 *
 * This map is that enumeration. It is `Record<keyof GameState, EliminatedCivArea>`,
 * so **adding a `GameState` field is a compile error until it is classified
 * here**, and `eliminated-civ-invariant.test.ts` re-checks the coverage at
 * runtime against a live state's keys.
 *
 * Three kinds:
 *  - `teardown`   — a live reference to an eliminated civ here is a bug; `scan`
 *                   returns the offending descriptions. This is the set
 *                   `eliminateCivilization` must keep clean.
 *  - `historical` — a reference to an eliminated civ here is an **intentional,
 *                   permanent record** ("civ X discovered wonder Y", "civ X
 *                   built wonder Z", a chronicle). Never deleted, only
 *                   classified; `eliminated-civ-invariant.test.ts` asserts each
 *                   such record survives elimination.
 *  - `structural` — the area's shape cannot carry a civ id / owned-entity id at
 *                   all (`turn`, `map`, `settings`, `idCounters`, …).
 */

export type EliminatedCivScanContext = {
  /** Every `civ.isEliminated` id. */
  readonly eliminated: ReadonlySet<string>;
  /** Ids present in `state.units` — anything else referenced as a unit is dangling. */
  readonly liveUnitIds: ReadonlySet<string>;
};

export type EliminatedCivArea =
  | { kind: 'structural'; why: string }
  | { kind: 'historical'; why: string }
  | { kind: 'teardown'; why: string; scan: (state: GameState, ctx: EliminatedCivScanContext) => string[] };

const isEliminatedId = (id: string | null | undefined, ctx: EliminatedCivScanContext): boolean =>
  typeof id === 'string' && ctx.eliminated.has(id);

/** First segment of a `${civId}:${rest}` composite key. */
const compositeCivId = (key: string): string => requireIndex(key.split(':', 1), 0);

/**
 * Every unit reference a `MajorCivPlanPortfolio` can hold — an assigned unit
 * on the primary plan or a defense plan, or an `upgradeRoutesByUnitId` key —
 * must resolve to a unit that both exists AND is still owned by that
 * portfolio's own civ. Existence alone is not enough (#1081): a unit can
 * change owner mid-game without being destroyed — see
 * `combat-reward-system.ts`'s "prize crew" capture, which flips `unit.owner`
 * on a captured unit in place. This is the single scan shared by
 * `ELIMINATED_CIV_AREAS.opponentAI` below (elimination teardown — only runs
 * when at least one civ is eliminated) and
 * `assertOpponentAIPortfolioIntegrity` in `relationship-invariants.ts` (the
 * general, always-on check for every living civ's portfolio, every round) —
 * one scan, two callers, rather than the duplicated logic #1081 asked to
 * avoid.
 */
export function scanOpponentAIPortfolioDanglingUnitRefs(
  state: GameState,
  ownerId: string,
  portfolio: MajorCivPlanPortfolio,
  liveUnitIds: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  const describeInvalid = (unitId: string): string | null => {
    if (!liveUnitIds.has(unitId)) return 'does not exist';
    const owner = state.units[unitId]?.owner;
    if (owner !== ownerId) return `is now owned by "${owner ?? 'nobody'}"`;
    return null;
  };

  const plans = [
    portfolio.primaryPlan,
    ...(portfolio.secondaryPlans ?? []),
    ...Object.values(portfolio.defensePlansByCityId ?? {}),
  ].filter(Boolean);
  for (const plan of plans) {
    for (const unitId of plan!.assignedUnitIds ?? []) {
      const reason = describeInvalid(unitId);
      if (reason) problems.push(`opponentAI portfolio for "${ownerId}" assigns unit "${unitId}" which ${reason}`);
    }
  }
  for (const unitId of Object.keys(portfolio.upgradeRoutesByUnitId ?? {})) {
    const reason = describeInvalid(unitId);
    if (reason) problems.push(`opponentAI portfolio for "${ownerId}" routes an upgrade for unit "${unitId}" which ${reason}`);
  }
  return problems;
}

/** Flag an eliminated-civ id that survives anywhere inside an opaque JSON blob. */
const jsonMentionsEliminated = (value: unknown, ctx: EliminatedCivScanContext, label: string): string[] => {
  if (value == null) return [];
  const json = JSON.stringify(value);
  return [...ctx.eliminated].filter(id => json.includes(`"${id}"`)).map(id => `${label} still references eliminated civ "${id}"`);
};

export const ELIMINATED_CIV_AREAS: Record<keyof GameState, EliminatedCivArea> = {
  // --- structural: no civ id / owned-entity id can live here -----------------
  turn: { kind: 'structural', why: 'a number' },
  era: { kind: 'structural', why: 'a number' },
  saveSchemaVersion: { kind: 'structural', why: 'persistence metadata' },
  gameId: { kind: 'structural', why: 'a seed-derived id' },
  playthroughId: { kind: 'structural', why: 'save-slot bookkeeping' },
  gameTitle: { kind: 'structural', why: 'a display string' },
  opponentChallenge: { kind: 'structural', why: 'a difficulty enum' },
  pendingOpponentChallenge: { kind: 'structural', why: 'a difficulty enum' },
  map: { kind: 'structural', why: 'terrain; tile ownership is derived from cities, not civ-keyed here' },
  settings: { kind: 'structural', why: 'game options; customCivilizations are definitions, not live civs' },
  idCounters: { kind: 'structural', why: 'monotonic counters' },
  tutorial: { kind: 'structural', why: 'tutorial step bookkeeping' },
  gameOver: { kind: 'structural', why: 'a boolean' },
  gameOverReason: { kind: 'structural', why: 'an enum' },
  mapScript: { kind: 'structural', why: 'an enum' },
  startPlacementMode: { kind: 'structural', why: 'start-placement bookkeeping' },
  barbarianCamps: { kind: 'structural', why: 'barbarian-owned; no major-civ id' },
  barbarianCampPressure: { kind: 'structural', why: 'keyed by camp id' },
  tribalVillages: { kind: 'structural', why: 'unowned map features' },
  reconReveals: { kind: 'structural', why: 'transient tile reveals' },
  patrolReveals: { kind: 'structural', why: 'transient tile reveals' },
  networkCivicPressureByCity: { kind: 'structural', why: 'keyed by city id; a dead civ has no cities (the city-roster invariant owns orphan city ids)' },
  cityFaith: { kind: 'structural', why: 'keyed by city id; a dead civ has no cities (the city-roster invariant owns orphan city ids)' },
  minorCivRegionalCooldowns: {
    kind: 'teardown',
    why: 'a regional-coalition cooldown against a dead major civ has no adversary',
    scan: (state, ctx) => Object.entries(state.minorCivRegionalCooldowns ?? {})
      .filter(([, c]) => isEliminatedId((c as { targetCivId?: string }).targetCivId, ctx))
      .map(([id]) => `minorCivRegionalCooldowns["${id}"] still targets an eliminated civ`),
  },
  minorCivLeagues: { kind: 'structural', why: 'league charters keyed by league id; membership is minor civs only' },
  legendaryWonderAvailability: { kind: 'structural', why: 'keyed by wonder id; a status enum, no civ id' },

  // --- teardown: eliminateCivilization must keep these clean -----------------
  currentPlayer: {
    kind: 'teardown',
    why: 'turn cycling must never hand the turn to an eliminated civ; a finished game has no turn to hand, and its defeat is shown to the viewer who lost (#1693)',
    scan: (state, ctx) => !state.gameOver && isEliminatedId(state.currentPlayer, ctx) ? [`currentPlayer is the eliminated civ "${state.currentPlayer}"`] : [],
  },
  winner: {
    kind: 'teardown',
    why: 'an eliminated civ cannot be the winner',
    scan: (state, ctx) => isEliminatedId(state.winner, ctx) ? [`winner is the eliminated civ "${state.winner}"`] : [],
  },
  winners: {
    kind: 'teardown',
    why: 'an eliminated civ cannot be a co-winner',
    scan: (state, ctx) => (state.winners ?? [])
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `winners still lists eliminated civ "${id}"`),
  },
  legacyVictory: {
    kind: 'historical',
    why: 'permanent chronicle of Legacy Victory milestones reached during the campaign',
  },
  civilizations: {
    kind: 'teardown',
    why: 'the dead civ owns no cities/units/wars/treaties/relationships/events/vassalage/war-goals; no other civ references it, including satelliteSurveillanceTargets',
    scan: (state, ctx) => {
      const problems: string[] = [];
      for (const civId of ctx.eliminated) {
        const civ = state.civilizations[civId];
        if (!civ) continue;
        if (civ.cities.length > 0) problems.push(`eliminated civ "${civId}" has a non-empty city roster`);
        if (civ.units.length > 0) problems.push(`eliminated civ "${civId}" has a non-empty unit roster`);
        const d = civ.diplomacy;
        if ((d?.atWarWith ?? []).length > 0) problems.push(`eliminated civ "${civId}" still lists wars: ${d!.atWarWith.join(', ')}`);
        if ((d?.treaties ?? []).length > 0) problems.push(`eliminated civ "${civId}" still holds ${d!.treaties.length} treaty record(s)`);
        if (Object.keys(d?.relationships ?? {}).length > 0) problems.push(`eliminated civ "${civId}" still holds relationship records`);
        if ((d?.events ?? []).length > 0) problems.push(`eliminated civ "${civId}" still holds ${d!.events.length} diplomacy event(s)`);
        if (d?.vassalage?.overlord) problems.push(`eliminated civ "${civId}" still has an overlord (${d.vassalage.overlord})`);
        if ((d?.vassalage?.vassals ?? []).length > 0) problems.push(`eliminated civ "${civId}" still has vassals: ${d!.vassalage!.vassals.join(', ')}`);
        if ((d?.vassalage?.protectionTimers ?? []).length > 0) problems.push(`eliminated civ "${civId}" still has vassalage protection timers`);
        if (Object.keys(d?.warGoals ?? {}).length > 0) problems.push(`eliminated civ "${civId}" still holds war-goal records`);
      }
      for (const [otherId, other] of Object.entries(state.civilizations)) {
        if (ctx.eliminated.has(otherId)) continue;
        const d = other.diplomacy;
        for (const deadId of ctx.eliminated) {
          if ((d?.atWarWith ?? []).includes(deadId)) problems.push(`${otherId} is still at war with eliminated civ "${deadId}"`);
          if (Object.hasOwn(d?.relationships ?? {}, deadId)) problems.push(`${otherId} still has a relationship record for eliminated civ "${deadId}"`);
          if ((d?.events ?? []).some(e => e.otherCiv === deadId)) problems.push(`${otherId} still has a diplomacy event referencing eliminated civ "${deadId}"`);
          if ((d?.treaties ?? []).some(t => t.civA === deadId || t.civB === deadId)) problems.push(`${otherId} still has a treaty with eliminated civ "${deadId}"`);
          if (d?.vassalage?.overlord === deadId) problems.push(`${otherId} still has eliminated civ "${deadId}" as overlord`);
          if ((d?.vassalage?.vassals ?? []).includes(deadId)) problems.push(`${otherId} still has eliminated civ "${deadId}" as a vassal`);
          if ((d?.vassalage?.protectionTimers ?? []).some(timer => timer.attackerCivId === deadId)) problems.push(`${otherId} still has a vassalage protection timer against eliminated civ "${deadId}"`);
          if (Object.hasOwn(other.satelliteSurveillanceTargets ?? {}, deadId)) problems.push(`${otherId} still surveils eliminated civ "${deadId}"`);
          if (Object.hasOwn(d?.warGoals ?? {}, deadId)) problems.push(`${otherId} still holds a war-goal record against eliminated civ "${deadId}"`);
        }
      }
      return problems;
    },
  },
  units: {
    kind: 'teardown',
    why: 'no unit is owned by an eliminated civ',
    scan: (state, ctx) => Object.values(state.units)
      .filter(u => ctx.eliminated.has(u.owner))
      .map(u => `unit "${u.id}" is still owned by eliminated civ "${u.owner}"`),
  },
  cities: {
    kind: 'teardown',
    why: 'no city is owned by an eliminated civ',
    scan: (state, ctx) => Object.values(state.cities)
      .filter(c => ctx.eliminated.has(c.owner))
      .map(c => `city "${c.id}" is still owned by eliminated civ "${c.owner}"`),
  },
  embargoes: {
    kind: 'teardown',
    why: 'a dead civ is neither an embargo target nor a participant',
    scan: (state, ctx) => {
      const problems: string[] = [];
      for (const e of state.embargoes ?? []) {
        if (isEliminatedId(e.targetCivId, ctx)) problems.push(`embargo still targets eliminated civ "${e.targetCivId}"`);
        for (const p of e.participants) if (isEliminatedId(p, ctx)) problems.push(`embargo still lists eliminated civ "${p}" as a participant`);
      }
      return problems;
    },
  },
  defensiveLeagues: {
    kind: 'teardown',
    why: 'a dead civ is not a league member',
    scan: (state, ctx) => (state.defensiveLeagues ?? [])
      .flatMap(l => l.members.filter(m => ctx.eliminated.has(m)).map(m => `defensive league "${l.id}" still lists eliminated civ "${m}"`)),
  },
  pendingDiplomacyRequests: {
    kind: 'teardown',
    why: 'no pending request is to or from a dead civ',
    scan: (state, ctx) => (state.pendingDiplomacyRequests ?? [])
      .filter(r => isEliminatedId(r.fromCivId, ctx) || isEliminatedId(r.toCivId, ctx))
      .map(r => `pending diplomacy request ${r.fromCivId}->${r.toCivId} still involves an eliminated civ`),
  },
  borderConfrontations: {
    kind: 'teardown',
    why: 'no border confrontation is to or from a dead civ',
    scan: (state, ctx) => (state.borderConfrontations ?? [])
      .filter(r => isEliminatedId(r.hostCivId, ctx) || isEliminatedId(r.intruderCivId, ctx))
      .map(r => `border confrontation ${r.hostCivId}->${r.intruderCivId} still involves an eliminated civ`),
  },
  pendingEvents: {
    kind: 'teardown',
    why: 'the dead civ has no event queue and no other queue references it',
    scan: (state, ctx) => {
      const problems: string[] = [];
      for (const [civId, events] of Object.entries(state.pendingEvents ?? {})) {
        if (ctx.eliminated.has(civId)) { problems.push(`pendingEvents still has a queue for eliminated civ "${civId}"`); continue; }
        for (const ev of events) {
          const ref = (ev as { otherCiv?: string; civId?: string }).otherCiv ?? (ev as { civId?: string }).civId;
          if (isEliminatedId(ref, ctx)) problems.push(`${civId}'s pendingEvents still references eliminated civ "${ref}"`);
        }
      }
      return problems;
    },
  },
  espionage: {
    kind: 'teardown',
    why: 'own espionage state deleted; foreign spies retargeted; detectedThreats / activeInterrogations filtered',
    scan: (state, ctx) => {
      const problems: string[] = [];
      for (const [civId, esp] of Object.entries(state.espionage ?? {})) {
        if (ctx.eliminated.has(civId)) { problems.push(`espionage still has state for eliminated civ "${civId}"`); continue; }
        for (const [spyId, spy] of Object.entries(esp.spies ?? {})) {
          if (isEliminatedId(spy.targetCivId, ctx)) problems.push(`${civId}'s spy "${spyId}" still targets eliminated civ "${spy.targetCivId}"`);
        }
        for (const threat of Object.values(esp.detectedThreats ?? {})) {
          const ref = (threat as { foreignCivId?: string }).foreignCivId;
          if (isEliminatedId(ref, ctx)) problems.push(`${civId}'s detectedThreats still references eliminated civ "${ref}"`);
        }
        for (const interrogation of Object.values(esp.activeInterrogations ?? {})) {
          const ref = (interrogation as { spyOwner?: string }).spyOwner;
          if (isEliminatedId(ref, ctx)) problems.push(`${civId}'s activeInterrogations still references eliminated civ "${ref}"`);
        }
      }
      return problems;
    },
  },
  opponentAI: {
    kind: 'teardown',
    why: 'majorCivs / pressureByCiv / nationalIntentByCiv key deleted; every portfolio scrubbed of removed unit ids; barbarianHomeCampByUnitId filtered',
    scan: (state, ctx) => {
      const problems: string[] = [];
      const ai = state.opponentAI;
      if (!ai) return problems;
      for (const deadId of ctx.eliminated) {
        if (Object.hasOwn(ai.majorCivs ?? {}, deadId)) problems.push(`opponentAI.majorCivs still has a portfolio for eliminated civ "${deadId}"`);
        if (Object.hasOwn(ai.pressureByCiv ?? {}, deadId)) problems.push(`opponentAI.pressureByCiv still has an entry for eliminated civ "${deadId}"`);
        if (Object.hasOwn(ai.nationalIntentByCiv ?? {}, deadId)) problems.push(`opponentAI.nationalIntentByCiv still has an entry for eliminated civ "${deadId}"`);
      }
      const dangling = (id: string): boolean => !ctx.liveUnitIds.has(id);
      for (const [ownerId, portfolio] of Object.entries(ai.majorCivs ?? {})) {
        problems.push(...scanOpponentAIPortfolioDanglingUnitRefs(state, ownerId, portfolio, ctx.liveUnitIds));
      }
      for (const unitId of Object.keys(ai.barbarianHomeCampByUnitId ?? {})) {
        if (dangling(unitId)) problems.push(`opponentAI.barbarianHomeCampByUnitId still references removed unit "${unitId}"`);
      }
      return problems;
    },
  },
  marketplace: {
    kind: 'teardown',
    why: 'trade routes and purchased-resource entries for a dead civ are removed',
    scan: (state, ctx) => {
      const problems: string[] = [];
      const m = state.marketplace;
      if (!m) return problems;
      for (const route of m.tradeRoutes ?? []) {
        if (isEliminatedId(route.foreignCivId, ctx)) problems.push(`trade route "${route.id}" still names eliminated civ "${route.foreignCivId}"`);
      }
      for (const entry of m.purchasedResources ?? []) {
        if (isEliminatedId(entry.civId, ctx)) problems.push(`purchasedResources still has an entry for eliminated civ "${entry.civId}"`);
      }
      for (const route of m.tradeRoutes ?? []) {
        if (route.manifest && isEliminatedId(route.manifest.ownerCivId, ctx)) {
          problems.push(`trade route "${route.id}" still owns a manifest for eliminated civ "${route.manifest.ownerCivId}"`);
        }
      }
      return problems;
    },
  },
  commercePermissions: {
    kind: 'teardown',
    why: 'commerce permissions (#1499 MR02) belong to a living civ: route allowances and resource-export grants naming a dead civ are dropped by elimination',
    scan: (state, ctx) => {
      const problems: string[] = [];
      const permissions = state.commercePermissions;
      if (!permissions) return problems;
      for (const allowance of permissions.routeAllowances ?? []) {
        if (isEliminatedId(allowance.civId, ctx)) problems.push(`route allowance "${allowance.routeId}" still names eliminated civ "${allowance.civId}"`);
      }
      for (const grant of permissions.resourceExportGrants ?? []) {
        if (isEliminatedId(grant.grantorCivId, ctx)) problems.push(`resource export grant from eliminated civ "${grant.grantorCivId}"`);
        if (isEliminatedId(grant.granteeCivId, ctx)) problems.push(`resource export grant to eliminated civ "${grant.granteeCivId}"`);
      }
      return problems;
    },
  },
  commerceMarket: {
    kind: 'teardown',
    why: 'a dead civ has no posted-price market identity: its offers, procurement policy, cursor and served records are dropped, and offers naming it as a buyer disappear',
    scan: (state, ctx) => {
      const problems: string[] = [];
      const market = state.commerceMarket;
      if (!market) return problems;
      for (const offer of market.offers ?? []) {
        if (isEliminatedId(offer.supplierCivId, ctx)) problems.push(`market offer "${offer.offerId}" still names eliminated supplier "${offer.supplierCivId}"`);
        if (offer.eligibleBuyerCivIds.some(id => isEliminatedId(id, ctx))) problems.push(`market offer "${offer.offerId}" still names an eliminated buyer`);
        if (offer.tariffRecipientCivId && isEliminatedId(offer.tariffRecipientCivId, ctx)) problems.push(`market offer "${offer.offerId}" still names an eliminated tariff recipient`);
      }
      for (const civId of Object.keys(market.procurementByCiv ?? {})) {
        if (isEliminatedId(civId, ctx)) problems.push(`market procurement policy still names eliminated civ "${civId}"`);
      }
      for (const [offerId, served] of Object.entries(market.servedByOffer ?? {})) {
        if (served.some(id => isEliminatedId(id, ctx))) problems.push(`market served record "${offerId}" still names an eliminated civ`);
      }
      return problems;
    },
  },
  autonomyByCiv: {
    kind: 'teardown',
    why: 'a dead civ runs no autonomy network — no active plans (the empty `createEmptyAutonomyCivState()` shell the load-time normalizer gives every civ is inert and expected)',
    scan: (state, ctx) => Object.entries(state.autonomyByCiv ?? {})
      .filter(([id, autonomy]) => isEliminatedId(id, ctx) && Object.keys((autonomy as { plans?: object }).plans ?? {}).length > 0)
      .map(([id]) => `autonomyByCiv still has an active network plan for eliminated civ "${id}"`),
  },
  fuelConservationByCiv: {
    kind: 'teardown',
    why: 'a dead civ has no national fuel-conservation posture',
    scan: (state, ctx) => Object.keys(state.fuelConservationByCiv ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `fuelConservationByCiv still has an entry for eliminated civ "${id}"`),
  },
  fuelStartupGrantedByCiv: {
    kind: 'teardown',
    why: 'a dead civ has no fuel startup-allowance marker',
    scan: (state, ctx) => Object.keys(state.fuelStartupGrantedByCiv ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `fuelStartupGrantedByCiv still has an entry for eliminated civ "${id}"`),
  },
  luxuryServiceByCiv: {
    kind: 'teardown',
    why: 'a dead civ has no delivered luxury service, and surviving coverage no longer names it as a supplier',
    scan: (state, ctx) => {
      const problems: string[] = [];
      for (const [civId, service] of Object.entries(state.luxuryServiceByCiv ?? {})) {
        if (isEliminatedId(civId, ctx)) problems.push(`luxury service still has an entry for eliminated civ "${civId}"`);
        for (const coverage of Object.values(service.coverageByGood)) {
          if (coverage.supplierCivIds.some(id => isEliminatedId(id, ctx))) {
            problems.push(`luxury coverage "${coverage.goodId}" still names an eliminated supplier`);
          }
        }
      }
      return problems;
    },
  },
  materialReservesByCiv: {
    kind: 'teardown',
    why: 'a dead civ holds no reserve ledger (#1506 MR09); elimination deletes it so stale stock or migration assistance cannot be inherited',
    scan: (state, ctx) => Object.keys(state.materialReservesByCiv ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `materialReservesByCiv still has an entry for eliminated civ "${id}"`),
  },
  economyStatusByCiv: {
    kind: 'teardown',
    why: 'a dead civ has no economy',
    scan: (state, ctx) => Object.keys(state.economyStatusByCiv ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `economyStatusByCiv still has an entry for eliminated civ "${id}"`),
  },
  councilMemory: {
    kind: 'teardown',
    why: 'a dead civ has no advisory council (CouncilMemoryState is Record<civId, …>)',
    scan: (state, ctx) => Object.keys((state.councilMemory ?? {}) as Record<string, unknown>)
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `councilMemory still has a ledger for eliminated civ "${id}"`),
  },
  assessmentDigestByCiv: {
    kind: 'teardown',
    why: 'a dead civ has no Council to tell what changed since its last turn (#1238; Record<civId, AssessmentDigest>)',
    scan: (state, ctx) => Object.keys(state.assessmentDigestByCiv ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `assessmentDigestByCiv still has a digest for eliminated civ "${id}"`),
  },
  activeCrises: {
    kind: 'teardown',
    why: 'a crisis targeting a dead civ has no target',
    scan: (state, ctx) => Object.entries(state.activeCrises ?? {})
      .filter(([, c]) => isEliminatedId(c.targetCivId, ctx))
      .map(([id, c]) => `activeCrises["${id}"] still targets eliminated civ "${c.targetCivId}"`),
  },
  activeEventChains: {
    kind: 'teardown',
    why: '#990: an event chain targeting a dead civ has no decision-maker and no one left to receive its delayed consequence',
    scan: (state, ctx) => Object.entries(state.activeEventChains ?? {})
      .filter(([, c]) => isEliminatedId(c.targetCivId, ctx))
      .map(([id, c]) => `activeEventChains["${id}"] still targets eliminated civ "${c.targetCivId}"`),
  },
  grandContests: {
    kind: 'teardown',
    why: '#1693: a dead civ no longer competes, so it leaves the open contest; its past awards stay as a chronicle and are inert (a dead civ has no cities or units for a prize to touch)',
    scan: (state, ctx) => Object.values(state.grandContests?.active ?? {}).flatMap(contest => [
      ...Object.keys(contest.entrants).filter(id => isEliminatedId(id, ctx))
        .map(id => `grandContests.active["${contest.id}"].entrants still names eliminated civ "${id}"`),
      ...Object.keys(contest.published).filter(id => isEliminatedId(id, ctx))
        .map(id => `grandContests.active["${contest.id}"].published still names eliminated civ "${id}"`),
    ]),
  },
  crisisForces: {
    kind: 'teardown',
    why: 'a crisis force targeting a dead civ has no target',
    scan: (state, ctx) => Object.entries(state.crisisForces ?? {})
      .filter(([, f]) => isEliminatedId(f.targetCivId, ctx))
      .map(([id, f]) => `crisisForces["${id}"] still targets eliminated civ "${f.targetCivId}"`),
  },
  stampedes: {
    kind: 'teardown',
    why: 'a stampede targeting a dead civ has no target',
    scan: (state, ctx) => Object.entries(state.stampedes ?? {})
      .filter(([, s]) => isEliminatedId(s.targetCivId, ctx))
      .map(([id]) => `stampedes["${id}"] still targets an eliminated civ`),
  },
  rogueElephantHosts: {
    kind: 'teardown',
    why: 'a rogue-elephant host targeting a dead civ has no target',
    scan: (state, ctx) => Object.entries(state.rogueElephantHosts ?? {})
      .filter(([, h]) => isEliminatedId(h.targetCivId, ctx))
      .map(([id]) => `rogueElephantHosts["${id}"] still targets an eliminated civ`),
  },
  beasts: {
    kind: 'teardown',
    why: 'a dead civ keeps no bestiary sightings or pending hoard choices',
    scan: (state, ctx) => {
      const b = state.beasts;
      if (!b) return [];
      const problems = Object.keys(b.sightingsByCiv ?? {})
        .filter(id => isEliminatedId(id, ctx))
        .map(id => `beasts.sightingsByCiv still has an entry for eliminated civ "${id}"`);
      return [...problems, ...jsonMentionsEliminated(b.pendingHoardChoices ?? [], ctx, 'beasts.pendingHoardChoices')];
    },
  },
  minorCivs: {
    kind: 'teardown',
    why: 'city-state war state, relationships, notification history, grievances, offered quests, quest cooldowns and quest-chain status against a dead major civ are all cleared',
    scan: (state, ctx) => {
      const problems: string[] = [];
      const has = (map: Record<string, unknown> | undefined, id: string): boolean => Object.hasOwn(map ?? {}, id);
      for (const [mcId, mc] of Object.entries(state.minorCivs ?? {})) {
        for (const deadId of ctx.eliminated) {
          if ((mc.diplomacy?.atWarWith ?? []).includes(deadId)) problems.push(`minor civ "${mcId}" is still at war with eliminated civ "${deadId}"`);
          if (has(mc.diplomacy?.relationships, deadId)) problems.push(`minor civ "${mcId}" still has a relationship record for eliminated civ "${deadId}"`);
          if (has(mc.regionalGrievanceByCiv, deadId)) problems.push(`minor civ "${mcId}" still holds a regional grievance against eliminated civ "${deadId}"`);
          if (has(mc.chainStatusByCiv, deadId)) problems.push(`minor civ "${mcId}" still tracks quest-chain status for eliminated civ "${deadId}"`);
          if (has(mc.activeQuests, deadId)) problems.push(`minor civ "${mcId}" still offers an active quest to eliminated civ "${deadId}"`);
          if (has(mc.questCooldownUntilByCiv, deadId)) problems.push(`minor civ "${mcId}" still tracks a quest cooldown for eliminated civ "${deadId}"`);
          if (has(mc.lastNotifiedStatusByCiv, deadId)) problems.push(`minor civ "${mcId}" still holds notification history for eliminated civ "${deadId}"`);
        }
      }
      return problems;
    },
  },
  minorCivCoalitions: {
    kind: 'teardown',
    why: 'a coalition formed against a dead major civ has no adversary',
    scan: (state, ctx) => Object.entries(state.minorCivCoalitions ?? {})
      .filter(([, c]) => isEliminatedId(c.targetCivId, ctx))
      .map(([id]) => `minorCivCoalitions["${id}"] still targets eliminated civ "${requireIndex(state.minorCivCoalitions!, id).targetCivId}"`),
  },
  territoryFrontiers: {
    kind: 'teardown',
    why: 'a frontier contest with a dead civ on either side is over',
    scan: (state, ctx) => Object.entries(state.territoryFrontiers ?? {})
      .filter(([, f]) => isEliminatedId(f.holderCivId, ctx) || isEliminatedId(f.challengerCivId, ctx))
      .map(([key]) => `territoryFrontiers["${key}"] still names an eliminated civ`),
  },
  nationalProjectChoices: {
    kind: 'teardown',
    why: 'a dead civ makes no national-project resource choice',
    scan: (state, ctx) => Object.keys(state.nationalProjectChoices ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `nationalProjectChoices still has an entry for eliminated civ "${id}"`),
  },
  builtNationalProjects: {
    kind: 'teardown',
    why: 'a dead civ has no cities, so no active national-project buildings',
    scan: (state, ctx) => Object.entries(state.builtNationalProjects ?? {})
      .filter(([key, rec]) => isEliminatedId(rec.civId, ctx) || isEliminatedId(compositeCivId(key), ctx))
      .map(([key]) => `builtNationalProjects still has "${key}" for an eliminated civ`),
  },
  legendaryWonderProjects: {
    kind: 'teardown',
    why: 'an in-flight wonder project belonging to a dead civ is abandoned',
    scan: (state, ctx) => Object.entries(state.legendaryWonderProjects ?? {})
      .filter(([, p]) => isEliminatedId(p.ownerId, ctx))
      .map(([id, p]) => `legendaryWonderProjects["${id}"] still belongs to eliminated civ "${p.ownerId}"`),
  },
  legendaryWonderTacticalEffects: {
    kind: 'teardown',
    why: 'combat grants keyed to a dead civ are void',
    scan: (state, ctx) => {
      const s = state.legendaryWonderTacticalEffects;
      if (!s) return [];
      return [
        ...Object.keys(s.trainingGrantsByCiv ?? {}).filter(id => isEliminatedId(id, ctx)).map(id => `legendaryWonderTacticalEffects.trainingGrantsByCiv still has "${id}"`),
        ...Object.keys(s.interceptionClaimTurnByCiv ?? {}).filter(id => isEliminatedId(id, ctx)).map(id => `legendaryWonderTacticalEffects.interceptionClaimTurnByCiv still has "${id}"`),
      ];
    },
  },
  legendaryWonderIntel: {
    kind: 'teardown',
    why: 'a dead civ gathers no intel',
    scan: (state, ctx) => Object.keys(state.legendaryWonderIntel ?? {})
      .filter(id => isEliminatedId(id, ctx))
      .map(id => `legendaryWonderIntel still has a ledger for eliminated civ "${id}"`),
  },
  pendingGeneralCandidateChoices: {
    kind: 'teardown',
    why: 'a dead civ chooses no Great General',
    scan: (state, ctx) => (state.pendingGeneralCandidateChoices ?? [])
      .flatMap((c, i) => jsonMentionsEliminated(c, ctx, `pendingGeneralCandidateChoices[${i}]`)),
  },
  pirateFleets: {
    kind: 'teardown',
    why: 'a pirate fleet hunting a dead civ has no quarry',
    scan: (state, ctx) => Object.entries(state.pirateFleets ?? {})
      .flatMap(([id, f]) => jsonMentionsEliminated(f, ctx, `pirateFleets["${id}"]`)),
  },
  pirateFleetCooldownByCivLandmass: {
    kind: 'teardown',
    why: 'cooldown keyed `${civId}:${landmassId}` for a dead civ',
    scan: (state, ctx) => Object.keys(state.pirateFleetCooldownByCivLandmass ?? {})
      .filter(key => isEliminatedId(compositeCivId(key), ctx))
      .map(key => `pirateFleetCooldownByCivLandmass still has "${key}" for an eliminated civ`),
  },
  resurgentCampCooldownByCivLandmass: {
    kind: 'teardown',
    why: 'cooldown keyed `${civId}:${landmassId}` for a dead civ',
    scan: (state, ctx) => Object.keys(state.resurgentCampCooldownByCivLandmass ?? {})
      .filter(key => isEliminatedId(compositeCivId(key), ctx))
      .map(key => `resurgentCampCooldownByCivLandmass still has "${key}" for an eliminated civ`),
  },
  pirates: {
    kind: 'teardown',
    why: 'per-civ intel / tribute / demand ledgers and any active contract naming a dead civ are void; the raid history chronicle is kept',
    scan: (state, ctx) => {
      const p = state.pirates;
      if (!p) return [];
      const problems: string[] = [];
      for (const id of Object.keys(p.intelByCiv ?? {})) if (isEliminatedId(id, ctx)) problems.push(`pirates.intelByCiv still has a ledger for eliminated civ "${id}"`);
      for (const id of Object.keys(p.activationWarningDeliveredByCiv ?? {})) if (isEliminatedId(id, ctx)) problems.push(`pirates.activationWarningDeliveredByCiv still has an entry for eliminated civ "${id}"`);
      for (const [factionId, faction] of Object.entries(p.factions ?? {})) {
        for (const id of Object.keys(faction.tributeByCiv ?? {})) if (isEliminatedId(id, ctx)) problems.push(`pirate faction "${factionId}" still holds a tribute record from eliminated civ "${id}"`);
        for (const id of Object.keys(faction.demandByCiv ?? {})) if (isEliminatedId(id, ctx)) problems.push(`pirate faction "${factionId}" still holds a demand against eliminated civ "${id}"`);
        const c = faction.contract;
        if (c && (isEliminatedId(c.employerId, ctx) || isEliminatedId(c.targetId, ctx))) problems.push(`pirate faction "${factionId}" still has an active contract naming an eliminated civ`);
        const intentTarget = (faction.intent as { targetCivId?: string } | null)?.targetCivId;
        if (isEliminatedId(intentTarget, ctx)) problems.push(`pirate faction "${factionId}" still intends to act against an eliminated civ`);
      }
      return problems;
    },
  },

  // --- historical: an eliminated civ appearing here is an intentional record --
  freightProject: { kind: 'historical', why: '#1125: local freight milestones preserve their original recipient. The project grants no benefits and is visible only while the recipient still owns the participating city.' },
  freightVoyageReceipts: { kind: 'historical', why: '#1125: a settled crossing records the parties at the time of the voyage and creates no ongoing obligations.' },
  discoveredWonders: { kind: 'historical', why: '"civ X was the first to discover wonder Y" — a permanent chronicle fact' },
  wonderDiscoverers: { kind: 'historical', why: '"civ X discovered wonder Y" — permanent, even after X is gone' },
  completedLegendaryWonders: { kind: 'historical', why: '"civ X built legendary wonder Z on turn T" — a Hall-of-Fame record' },
  worldRaces: { kind: 'historical', why: '#992: winnerCivId is a permanent chronicle ("civ X won the first-satellite race on turn T"), like a legendary wonder\'s first-discoverer credit; the announced* public milestones name no civ at all' },
  legendaryWonderHistory: { kind: 'historical', why: 'destroyed strongholds / discovered sites / military facts — an audit chronicle by construction' },
  generatedGenerals: { kind: 'historical', why: 'a General identity + career ledger ("served civ X") survives the civ, like a Hall-of-Fame entry' },
  religions: { kind: 'historical', why: 'a religion outlives its founder; ownerCivId records who founded it, and the holy city is immune to conversion under any owner' },
  hotSeat: { kind: 'historical', why: 'the fixed seat roster the game was set up with; turn cycling skips an eliminated seat, it is not struck from the config' },
  notificationLog: { kind: 'historical', why: "a per-recipient message history; a dead civ's log is inert (nothing routes to it) and records what happened to them" },
  dominationIntel: { kind: 'historical', why: "domination-victory observational intel (#985) — `defeatsByCivId` exists precisely to record eliminations; `reconcileCivilizationLiveness` -> `recordDominationDefeat` writes the dead civ's defeat into every witness's ledger (and the civ's own final snapshot) at elimination time, by design. A chronicle, not a live obligation." },
  wars: { kind: 'historical', why: '#991: a persistent war record outlives every participant — a war a now-dead civ fought is exactly the kind of history the record exists to preserve, matching generatedGenerals/discoveredWonders.' },
};

/**
 * Assert that no `isEliminated` civ retains a live entity or active obligation
 * anywhere in `state`, walking every `teardown` area in `ELIMINATED_CIV_AREAS`.
 * A no-op when no civ is eliminated. Throws an aggregated error naming every
 * offending area so one bad state reports all its problems at once.
 */
export function assertEliminatedCivHasNoLiveEntities(state: GameState): void {
  const eliminated = new Set(
    Object.entries(state.civilizations).filter(([, civ]) => civ.isEliminated).map(([id]) => id),
  );
  if (eliminated.size === 0) return;

  const ctx: EliminatedCivScanContext = {
    eliminated,
    liveUnitIds: new Set(Object.keys(state.units)),
  };

  const problems: string[] = [];
  for (const [area, classification] of Object.entries(ELIMINATED_CIV_AREAS) as [keyof GameState, EliminatedCivArea][]) {
    if (classification.kind !== 'teardown') continue;
    for (const problem of classification.scan(state, ctx)) {
      problems.push(`[${area}] ${problem}`);
    }
  }

  if (problems.length > 0) {
    throw invariantViolated('eliminated-civ-entities', problems);
  }
}
