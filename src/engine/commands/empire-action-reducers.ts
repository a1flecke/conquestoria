import { assignCityFocus, setCityWorkedTile } from '@/domain/cities';
import { setPendingChallengeForCiv, setPendingOpponentChallenge } from '@/domain/civs';
import {
  assignNetworkPlan,
  beginAutonomySurge,
  cancelNetworkPlan,
  holdNetworkPlan,
  requestAutonomyPosture,
  retargetNetworkPlan,
} from '@/domain/networks';
import { chooseCircularManufacturingMaterial } from '@/domain/production';
import { setFuelConservationPolicy } from '@/domain/resources';
import {
  initializeLegendaryWonderProjectsForCity,
  startLegendaryWonderBuild,
} from '@/domain/wonders';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { applyHoardChoice } from '@/systems/beast-system';
import { recordAssessmentDigest } from '@/systems/assessment-history';
import { setCityLevy } from '@/systems/city-levy-system';
import { chooseEventChainOption } from '@/systems/event-chain-choices';
import { setFederalismStance } from '@/systems/faction-federalism';
import { setGovernancePolicy } from '@/systems/governance-policy-system';
import { assignGovernor, moveGovernor, removeGovernor } from '@/systems/governor-system';
import { donateToContest } from '@/systems/grand-contest-actions';
import { spawnGeneralForCiv } from '@/systems/great-general-system';
import { establishQuestAwareRoute } from '@/systems/quest-aware-trade-system';
import { minorCivQuestTransitionEvents } from '@/systems/quest-chain-system';
import {
  getMarketProcurementPolicy,
  refreshMarketOffers,
  setCommerceResourcePolicy,
  setMarketProcurementPolicy,
} from '@/systems/resource-market-offers';
import { setRouteProcurement } from '@/systems/resource-procurement';
import { applyRouteControl } from '@/systems/trade-route-lifecycle';
import { rejectCommand } from './city-tech-reducers';
import type {
  EmpireActionCommand,
  EmpireActionOutcome,
  EmpireCommandAction,
} from './empire-action-types';
import type { CommandResult } from './types';

type ReducerGameState = CommandResult['state'];

function rejectEmpireAction(
  state: ReducerGameState,
  actionKind: EmpireCommandAction['kind'],
  reason: string,
  message?: string,
): Extract<CommandResult, { ok: false }> {
  return rejectCommand(state, 'illegal-empire-action', {
    detail: message ?? reason,
    empireActionRejection: { actionKind, reason, ...(message !== undefined ? { message } : {}) },
  });
}

export function reduceEmpireAction(
  state: ReducerGameState,
  command: EmpireActionCommand,
): CommandResult<EmpireActionOutcome> {
  if (command.actor.kind === 'world') {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: 'World actor cannot execute empire actions.',
    });
  }
  const actorCivId = command.actor.civId;
  const actorCiv = state.civilizations[actorCivId];
  if (!actorCiv || actorCiv.isEliminated) {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: `Civilization ${actorCivId} is not active.`,
    });
  }
  const { action } = command;
  const eventBuffer = new GameEventBuffer();

  const accept = (
    nextRawState: ReducerGameState,
    outcome: Omit<EmpireActionOutcome, 'kind' | 'actionKind'>,
  ): CommandResult<EmpireActionOutcome> => {
    const nextSequence = (state.commandSequence ?? 0) + 1;
    const nextState: ReducerGameState = {
      ...nextRawState,
      commandSequence: nextSequence,
    };
    return {
      ok: true,
      state: nextState,
      commandSequence: nextSequence,
      events: eventBuffer.drain(),
      outcome: {
        kind: 'empire:action',
        actionKind: action.kind,
        ...outcome,
      },
    };
  };

  switch (action.kind) {
    case 'set-governance-policy': {
      const result = setGovernancePolicy(state, actorCivId, action.policyId, action.enabled);
      if (!result.ok) {
        return rejectEmpireAction(state, 'set-governance-policy', 'policy-unavailable', result.message);
      }
      return accept(result.state, { message: result.message });
    }

    case 'assign-governor': {
      const result = assignGovernor(state, actorCivId, action.cityId);
      if (!result.ok) {
        return rejectEmpireAction(state, 'assign-governor', 'governor-unavailable', result.message);
      }
      return accept(result.state, { message: result.message });
    }

    case 'remove-governor': {
      const result = removeGovernor(state, actorCivId, action.cityId);
      if (!result.ok) {
        return rejectEmpireAction(state, 'remove-governor', 'governor-unavailable', result.message);
      }
      return accept(result.state, { message: result.message });
    }

    case 'move-governor': {
      const result = moveGovernor(state, actorCivId, action.fromCityId, action.toCityId);
      if (!result.ok) {
        return rejectEmpireAction(state, 'move-governor', 'governor-unavailable', result.message);
      }
      return accept(result.state, { message: result.message });
    }

    case 'set-federalism': {
      const result = setFederalismStance(state, actorCivId, action.enabled);
      if (!result.ok) {
        return rejectEmpireAction(state, 'set-federalism', 'federalism-unavailable', result.message);
      }
      return accept(result.state, { message: result.message });
    }

    case 'set-city-focus': {
      const city = state.cities[action.cityId];
      if (!city || city.owner !== actorCivId) {
        return rejectEmpireAction(state, 'set-city-focus', 'not-city-owner');
      }
      const result = assignCityFocus(state, action.cityId, action.focus);
      return accept(result.state, { changed: result.state !== state });
    }

    case 'toggle-worked-tile': {
      const city = state.cities[action.cityId];
      if (!city || city.owner !== actorCivId) {
        return rejectEmpireAction(state, 'toggle-worked-tile', 'not-city-owner');
      }
      const result = setCityWorkedTile(state, action.cityId, action.coord, action.worked);
      if (!result.changed) {
        return rejectEmpireAction(state, 'toggle-worked-tile', result.reason ?? 'unchanged');
      }
      return accept(result.state, { changed: true });
    }

    case 'set-city-levy': {
      const result = setCityLevy(state, { cityId: action.cityId, actorId: actorCivId, enabled: action.enabled });
      if (!result.ok) {
        return rejectEmpireAction(state, 'set-city-levy', result.reason);
      }
      return accept(result.state, {});
    }

    case 'start-legendary-wonder': {
      const city = state.cities[action.cityId];
      if (!city || city.owner !== actorCivId) {
        return rejectEmpireAction(state, 'start-legendary-wonder', 'not-city-owner');
      }
      const outcome = startLegendaryWonderBuild(state, actorCivId, action.cityId, action.wonderId);
      if (outcome.state === state && outcome.events.length === 0) {
        return rejectEmpireAction(state, 'start-legendary-wonder', 'wonder-unavailable');
      }
      eventBuffer.enqueue(outcome.events);
      return accept(outcome.state, {});
    }

    case 'init-legendary-wonders': {
      const city = state.cities[action.cityId];
      if (!city || city.owner !== actorCivId) {
        return rejectEmpireAction(state, 'init-legendary-wonders', 'not-city-owner');
      }
      const next = initializeLegendaryWonderProjectsForCity(state, actorCivId, action.cityId);
      if (next === state) {
        return rejectEmpireAction(state, 'init-legendary-wonders', 'unchanged');
      }
      return accept(next, {});
    }

    case 'choose-circular-manufacturing': {
      try {
        const next = chooseCircularManufacturingMaterial(state, actorCivId, action.material);
        return accept(next, {});
      } catch (error) {
        return rejectEmpireAction(
          state,
          'choose-circular-manufacturing',
          'material-unavailable',
          error instanceof Error ? error.message : 'That material choice is unavailable.',
        );
      }
    }

    case 'choose-event-chain': {
      const result = chooseEventChainOption(state, action.chainId, action.optionId, actorCivId);
      if (!result.ok) {
        return rejectEmpireAction(state, 'choose-event-chain', 'event-chain-unavailable', result.message);
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, {});
    }

    case 'apply-hoard-choice': {
      const pending = (state.beasts?.pendingHoardChoices ?? []).find(
        entry => entry.lairId === action.lairId && entry.civId === actorCivId,
      );
      const lair = state.beasts?.lairs[action.lairId];
      if (!pending || !lair) {
        return rejectEmpireAction(state, 'apply-hoard-choice', 'no-pending-hoard');
      }
      const next = applyHoardChoice(state, action.lairId, actorCivId, action.choice, eventBuffer);
      if (next === state) {
        return rejectEmpireAction(state, 'apply-hoard-choice', 'no-pending-hoard');
      }
      eventBuffer.emit('beast:hoard-claimed', {
        lairId: action.lairId,
        beastId: lair.beastId,
        civId: actorCivId,
        choice: action.choice,
      });
      return accept(next, {});
    }

    case 'spawn-general': {
      const next = spawnGeneralForCiv(state, actorCivId, action.generalDefinitionId);
      if (next === state) {
        return rejectEmpireAction(state, 'spawn-general', 'no-pending-general');
      }
      return accept(next, {});
    }

    case 'set-pending-challenge': {
      const next = action.scope === 'opponent'
        ? setPendingOpponentChallenge(state, action.challenge)
        : setPendingChallengeForCiv(state, actorCivId, action.challenge);
      return accept(next, { changed: next !== state });
    }

    case 'set-superweapons-setting': {
      const next: ReducerGameState = {
        ...state,
        settings: { ...state.settings, superweapons: action.preference },
      };
      return accept(next, { changed: state.settings.superweapons !== action.preference });
    }

    case 'record-assessment-digest': {
      const next = recordAssessmentDigest(state, actorCivId);
      return accept(next, { changed: next !== state });
    }

    case 'establish-trade-route': {
      const unit = state.units[action.caravanId];
      if (!unit || unit.owner !== actorCivId) {
        return rejectEmpireAction(state, 'establish-trade-route', 'not-unit-owner');
      }
      const routeResult = establishQuestAwareRoute(state, action.caravanId, action.toCityId, {
        automated: action.automated ?? false,
        ...(action.originCityId !== undefined ? { originCityId: action.originCityId } : {}),
        ...(action.mode !== undefined ? { mode: action.mode } : {}),
        ...(action.procurement !== undefined ? { procurement: action.procurement } : {}),
      });
      if (!routeResult.ok) {
        return rejectEmpireAction(state, 'establish-trade-route', routeResult.reason);
      }
      let next = routeResult.state;
      if (action.marketPolicyPatch) {
        const { roundBudget: currentBudget, ...policy } = getMarketProcurementPolicy(next, actorCivId);
        const roundBudget = action.marketPolicyPatch.roundBudget === null
          ? undefined
          : action.marketPolicyPatch.roundBudget ?? currentBudget;
        next = setMarketProcurementPolicy(next, actorCivId, {
          ...policy,
          ...(roundBudget !== undefined ? { roundBudget } : {}),
          treasuryFloor: action.marketPolicyPatch.treasuryFloor ?? policy.treasuryFloor,
        });
      }
      if (action.refreshOffersBeforeProcurement) {
        next = refreshMarketOffers(next);
      }
      if (action.postProcurementTerms) {
        next = setRouteProcurement(next, routeResult.route.id, action.postProcurementTerms);
      }
      eventBuffer.enqueue(minorCivQuestTransitionEvents(routeResult.questTransitions));
      const currentRoute = next.marketplace?.tradeRoutes.find(route => route.id === routeResult.route.id)
        ?? routeResult.route;
      eventBuffer.emit('trade:route-created', { route: currentRoute });
      return accept(next, { routeId: currentRoute.id });
    }

    case 'control-trade-route': {
      const result = applyRouteControl(state, action.routeId, action.control, actorCivId);
      if (!result.ok) {
        return rejectEmpireAction(state, 'control-trade-route', result.reason);
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, {});
    }

    case 'set-commerce-policy': {
      const next = setCommerceResourcePolicy(state, action.policy);
      return accept(next, { changed: next !== state });
    }

    case 'set-fuel-conservation': {
      const next = setFuelConservationPolicy(state, actorCivId, action.policy);
      return accept(next, { changed: next !== state });
    }

    case 'donate-grand-contest': {
      const result = donateToContest(state, actorCivId, action.amount);
      if (!result.ok) {
        return rejectEmpireAction(state, 'donate-grand-contest', result.reason);
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, {});
    }

    case 'network-assign-unit': {
      const source = state.units[action.sourceUnitId];
      if (!source || source.owner !== actorCivId) {
        return rejectEmpireAction(state, 'network-assign-unit', 'not-unit-owner');
      }
      const current = Object.values(state.autonomyByCiv?.[actorCivId]?.plans ?? {})
        .find(plan => plan.sourceUnitId === action.sourceUnitId);
      const stateForAssignment = current && current.definitionId !== action.definitionId
        ? holdNetworkPlan(state, actorCivId, action.sourceUnitId).state
        : state;
      const result = current && current.definitionId === action.definitionId
        ? retargetNetworkPlan(state, actorCivId, current.id, { kind: 'city', cityId: action.cityId })
        : assignNetworkPlan(stateForAssignment, {
          ownerCivId: actorCivId,
          sourceUnitId: action.sourceUnitId,
          definitionId: action.definitionId,
          target: { kind: 'city', cityId: action.cityId },
        });
      if (!result.validation.ok) {
        return rejectEmpireAction(state, 'network-assign-unit', 'network-unavailable');
      }
      return accept(result.state, {});
    }

    case 'network-hold': {
      const source = state.units[action.sourceUnitId];
      if (!source || source.owner !== actorCivId) {
        return rejectEmpireAction(state, 'network-hold', 'not-unit-owner');
      }
      const result = holdNetworkPlan(state, actorCivId, action.sourceUnitId);
      return accept(result.state, {});
    }

    case 'network-assign-plan': {
      if (action.request.ownerCivId !== actorCivId) {
        return rejectEmpireAction(state, 'network-assign-plan', 'unauthorized-owner');
      }
      const result = assignNetworkPlan(state, action.request);
      if (!result.validation.ok) {
        return rejectEmpireAction(state, 'network-assign-plan', 'network-unavailable');
      }
      return accept(result.state, {});
    }

    case 'network-cancel-plan': {
      const result = cancelNetworkPlan(state, actorCivId, action.planId);
      return accept(result.state, {});
    }

    case 'network-surge': {
      const result = beginAutonomySurge(state, actorCivId, action.planId);
      if (!result.validation.ok) {
        return rejectEmpireAction(state, 'network-surge', 'surge-unavailable');
      }
      eventBuffer.emit('network:audio-cue', { cue: 'surge', viewerIds: [actorCivId] });
      return accept(result.state, {});
    }

    case 'network-posture': {
      const next = requestAutonomyPosture(state, actorCivId, action.posture);
      return accept(next, {});
    }
  }
}
