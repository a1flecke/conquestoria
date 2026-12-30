import { announced, published } from '@/kernel/event-bus';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { applyReabsorbBreakawayAction, getReabsorbQuote, resolveReabsorbBreakawayAction } from '@/systems/breakaway-system';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import {
  getCapitalCity,
  getOwnedCityCount,
  getRelationship,
  OPPONENT_CHALLENGE_PROFILES,
  resolveOpponentChallenge,
} from '@/domain/civs';
import { applyOpportunisticWarPenaltyIfCrisisStruck } from '@/systems/crisis-interaction-system';
import { joinEmbargo } from '@/systems/diplomacy-embargoes';
import { inviteToLeague } from '@/systems/diplomacy-leagues';
import { getPendingWarResolutionRequestForPair, hasPendingTreatyProposalBetween } from '@/systems/diplomacy-requests';
import {
  applyDiplomaticAction,
  declareMajorWar,
  getAvailableActions,
  proposeTreatyAgreement,
  resolveDiplomaticAction,
} from '@/systems/diplomacy-system';
import { hasArmsControlTreaty } from '@/systems/diplomacy-treaties';
import { getVassalageEligibility, getVassalageMilitaryCount } from '@/systems/diplomacy-vassal-rules';
import { proposeVassalage } from '@/systems/diplomacy-vassalage';
import { resolveOpponentKind } from '@/systems/diplomacy-war';
import { buildDiplomaticStrengthEstimates } from '@/systems/diplomatic-strength';
import { hasMetCivilization } from '@/domain/visibility';
import { buildDominationKnowledge } from '@/systems/domination-knowledge';
import { getRivalryProfile } from '@/systems/rivalry-system';
import { proposeSettlement, validateSettlementOffer } from '@/systems/settlement-system';
import { getEligibleStrategicLaunchPlatforms, hasManhattanProject, isStrategicStrikeRetaliation } from '@/domain/superweapons';
import { executeStrategicLaunch } from '@/systems/strategic-launch-execution-system';
import { resolveCivilizationEra } from '@/domain/research';
import { declareWarGoal, getWarGoalStatus } from '@/systems/war-goal-system';
import { hasReadyAmphibiousCapture } from './ai-amphibious-routing';
import {
  applyAiCityStateWar,
  applyAiMinorCivGifts,
  applyAiMinorCivPeace,
  applyAiMinorCivReparations,
  buildDiplomacyContexts,
  evaluateDiplomacy,
  evaluateEmbargoResponse,
  evaluateLeagueResponse,
  evaluateVassalage,
  type RecordDecision,
} from './ai-diplomacy';
import { createChoiceTrace } from './ai-decision-trace';
import { because } from './ai-decision-why';
import { chooseDominationCounterplayDiplomacyAction, isKnownIndependentDominationTarget } from './ai-domination';
import { rememberOvermatchedWar } from './ai-overmatched-war';
import { buildKnownPathMap } from './ai-path-knowledge';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { evaluateStrategicLaunchDecision } from './ai-strategic-doctrine';
import { chooseTributeDemandTarget } from './ai-tribute';
import { ownCiv, type AITurn, type GameState } from './ai-turn-agenda';
import { chooseWarGoal } from './ai-war-goals';
import { openGoldBudget } from './ai-gold-budget';

/** #988: how decisive a military advantage must be before the AI converts a
 * force_vassalage goal into an actual settlement offer -- deliberately much
 * higher than the 0.7 "losing, sue for peace" bar; forcing vassalage is a
 * severe term and should require a rout, not a mere edge. */
const FORCE_VASSALAGE_SETTLEMENT_ADVANTAGE_THRESHOLD = 2.0;

export function canDeclareWarForPreparedPlan(
  state: GameState,
  prepared: PreparedMajorCivPlan,
  targetCivId: string,
): boolean {
  if (
    (state.opponentAI?.migrationGraceRoundsRemaining ?? 0) > 0
    || !prepared.perception.knownCivIds.includes(targetCivId)
  ) {
    return false;
  }
  // Another civilization can sign peace after this round's plans were prepared.
  if (state.civilizations[prepared.civId]?.diplomacy.events.some(event =>
    event.type === 'peace_made' && event.otherCiv === targetCivId && event.turn === state.turn)) return false;

  const livePortfolio = state.opponentAI?.majorCivs[prepared.civId];
  const candidatePlans = livePortfolio
    ? [livePortfolio.primaryPlan, ...(livePortfolio.secondaryPlans ?? [])]
    : [prepared.portfolio.primaryPlan, ...(prepared.portfolio.secondaryPlans ?? [])];

  for (const plan of candidatePlans) {
    if (
      !plan
      || !['capture', 'repel', 'raid'].includes(plan.objective)
      || !['advancing', 'attacking'].includes(plan.phase)
    ) {
      continue;
    }
    if (
      plan.reasonCodes.includes('domination-pursuit')
      && !isKnownIndependentDominationTarget(
        buildDominationKnowledge(state, prepared.civId),
        targetCivId,
      )
    ) {
      continue;
    }
    const target = plan.target;
    if (target.kind === 'city') {
      if (state.cities[target.id]?.owner !== targetCivId
        || !prepared.perception.knownCities.some(city => city.id === target.id && city.owner === targetCivId)) continue;
      if (plan.objective === 'capture' && (plan.requiredRoles.transport ?? 0) > 0) {
        if (plan.id === prepared.portfolio.primaryPlan?.id && Boolean(prepared.primaryCrossing
          && hasReadyAmphibiousCapture(state, buildKnownPathMap(state, prepared.civId), plan, targetCivId, prepared.primaryCrossing))) {
          return true;
        }
        continue;
      }
      return true;
    }
    if (target.kind === 'unit') {
      if (state.units[target.id]?.owner === targetCivId
        && prepared.perception.units.some(unit => unit.id === target.id && unit.owner === targetCivId)) {
        return true;
      }
    }
  }
  return false;
}

type DiplomaticStrengths = ReturnType<typeof buildDiplomaticStrengthEstimates>;
type Decisions = ReturnType<typeof evaluateDiplomacy>;

/** Writes a deed done to another polity, and why, into the turn's traces. */
export const recordFor = ({ turn }: GameState, { civId, findings }: AITurn): RecordDecision => (action, target, why) => {
  findings.traces.push(createChoiceTrace({ actorId: civId, turn, decision: 'diplomacy', id: `${action}:${target}`, why }));
};

/** What this civilization wants to say or do to each other one, chosen as one batch from what it knows now. */
function decideDiplomacy(
  state: GameState,
  { civId, prepared, personality, posture }: AITurn,
  { self: selfStrength, others: otherStrengths }: DiplomaticStrengths,
): Decisions {
  const civ = ownCiv(state, civId);
  const perception = prepared.perception;
  // #1027: computed once here and reused for every diplomacy-era-gated call
  // below (`evaluateDiplomacy`, the direct `getAvailableActions` re-check).
  // Both used to receive `state.era` (World Age) instead -- a laggard AI
  // could unlock treaties an equally-behind human could not.
  const civilizationEra = resolveCivilizationEra(civ.techState.completed);
  // #1693: one derivation, shared with the planner's war-intent check (`getPersonalityWarTargets`).
  const diplomacyContext = buildDiplomacyContexts(state, civId, perception);

  const strategicDeterrenceCautionWeight =
    OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(state)].strategicDeterrenceCautionWeight;
  const civHasArmsControlTreaty = hasArmsControlTreaty(state, civId);
  const actorHasKnownCapability = hasManhattanProject(state, civId);
  const warGoalStatusByCiv: Record<string, ReturnType<typeof getWarGoalStatus>> = {};
  for (const opponentId of civ.diplomacy.atWarWith) {
    warGoalStatusByCiv[opponentId] = getWarGoalStatus(state, civId, opponentId);
  }

  let decisions = evaluateDiplomacy(
    personality,
    civ.diplomacy,
    civ.techState.completed,
    civilizationEra,
    otherStrengths,
    selfStrength,
    state.turn,
    diplomacyContext,
    strategicDeterrenceCautionWeight,
    civHasArmsControlTreaty,
    actorHasKnownCapability,
    posture,
    warGoalStatusByCiv,
  );
  {
    const plannedWarTarget = prepared.perception.knownCivIds
      .find(targetCivId =>
        canDeclareWarForPreparedPlan(
          state,
          prepared,
          targetCivId,
        ));
    const openingRuleAllowsWar = plannedWarTarget
      ? state.turn > 5
        || decisions.some(decision =>
          decision.action === 'declare_war'
          && decision.targetCiv === plannedWarTarget)
      : false;
    const wanted = decisions.find(decision => decision.action === 'declare_war' && decision.targetCiv === plannedWarTarget);
    decisions = decisions.filter(decision =>
      decision.action !== 'declare_war');
    if (
      plannedWarTarget
      && openingRuleAllowsWar
      && getAvailableActions(
        civ.diplomacy,
        plannedWarTarget,
        { completedTechs: civ.techState.completed, civilizationEra, hasArmsControlTreaty: civHasArmsControlTreaty },
      ).includes('declare_war')
    ) {
      decisions.push({
        action: 'declare_war',
        targetCiv: plannedWarTarget,
        why: wanted?.why ?? because({ 'an army already on its way': 1 }, 'points'),
      });
    }
  }
  {
    const knowledge = buildDominationKnowledge(state, civId);
    const counterplayAction = chooseDominationCounterplayDiplomacyAction(
      knowledge,
      perception.knownCivIds
        .filter(targetCivId => hasMetCivilization(state, civId, targetCivId))
        .map(targetCivId => {
          const actions = getAvailableActions(
            civ.diplomacy,
            targetCivId,
            {
              completedTechs: civ.techState.completed,
              civilizationEra,
              hasArmsControlTreaty: civHasArmsControlTreaty,
            },
          );
          return {
            civId: targetCivId,
            canRequestPeace: actions.includes('request_peace')
              && !getPendingWarResolutionRequestForPair(state, civId, targetCivId),
            canOfferAlliance: actions.includes('alliance')
              && !hasPendingTreatyProposalBetween(state, civId, targetCivId, 'alliance'),
          };
        }),
    );
    if (counterplayAction) {
      const action = counterplayAction.kind === 'peace' ? 'request_peace' : 'alliance';
      if (!decisions.some(decision =>
        decision.action === action && decision.targetCiv === counterplayAction.targetCivId)) {
        decisions.push({
          action, targetCiv: counterplayAction.targetCivId,
          why: because({ 'another close to ruling the world': 1 }, 'points'),
        });
      }
    }
  }

  {
    // #1334: one generic tribute-demand candidate per round, through the same legality a human is asked. A target the
    // civ is about to fight, make peace with or ally is never also coerced.
    const handledTargets = new Set(decisions.map(decision => decision.targetCiv));
    const tributeTarget = chooseTributeDemandTarget(state, civId, perception, handledTargets);
    if (tributeTarget) {
      const theirs = otherStrengths[tributeTarget]?.uncertaintyUpper ?? 0;
      decisions.push({
        action: 'demand_tribute', targetCiv: tributeTarget,
        why: because({ 'our strength against theirs': selfStrength.midpoint / Math.max(1, theirs), 'an even match': -1 }, 'strength'),
      });
    }
  }

  {
    // A city that broke away from this civ and is ready to come home is bought back when the civ can pay and
    // still keep a reserve; the price is the same quote the player is offered.
    for (const breakawayId of Object.keys(state.civilizations).sort()) {
      if (state.civilizations[breakawayId]?.breakaway?.originOwnerId !== civId) continue;
      const quote = getReabsorbQuote(state, civId, breakawayId);
      if (quote.ok && openGoldBudget(civId).affords(state, quote.cost, 'reunification')) {
        decisions.push({ action: 'reabsorb_breakaway', targetCiv: breakawayId, why: because({ 'a city that comes home': 1 }, 'points') });
      }
    }
  }
  return decisions;
}

/** Carries the batch out one by one, each asked again against the state the earlier ones left. */
function carryOutDecisions(
  state: GameState, turn: AITurn, decisions: Decisions,
): GameState {
  const { civId, bus, prepared, posture } = turn;
  const record = recordFor(state, turn);
  let next = state;
  const perception = prepared.perception;
  for (const decision of decisions) {
    const currentDiplomacy = next.civilizations[civId]?.diplomacy;
    if (!currentDiplomacy) {
      continue;
    }
    // Issue #435 guard: never write treaties or war records against an unmet
    // civ — those records count as contact evidence and mass-discover civs.
    if (!hasMetCivilization(next, civId, decision.targetCiv)) {
      continue;
    }
    // #1221: decisions were chosen as a batch from a snapshot, but each one runs against the state the earlier
    // ones left behind. Re-ask the same eligibility the player's executor enforces before writing anything;
    // a decision that is no longer legal is dropped, never forced through a bilateral writer.
    const decisionAllowed = decision.action === 'reabsorb_breakaway'
      ? resolveReabsorbBreakawayAction(next, civId, decision.targetCiv).ok
      : resolveDiplomaticAction(next, civId, decision.targetCiv, decision.action).ok;
    if (!decisionAllowed) {
      continue;
    }
    const before = next;
    switch (decision.action) {
      case 'declare_war':
        if (!canDeclareWarForPreparedPlan(
          next,
          prepared,
          decision.targetCiv,
        )) {
          break;
        }
        {
          const beforeWar = next;
          next = published(bus, declareMajorWar(next, civId, decision.targetCiv));
          if (next === beforeWar) break;
          next = rememberOvermatchedWar(next, civId, decision.targetCiv, next.opponentAI?.majorCivs[civId]?.primaryPlan ?? prepared.portfolio.primaryPlan);
          bus.emit('diplomacy:war-declared', { attackerId: civId, defenderId: decision.targetCiv, opponentKind: resolveOpponentKind(decision.targetCiv) });
          // #988: the AI states a purpose for a war it just started, from
          // only what it has perceived/knows publicly -- never omniscient
          // enemy state. A minor-civ target has no war-goal support (yet);
          // this only fires for major-civ opponents.
          if (resolveOpponentKind(decision.targetCiv) === 'major') {
            const goalChoice = chooseWarGoal({
              posture,
              map: next.map,
              opponentHasOverlord: next.civilizations[decision.targetCiv]?.diplomacy.vassalage.overlord != null,
              actorIsVassal: next.civilizations[civId]?.diplomacy.vassalage.overlord != null,
              ownCapitalPosition: getCapitalCity(next, civId)?.position ?? null,
              knownEnemyCities: perception.knownCities.filter(city => city.owner === decision.targetCiv),
              // #989: derived purely from civId's OWN war/diplomacy records
              // with this exact opponent -- never a global/hidden fact.
              isRecognizedRival: getRivalryProfile(next, civId, decision.targetCiv).status === 'rival',
            });
            if (goalChoice) {
              next = declareWarGoal(next, civId, decision.targetCiv, goalChoice.kind, goalChoice.targetCityId, next.turn);
            }
          }
        }
        // #526 MR7 Task 7.1: AI-declarer parity -- an AI that happens to declare war
        // on a crisis-struck civ eats the same opportunistic-war reputation penalty a
        // human would (accepted design note; teaching AI war-scoring to avoid this
        // timing is out of scope for this arc).
        next = published(bus, applyOpportunisticWarPenaltyIfCrisisStruck(next, civId, decision.targetCiv));
        break;
      case 'request_peace':
        next = published(bus, proposeTreatyAgreement(next, civId, decision.targetCiv, 'peace'));
        break;
      case 'non_aggression_pact':
      case 'trade_agreement':
      case 'open_borders':
      case 'alliance':
      case 'arms_control_pact': {
        next = published(bus, proposeTreatyAgreement(next, civId, decision.targetCiv, decision.action));
        break;
      }
      case 'demand_tribute':
        next = announced(bus, applyDiplomaticAction(next, civId, decision.targetCiv, 'demand_tribute')).state;
        break;
      case 'reabsorb_breakaway':
        next = announced(bus, applyReabsorbBreakawayAction(next, civId, decision.targetCiv)).state;
        break;
      // This loop carries out none of these.
      case 'defend_vassal': case 'demand_withdrawal': case 'invite_to_league': case 'join_embargo':
      case 'leave_league': case 'legacy_pact': case 'offer_vassalage': case 'petition_independence':
      case 'petition_league': case 'propose_embargo': case 'propose_league': case 'release_vassal':
        break;
    }
    if (next !== before) record(decision.action, decision.targetCiv, decision.why);
  }
  return next;
}

/** Offers a beaten enemy the vassalage a war was fought for. */
function imposeVassalage(state: GameState, turn: AITurn, strengths: DiplomaticStrengths): GameState {
  const { civId, bus } = turn;
  let next = state;
  const { self: selfStrength, others: otherStrengths } = strengths;
  // #988: convert decisive military advantage into the actual
  // force_vassalage goal via a real settlement offer -- ordinary combat
  // alone can never satisfy this goal (see war-goal-system.ts's
  // getWarGoalStatus: it is only 'satisfied' once the opponent's
  // vassalage.overlord is actually set, which only a settlement can do).
  for (const opponentId of next.civilizations[civId]?.diplomacy.atWarWith ?? []) {
    const goal = next.civilizations[civId]?.diplomacy.warGoals?.[opponentId];
    if (goal?.kind !== 'force_vassalage') continue;
    if (getWarGoalStatus(next, civId, opponentId) !== 'active') continue;
    const theirStrength = otherStrengths[opponentId]?.midpoint ?? 0;
    const ownStrength = selfStrength.midpoint;
    const advantage = ownStrength > 0 && theirStrength > 0 ? ownStrength / theirStrength : 1;
    if (advantage < FORCE_VASSALAGE_SETTLEMENT_ADVANTAGE_THRESHOLD) continue;
    const terms = [{ kind: 'vassalize', vassalId: opponentId, overlordId: civId }] as const;
    if (!validateSettlementOffer(next, civId, opponentId, terms).ok) continue;
    const before = next;
    next = published(bus, proposeSettlement(
      next, civId, opponentId, terms,
      {
        relationship: getRelationship(ownCiv(next, civId).diplomacy, opponentId),
        targetVisibleStrength: theirStrength,
        proposerVisibleStrength: ownStrength,
      },
    ));
    if (next !== before) {
      recordFor(state, turn)('impose_vassalage', opponentId, because({
        'our strength against theirs': advantage, 'what a rout takes': -FORCE_VASSALAGE_SETTLEMENT_ADVANTAGE_THRESHOLD,
      }, 'strength'));
    }
  }
  return next;
}

/** A civilization too weak to stand alone offers itself as a vassal. */
function seekOverlord(state: GameState, turn: AITurn, strengths: DiplomaticStrengths): GameState {
  const { civId, bus, posture } = turn;
  let next = state;
  const { self: selfStrength, others: otherStrengths } = strengths;
  const civilizationEra = resolveCivilizationEra(ownCiv(next, civId).techState.completed);
  // AI vassalage: offer vassalage if very weak
  const currentVassalCandidate = ownCiv(next, civId);
  const currentCities = getOwnedCityCount(next, civId);
  const currentMilitary = getVassalageMilitaryCount(next, civId);
  const eligibleOverlords = Object.fromEntries(Object.entries(otherStrengths).filter(([id]) =>
    getVassalageEligibility(next, civId, id).ok));
  const vassalageDecision = evaluateVassalage(
    currentVassalCandidate.diplomacy, civilizationEra, selfStrength,
    currentCities, currentMilitary, eligibleOverlords, posture,
  );
  if (vassalageDecision && vassalageDecision.action === 'offer_vassalage') {
    const overlordId = vassalageDecision.targetCiv;
    if (next.civilizations[overlordId]?.diplomacy) {
      const before = next;
      next = reconcileMinorCivLeagues(published(bus, proposeVassalage(next, civId, overlordId)));
      if (next !== before) recordFor(state, turn)('offer_vassalage', overlordId, vassalageDecision.why);
    }
  }
  return next;
}

/** Joins the embargoes and leagues of civilizations it has met. */
function joinCommonCauses(state: GameState, turn: AITurn): GameState {
  const { civId, bus, personality, posture } = turn;
  const record = recordFor(state, turn);
  let next = state;
  // Vassals cannot make independent treaty, embargo, or league choices.
  const currentDiplomacy = next.civilizations[civId]?.diplomacy;
  const isCurrentVassal = Boolean(currentDiplomacy?.vassalage.overlord);

  // AI embargo: join embargoes proposed by met allied civs against met targets
  if (!isCurrentVassal && currentDiplomacy) {
    for (const embargo of next.embargoes) {
      if (embargo.participants.includes(civId) || embargo.targetCivId === civId) continue;
      const proposerId = embargo.participants[0];
      if (!proposerId) continue;
      if (
        !hasMetCivilization(next, civId, proposerId)
        || !hasMetCivilization(next, civId, embargo.targetCivId)
      ) {
        continue;
      }
      const why = evaluateEmbargoResponse(
        personality, currentDiplomacy.relationships, proposerId, embargo.targetCivId, posture,
      );
      if (why) {
        next = { ...next, embargoes: joinEmbargo(next.embargoes, embargo.id, civId) };
        record('join_embargo', embargo.id, why);
      }
    }
  }

  // AI league: accept league invitations only from met civilizations
  if (!isCurrentVassal && currentDiplomacy) {
    for (const league of next.defensiveLeagues) {
      if (league.members.includes(civId) || league.members.length === 0) continue;
      if (!league.members.every(memberId => hasMetCivilization(next, civId, memberId))) continue;
      const why = evaluateLeagueResponse(
        personality, currentDiplomacy.relationships, league.members, posture,
      );
      if (why) {
        next = { ...next, defensiveLeagues: inviteToLeague(next.defensiveLeagues, league.id, civId) };
        bus.emit('diplomacy:league-joined', { leagueId: league.id, civId });
        record('join_league', league.id, why);
      }
    }
  }
  return next;
}

/** Launches a strategic weapon where the doctrine calls for it. */
function considerStrategicLaunch(state: GameState, turn: AITurn): GameState {
  const { civId, bus } = turn;
  let next = state;
  // #545 MR5: AI strategic-launch doctrine. evaluateStrategicLaunchDecision
  // is the only decision function; executeStrategicLaunch (MR4) is the
  // only execution entry point -- never resolveStrategicStrike directly.
  // Cheap guard first: skip doctrine work entirely for the many civs with
  // no launch platform.
  if (getEligibleStrategicLaunchPlatforms(next, civId).length > 0) {
    const launchRng = createSimulationRng(next, {
      domain: 'ai-strategic-launch',
      actorId: civId,
    });
    const targetCityId = evaluateStrategicLaunchDecision(
      next, civId, resolveOpponentChallenge(next), launchRng,
    );
    if (targetCityId) {
      const targetCivId = next.cities[targetCityId]?.owner;
      const answering = targetCivId !== undefined && isStrategicStrikeRetaliation(next, civId, targetCivId);
      const result = executeStrategicLaunch(next, civId, targetCityId);
      if (result.ok && targetCivId) {
        recordFor(state, turn)('strategic_launch', targetCityId, because({
          [answering ? 'a strike to answer' : 'a war the first strike can end']: 1,
        }, 'points'));
        next = result.state;
        bus.emit('city:strategic-strike', {
          cityId: targetCityId,
          recipientCivId: targetCivId,
          actorCivId: civId,
          goldLost: result.goldLost, garrisonHpLost: result.garrison?.hpLost, garrisonObservedByActor: result.garrison?.observedByActor,
        });
      }
    }
  }
  return next;
}

export function conductDiplomacy(state: GameState, turn: AITurn): GameState {
  const { civId, bus, prepared, personality, posture } = turn;
  let next = state;
  const strengths = buildDiplomaticStrengthEstimates(
    prepared.perception, resolveCivilizationEra(ownCiv(next, civId).techState.completed),
  );
  next = carryOutDecisions(next, turn, decideDiplomacy(next, turn, strengths));
  next = imposeVassalage(next, turn, strengths);
  next = seekOverlord(next, turn, strengths);
  next = joinCommonCauses(next, turn);
  next = considerStrategicLaunch(next, turn);
  const record = recordFor(state, turn);
  next = applyAiMinorCivPeace(next, civId, bus, turn.findings.primaryPlanMadeProgress, record);
  next = applyAiCityStateWar(next, civId, personality, posture, bus, record);
  next = applyAiMinorCivReparations(next, civId, personality, posture, record);
  next = applyAiMinorCivGifts(next, civId, personality, posture, record);
  return next;
}
