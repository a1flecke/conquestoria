import { workingStateOf } from '@/core/working-state';
import { withoutEntry } from '@/systems/record-entry';
import { replaceMinorCiv } from '@/systems/minor-civ-diplomacy';
import type { GameState, LegendaryWonderTacticalEffectState, MinorCivState } from '@/core/types';
import type { AIStrategicPlan, MajorCivPlanPortfolio } from '@/core/types/ai';
import type { DiplomacyState } from '@/core/types/diplomacy';
import type { EventBus } from '@/kernel/event-bus';
import { cancelInvalidNetworkPlans } from '@/systems/network-plan-system';
import { getCivilizationLiveness, requireMajorCiv } from './civilization-liveness';
import { getOwnedUnits } from '@/systems/unit-ownership';
import { recordDominationDefeat } from './domination-intel';
import { recordParticipantEliminated } from './war-history-system';
import { removeUnits } from '@/systems/unit-removal-system';

export type CivilizationEliminationResult =
  | { state: GameState; eliminated: false }
  | {
      state: GameState;
      eliminated: true;
      civId: string;
      eliminatedBy: string | null;
      removedUnitIds: string[];
      removedSpyIds: string[];
    };

export type CivilizationLivenessTransition =
  | { kind: 'cityless'; civId: string }
  | { kind: 'resettled'; civId: string }
  | {
      kind: 'eliminated';
      civId: string;
      eliminatedBy: string | null;
      removedUnitIds: string[];
      removedSpyIds: string[];
      releasedVassalIds: string[];
    };

export interface CivilizationLivenessReconciliation {
  state: GameState;
  transitions: CivilizationLivenessTransition[];
}

function removeAssignedUnits<P extends AIStrategicPlan>(plan: P, removed: Set<string>): P {
  return { ...plan, assignedUnitIds: plan.assignedUnitIds.filter(id => !removed.has(id)) };
}

function scrubPortfolio(
  portfolio: MajorCivPlanPortfolio,
  removed: Set<string>,
): MajorCivPlanPortfolio {
  const scrubbedSecondary = (portfolio.secondaryPlans ?? [])
    .map(plan => removeAssignedUnits(plan, removed));
  const { secondaryPlans: _prevSecondary, ...rest } = portfolio;
  return {
    ...rest,
    primaryPlan: portfolio.primaryPlan ? removeAssignedUnits(portfolio.primaryPlan, removed) : null,
    ...(scrubbedSecondary.length > 0 ? { secondaryPlans: scrubbedSecondary } : {}),
    defensePlansByCityId: Object.fromEntries(
      Object.entries(portfolio.defensePlansByCityId).map(([id, plan]) => [
        id,
        removeAssignedUnits(plan, removed),
      ]),
    ),
    upgradeRoutesByUnitId: Object.fromEntries(
      Object.entries(portfolio.upgradeRoutesByUnitId)
        .filter(([unitId]) => !removed.has(unitId)),
    ),
  };
}

export function eliminateCivilization(
  state: GameState,
  civId: string,
  eliminatedBy: string | null,
): CivilizationEliminationResult {
  const civilization = state.civilizations[civId];
  if (!civilization || getCivilizationLiveness(state, civId).reason !== 'no-survival-assets') {
    return { state, eliminated: false };
  }

  let next = workingStateOf(state);
  const defaultVassalage = {
    overlord: null,
    vassals: [],
    protectionScore: 100,
    protectionTimers: [],
    peakCities: 0,
    peakMilitary: 0,
  };
  const removedUnitIds = getOwnedUnits(next, civId).map(unit => unit.id);

  // #1001 — world threats aimed at the dead civ dissipate: the crisis / stampede
  // / rogue-host records and the units their forces spawned go with the target.
  // `removedUnits` (used below for AI-portfolio scrubbing + unit deletion) is the
  // superset; `removedUnitIds` (returned + reported) stays the dead civ's own.
  const removedUnits = new Set(removedUnitIds);
  for (const [forceId, force] of Object.entries(next.crisisForces ?? {})) {
    if (force.targetCivId !== civId) continue;
    for (const unitId of force.unitIds) removedUnits.add(unitId);
    delete next.crisisForces![forceId];
  }
  for (const [crisisId, crisis] of Object.entries(next.activeCrises ?? {})) {
    if (crisis.targetCivId === civId) delete next.activeCrises![crisisId];
  }
  // #990 — same one-time teardown as activeCrises above: a dead civ has no
  // pending decision to make and no delayed consequence left to receive.
  for (const [chainId, chain] of Object.entries(next.activeEventChains ?? {})) {
    if (chain.targetCivId === civId) delete next.activeEventChains![chainId];
  }
  for (const [stampedeId, stampede] of Object.entries(next.stampedes ?? {})) {
    if (stampede.targetCivId === civId) delete next.stampedes![stampedeId];
  }
  for (const [hostId, host] of Object.entries(next.rogueElephantHosts ?? {})) {
    if (host.targetCivId === civId) delete next.rogueElephantHosts![hostId];
  }
  // #2308 — a pirate fleet sent after the dead civ sails off. One whose ship has already sunk leaves only its record.
  for (const [fleetId, fleet] of Object.entries(next.pirateFleets ?? {})) {
    if (fleet.targetCivId !== civId) continue;
    removedUnits.add(fleet.unitId);
    delete next.pirateFleets![fleetId];
  }
  if (next.beasts) next.beasts = { ...next.beasts, sightingsByCiv: withoutEntry(next.beasts.sightingsByCiv, civId) };
  for (const [frontierKey, frontier] of Object.entries(next.territoryFrontiers ?? {})) {
    if (frontier.holderCivId === civId || frontier.challengerCivId === civId) delete next.territoryFrontiers![frontierKey];
  }
  // #1693 — a dead civ no longer competes: it leaves any open Grand Contest (its gift is forfeit). Past awards stay
  // as a chronicle; they are inert because a prize reads only a living civ.
  if (next.grandContests) {
    next.grandContests = {
      ...next.grandContests,
      active: Object.fromEntries(Object.entries(next.grandContests.active).map(([contestKey, contest]) => {
        const { [civId]: _entrant, ...entrants } = contest.entrants;
        const { [civId]: _standing, ...published } = contest.published;
        return [contestKey, { ...contest, entrants, published }];
      })),
    };
  }

  next = workingStateOf(removeUnits(next, removedUnits, { reason: 'eliminated' }).state);
  next.civilizations[civId] = {
    ...requireMajorCiv(next.civilizations, civId, 'eliminateCivilization'),
    cities: [],
    units: [],
    isEliminated: true,
    nearDefeat: false,
    diplomacy: { ...requireMajorCiv(next.civilizations, civId, 'eliminateCivilization').diplomacy,
      relationships: {},
      atWarWith: [],
      treaties: [],
      events: [],
      // #988: a dead civ pursues no war goal -- its own declared purposes
      // against everyone else are moot the instant it is eliminated.
      warGoals: {},
      vassalage: { ...defaultVassalage, ...requireMajorCiv(next.civilizations, civId, 'eliminateCivilization').diplomacy.vassalage, overlord: null, vassals: [], protectionScore: 100, protectionTimers: [] },
    },
  };

  for (const [otherId, other] of Object.entries(next.civilizations)) {
    if (otherId === civId) continue;
    const relationships = { ...other.diplomacy.relationships };
    delete relationships[civId];
    const satelliteSurveillanceTargets = { ...other.satelliteSurveillanceTargets };
    const otherVassalage = { ...defaultVassalage, ...(other.diplomacy.vassalage) };
    delete satelliteSurveillanceTargets[civId];
    // #988: no living civ can keep pursuing a war goal against a now-dead one.
    let otherWarGoals = other.diplomacy.warGoals;
    if (otherWarGoals?.[civId]) {
      const { [civId]: _cleared, ...rest } = otherWarGoals;
      otherWarGoals = rest;
    }
    next.civilizations[otherId] = {
      ...other,
      satelliteSurveillanceTargets,
      diplomacy: {
        ...other.diplomacy,
        relationships,
        atWarWith: other.diplomacy.atWarWith.filter(id => id !== civId),
        treaties: other.diplomacy.treaties.filter(
          treaty => treaty.civA !== civId && treaty.civB !== civId,
        ),
        events: other.diplomacy.events.filter(event => event.otherCiv !== civId),
        warGoals: otherWarGoals,
        vassalage: {
          ...otherVassalage,
          overlord: otherVassalage.overlord === civId
            ? null
            : otherVassalage.overlord,
          vassals: otherVassalage.vassals.filter(id => id !== civId),
          protectionScore: otherVassalage.overlord === civId ? 100 : otherVassalage.protectionScore,
          protectionTimers: otherVassalage.overlord === civId ? [] : otherVassalage.protectionTimers
            .filter(timer => timer.attackerCivId !== civId),
        },
      },
    };
  }

  next.embargoes = (next.embargoes)
    .filter(embargo => embargo.targetCivId !== civId)
    .map(embargo => ({
      ...embargo,
      participants: embargo.participants.filter(id => id !== civId),
    }))
    .filter(embargo => embargo.participants.length > 0);
  next.defensiveLeagues = (next.defensiveLeagues)
    .map(league => ({ ...league, members: league.members.filter(id => id !== civId) }))
    .filter(league => league.members.length >= 2);
  next.pendingDiplomacyRequests = (next.pendingDiplomacyRequests ?? [])
    .filter(request => request.fromCivId !== civId && request.toCivId !== civId);
  // #1766: a dead civ is neither a host nor an intruder in a border confrontation.
  next.borderConfrontations = (next.borderConfrontations ?? [])
    .filter(record => record.hostCivId !== civId && record.intruderCivId !== civId);
  if (next.pendingEvents) {
    delete next.pendingEvents[civId];
  }

  const removedSpyIds = Object.keys(next.espionage?.[civId]?.spies ?? {});
  if (next.espionage) {
    delete next.espionage[civId];
    for (const [otherId, espionage] of Object.entries(next.espionage)) {
      next.espionage[otherId] = {
        ...espionage,
        spies: Object.fromEntries(Object.entries(espionage.spies).map(([spyId, spy]) => [
          spyId,
          spy.targetCivId !== civId ? spy : {
            ...spy,
            targetCivId: null,
            targetCityId: null,
            infiltrationCityId: null,
            currentMission: null,
            status: 'idle',
            position: null,
          },
        ])),
        detectedThreats: Object.fromEntries(
          Object.entries(espionage.detectedThreats ?? {})
            .filter(([, threat]) => threat.foreignCivId !== civId),
        ),
        activeInterrogations: Object.fromEntries(
          Object.entries(espionage.activeInterrogations ?? {})
            .filter(([, interrogation]) => interrogation.spyOwner !== civId),
        ),
      };
    }
  }

  if (next.opponentAI) {
    const { [civId]: _portfolio, ...majorCivs } = next.opponentAI.majorCivs;
    const { [civId]: _pressure, ...pressureByCiv } = next.opponentAI.pressureByCiv;
    const { [civId]: _intent, ...nationalIntentByCiv } = next.opponentAI.nationalIntentByCiv;
    next.opponentAI = {
      ...next.opponentAI,
      majorCivs: Object.fromEntries(Object.entries(majorCivs)
        .map(([otherId, portfolio]) => [otherId, scrubPortfolio(portfolio, removedUnits)])),
      pressureByCiv,
      nationalIntentByCiv,
      barbarianHomeCampByUnitId: Object.fromEntries(
        Object.entries(next.opponentAI.barbarianHomeCampByUnitId)
          .filter(([unitId]) => !removedUnits.has(unitId)),
      ),
    };
  }

  if (next.marketplace) {
    next.marketplace = {
      ...next.marketplace,
      tradeRoutes: next.marketplace.tradeRoutes.filter(route => route.foreignCivId !== civId),
    };
    // #1516 MR19: legacy purchased-access entries are consumed by the ordered migration, so there is
    // no live per-civ list to scrub here.
  }

  // #1499 MR02: a dead civ holds no commercial permission — drop its route allowances and both
  // directions of its resource-export grants, keeping the container itself.
  if (next.commercePermissions) {
    const { routeAllowances, resourceExportGrants, resourcePolicies } = next.commercePermissions;
    next.commercePermissions = {
      ...next.commercePermissions,
      routeAllowances: routeAllowances.filter(allowance => allowance.civId !== civId),
      resourceExportGrants: resourceExportGrants
        .filter(grant => grant.grantorCivId !== civId && grant.granteeCivId !== civId),
      ...(resourcePolicies ? {
        resourcePolicies: resourcePolicies
          .filter(policy => policy.civId !== civId)
          .map(policy => {
            const { tariffPerUnit: _tariff, tariffRecipientCivId: _recipient, ...rest } = policy;
            return {
              ...rest,
              partnerCivIds: policy.partnerCivIds.filter(partner => partner !== civId),
              ...(policy.tariffRecipientCivId && policy.tariffRecipientCivId !== civId
                ? { tariffPerUnit: policy.tariffPerUnit, tariffRecipientCivId: policy.tariffRecipientCivId }
                : {}),
            };
          })
          .filter(policy => policy.partnerCivIds.length > 0),
      } : {}),
    };
  }

  // #1508 MR11: a dead civ has no market identity. Drop its offers, procurement policy and retained
  // cursor/served records, and remove it from every surviving offer's eligible-buyer list.
  if (next.commerceMarket) {
    const removedOfferIds = new Set(
      next.commerceMarket.offers
        .filter(offer => offer.supplierCivId === civId || offer.tariffRecipientCivId === civId)
        .map(offer => offer.offerId),
    );
    const offers = next.commerceMarket.offers
      .filter(offer => offer.supplierCivId !== civId && offer.tariffRecipientCivId !== civId)
      .map(offer => ({
        ...offer,
        eligibleBuyerCivIds: offer.eligibleBuyerCivIds.filter(buyer => buyer !== civId),
      }))
      .filter(offer => {
        if (offer.eligibleBuyerCivIds.length === 0) removedOfferIds.add(offer.offerId);
        return offer.eligibleBuyerCivIds.length > 0;
      });
    const serviceCursorByOffer = Object.fromEntries(
      Object.entries(next.commerceMarket.serviceCursorByOffer)
        .filter(([offerId]) => !removedOfferIds.has(offerId)),
    );
    const servedByOffer = Object.fromEntries(
      Object.entries(next.commerceMarket.servedByOffer ?? {})
        .filter(([offerId]) => !removedOfferIds.has(offerId))
        .map(([offerId, served]) => [offerId, served.filter(buyer => buyer !== civId)]),
    );
    const { procurementByCiv: policies, ...market } = next.commerceMarket;
    const procurementByCiv = { ...(policies ?? {}) };
    delete procurementByCiv[civId];
    next.commerceMarket = {
      // Spread without the old record: an emptied one must not survive underneath.
      ...market,
      offers,
      serviceCursorByOffer,
      ...(Object.keys(servedByOffer).length > 0 ? { servedByOffer } : { servedByOffer: {} }),
      ...(Object.keys(procurementByCiv).length > 0 ? { procurementByCiv } : {}),
    };
  }

  // #1506 MR09: a dead civ holds no reserve ledger. Deleting it keeps elimination teardown complete
  // and stops stale stock or migration assistance from ever being inherited by a later owner.
  delete next.materialReservesByCiv?.[civId];
  // #1511 MR14: a dead civ has no delivered luxury service. Surviving coverage drops the dead
  // supplier from its records but keeps the buyer's remaining delivered window.
  delete next.luxuryServiceByCiv?.[civId];
  delete next.fuelConservationByCiv?.[civId];
  delete next.fuelStartupGrantedByCiv?.[civId];
  if (next.luxuryServiceByCiv) {
    for (const [buyerCivId, service] of Object.entries(next.luxuryServiceByCiv)) {
      next.luxuryServiceByCiv[buyerCivId] = {
        ...service,
        coverageByGood: Object.fromEntries(
          Object.entries(service.coverageByGood).map(([goodId, coverage]) => [
            goodId,
            { ...coverage, supplierCivIds: coverage.supplierCivIds.filter(supplier => supplier !== civId) },
          ]),
        ),
      };
    }
  }

  // #1001 — every remaining per-civ subsystem record. A dead civ runs no
  // economy, autonomy network, advisory council or intel; makes no
  // national-project choice; and holds no in-flight legendary-wonder project or
  // combat grant. (Completed wonders, discovery credit and career ledgers are
  // historical records and are deliberately kept — see
  // src/systems/state-invariants/eliminated-civ-areas.ts.)
  delete next.economyStatusByCiv?.[civId];
  delete next.nationalProjectChoices?.[civId];
  delete next.legendaryWonderIntel?.[civId];
  delete next.councilMemory?.[civId];
  delete next.assessmentDigestByCiv?.[civId];
  if (next.legendaryWonderTacticalEffects) {
    // Runs on load too, where an older save may predate either map.
    const saved: Partial<LegendaryWonderTacticalEffectState> = next.legendaryWonderTacticalEffects;
    const { [civId]: _grant, ...trainingGrantsByCiv } = saved.trainingGrantsByCiv ?? {};
    const { [civId]: _claim, ...interceptionClaimTurnByCiv } = saved.interceptionClaimTurnByCiv ?? {};
    next.legendaryWonderTacticalEffects = {
      ...next.legendaryWonderTacticalEffects,
      ...(saved.trainingGrantsByCiv ? { trainingGrantsByCiv } : {}),
      ...(saved.interceptionClaimTurnByCiv ? { interceptionClaimTurnByCiv } : {}),
    };
  }
  for (const [projectId, project] of Object.entries(next.legendaryWonderProjects ?? {})) {
    if (project.ownerId === civId) delete next.legendaryWonderProjects![projectId];
  }
  for (const [key, record] of Object.entries(next.builtNationalProjects ?? {})) {
    if (record.civId === civId || key.startsWith(`${civId}:`)) delete next.builtNationalProjects![key];
  }
  // Threat cooldowns keyed `${civId}:${landmassId}` (independent-threat pacing for that civ's landmasses) die with it.
  for (const cooldowns of [next.resurgentCampCooldownByCivLandmass, next.pirateFleetCooldownByCivLandmass]) {
    for (const key of Object.keys(cooldowns ?? {})) {
      if (key.startsWith(`${civId}:`)) delete cooldowns![key];
    }
  }
  next.pendingGeneralCandidateChoices = (next.pendingGeneralCandidateChoices ?? [])
    .filter(choice => (choice as { civId?: string }).civId !== civId);

  // Minor civs: no city-state stays at war with, aggrieved at, offering a quest
  // to, or tracking a quest chain for a dead major civ. Sub-maps are guarded —
  // this runs on load and a legacy save may predate some of them.
  const savedState: Partial<GameState> = next;
  for (const [minorCivId, minorCiv] of Object.entries(savedState.minorCivs ?? {})) {
    const partial: Partial<typeof minorCiv> = minorCiv;
    const d = partial.diplomacy;
    if (d) {
      const saved: Partial<DiplomacyState> = d;
      const { [civId]: _relationship, ...relationships } = saved.relationships ?? {};
      replaceMinorCiv(next, minorCivId, {
        diplomacy: {
          ...d,
          ...(saved.relationships ? { relationships } : {}),
          atWarWith: (saved.atWarWith ?? []).filter(id => id !== civId),
          treaties: (saved.treaties ?? []).filter(t => t.civA !== civId && t.civB !== civId),
          events: (saved.events ?? []).filter(e => e.otherCiv !== civId),
        },
      });
    }
    const savedMinor: Partial<MinorCivState> = minorCiv;
    replaceMinorCiv(next, minorCivId, {
      ...(savedMinor.activeQuests ? { activeQuests: withoutEntry(savedMinor.activeQuests, civId) } : {}),
      ...(savedMinor.regionalGrievanceByCiv ? { regionalGrievanceByCiv: withoutEntry(savedMinor.regionalGrievanceByCiv, civId) } : {}),
      ...(savedMinor.chainStatusByCiv ? { chainStatusByCiv: withoutEntry(savedMinor.chainStatusByCiv, civId) } : {}),
      ...(savedMinor.questCooldownUntilByCiv ? { questCooldownUntilByCiv: withoutEntry(savedMinor.questCooldownUntilByCiv, civId) } : {}),
      ...(savedMinor.lastNotifiedStatusByCiv ? { lastNotifiedStatusByCiv: withoutEntry(savedMinor.lastNotifiedStatusByCiv, civId) } : {}),
    });
  }
  for (const [coalitionId, coalition] of Object.entries(next.minorCivCoalitions ?? {})) {
    if ((coalition as { targetCivId?: string }).targetCivId === civId) delete next.minorCivCoalitions![coalitionId];
  }
  for (const [cooldownId, cooldown] of Object.entries(next.minorCivRegionalCooldowns ?? {})) {
    if ((cooldown as { targetCivId?: string }).targetCivId === civId) delete next.minorCivRegionalCooldowns![cooldownId];
  }

  // Pirates: intel, tribute/demand ledgers and any active contract naming the
  // dead civ are void; the raid history chronicle is kept.
  if (next.pirates) {
    const { [civId]: _intel, ...intelByCiv } = next.pirates.intelByCiv;
    const { [civId]: _warning, ...activationWarningDeliveredByCiv } = next.pirates.activationWarningDeliveredByCiv;
    next.pirates = {
      ...next.pirates,
      factions: Object.fromEntries(Object.entries(next.pirates.factions).map(([factionId, faction]) => {
        const { [civId]: _tribute, ...tributeByCiv } = faction.tributeByCiv;
        const { [civId]: _demand, ...demandByCiv } = faction.demandByCiv;
        const contractVoid = faction.contract?.employerId === civId || faction.contract?.targetId === civId;
        return [factionId, {
          ...faction,
          tributeByCiv,
          demandByCiv,
          contract: contractVoid ? null : faction.contract,
          intent: faction.intent?.targetCivId === civId ? null : faction.intent,
        }];
      })),
      intelByCiv,
      activationWarningDeliveredByCiv,
    };
  }

  // #991: a war this civ was fighting concludes with an attributed outcome
  // rather than lingering "active" forever once every combatant on its side
  // is gone. Recorded before the (unrelated) warGoals scrub above already ran
  // -- order between the two does not matter, since neither reads the other's
  // output.
  const withWarHistory = recordParticipantEliminated(next, civId, state.turn);

  return {
    state: cancelInvalidNetworkPlans(withWarHistory).state,
    eliminated: true,
    civId,
    eliminatedBy,
    removedUnitIds,
    removedSpyIds,
  };
}

export function reconcileCivilizationLiveness(
  before: GameState,
  after: GameState,
  eliminatedBy: string | null | Readonly<Record<string, string | null>> = null,
): CivilizationLivenessReconciliation {
  let working = after;
  const transitions: CivilizationLivenessTransition[] = [];

  for (const civId of Object.keys(after.civilizations).sort()) {
    const verdict = getCivilizationLiveness(working, civId);
    if (verdict.reason === 'no-survival-assets') {
      const releasedVassalIds = Object.entries(working.civilizations)
        .filter(([, civ]) => civ.diplomacy.vassalage.overlord === civId)
        .map(([id]) => id)
        .sort();
      const victor = eliminatedBy !== null && typeof eliminatedBy === 'object'
        ? eliminatedBy[civId] ?? null
        : eliminatedBy;
      const result = eliminateCivilization(working, civId, victor);
      working = result.state;
      if (result.eliminated) {
        working = recordDominationDefeat(before, working, {
          civId: result.civId,
          eliminatedBy: result.eliminatedBy,
        });
        transitions.push({
          kind: 'eliminated',
          civId,
          eliminatedBy: result.eliminatedBy,
          removedUnitIds: result.removedUnitIds,
          removedSpyIds: result.removedSpyIds,
          releasedVassalIds,
        });
      }
      continue;
    }

    const previous = getCivilizationLiveness(before, civId);
    if (previous.reason === 'city' && verdict.reason === 'settler') {
      transitions.push({ kind: 'cityless', civId });
    } else if (previous.reason === 'settler' && verdict.reason === 'city') {
      transitions.push({ kind: 'resettled', civId });
    }
  }

  return { state: working, transitions };
}

export function emitCivilizationLivenessTransitions(
  result: CivilizationLivenessReconciliation,
  bus: EventBus,
): void {
  for (const transition of result.transitions) {
    if (transition.kind === 'cityless') {
      bus.emit('civ:resettlement-needed', { civId: transition.civId });
      continue;
    }
    if (transition.kind === 'resettled') {
      bus.emit('civ:resettled', { civId: transition.civId });
      continue;
    }
    for (const vassalId of transition.releasedVassalIds) {
      bus.emit('diplomacy:vassalage-ended', {
        vassalId,
        overlordId: transition.civId,
        reason: 'overlord_eliminated',
      });
    }
    bus.emit('civ:eliminated', {
      civId: transition.civId,
      eliminatedBy: transition.eliminatedBy,
    });
  }
}
