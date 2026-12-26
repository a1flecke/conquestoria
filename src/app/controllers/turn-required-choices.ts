/** The idle-city / research chooser and the religion-boon gate that block ending a turn. */
import { chooseBoon } from '@/systems/religion-system';
import { getIdleCityIds, getRecommendedIdleCityChoice, needsResearchChoice, enqueueResearch, enqueueCityProduction, ENQUEUE_DENIAL_MESSAGES } from '@/systems/planning-system';
import { calculateCivResearchOutput } from '@/systems/research-output-system';
import { getAvailableTechs, getEffectiveTechCost, getTechById } from '@/systems/tech-system';
import { getProductionDisplayName } from '@/systems/city-production-presentation';
import { estimateTurnsToComplete } from '@/systems/pacing-model';
import type { TurnFlowController, TurnFlowControllerDeps } from './turn-flow-shared';

type GameState = ReturnType<TurnFlowControllerDeps['session']['getState']>;

/** One line saying what a technology gives, so the quick pick is not a list of bare names (#1692). */
function describeResearchChoice(tech: ReturnType<typeof getAvailableTechs>[number]): string {
  const unlocked = [...(tech.unlocksUnits ?? []), ...(tech.unlocksBuildings ?? [])].map(getProductionDisplayName);
  const parts = [
    ...(unlocked.length > 0 ? [`Unlocks ${unlocked.join(', ')}`] : []),
    ...tech.unlocks,
  ];
  return parts.slice(0, 2).join(' · ');
}

export interface TurnRequiredChoices {
  closeRequiredChoicePanel: TurnFlowController['closeRequiredChoicePanel'];
  showReligionBoonIfNeeded: TurnFlowController['showReligionBoonIfNeeded'];
  refreshRequiredChoicesAfterAction: TurnFlowController['refreshRequiredChoicesAfterAction'];
  showRequiredChoicesIfNeeded: TurnFlowController['showRequiredChoicesIfNeeded'];
}

function getPendingReligionBoon(state: GameState) {
  const civId = state.currentPlayer;
  if (!state.civilizations[civId]?.isHuman) return undefined;
  const religion = Object.values(state.religions ?? {}).find(entry => entry.ownerCivId === civId);
  return religion && religion.boon === undefined ? religion : undefined;
}

export function hasRequiredTurnChoices(state: GameState): boolean {
  const civId = state.currentPlayer;
  return Boolean(getPendingReligionBoon(state))
    || needsResearchChoice(state, civId)
    || getIdleCityIds(state, civId).some(cityId => getRecommendedIdleCityChoice(state, civId, cityId) !== null);
}

export function createTurnRequiredChoices(deps: TurnFlowControllerDeps): TurnRequiredChoices {
  const { session, uiLayer, router } = deps;
  const views = deps.panelViews.turnFlow;

  type ChoiceModalState = 'active' | 'resolved';

  function closeRequiredChoicePanel(): void {
    const panel = deps.getElementById('required-choice-panel');
    if (!panel) return;
    panel.remove();
    deps.setBlockingOverlay(null);
  }

  function closeReligionBoonModal(): void {
    const modal = deps.getElementById('religion-boon-modal');
    if (!modal) return;
    modal.remove();
    deps.setBlockingOverlay(null);
  }

  // A founded religion has no effects until its owner picks a boon, so ending the turn re-prompts.
  function showReligionBoonIfNeeded(): boolean {
    const stateAtOpen = session.getState();
    const ownReligion = getPendingReligionBoon(stateAtOpen);
    if (!ownReligion) {
      closeReligionBoonModal();
      return false;
    }
    if (deps.getElementById('religion-boon-modal')) return true;

    const openedViewerId = stateAtOpen.currentPlayer;
    const openedPlaythroughId = stateAtOpen.playthroughId;
    let modalState: ChoiceModalState = 'active';
    views.closePlanningPanels(document);
    deps.setBlockingOverlay('religion-boon');
    try {
      views.religionBoon(uiLayer, {
        religionName: ownReligion.name,
        onChooseBoon: (boon) => {
          if (modalState !== 'active') return;
          modalState = 'resolved';
          const liveState = session.getState();
          const liveReligion = getPendingReligionBoon(liveState);
          if (
            liveState.currentPlayer !== openedViewerId
            || liveState.playthroughId !== openedPlaythroughId
            || liveReligion?.id !== ownReligion.id
          ) {
            closeReligionBoonModal();
            return;
          }
          session.commit(chooseBoon(liveState, ownReligion.id, boon));
          closeReligionBoonModal();
          deps.showNotification(`${ownReligion.name} now grants ${boon}.`, 'success');
        },
      });
    } catch (error) {
      deps.setBlockingOverlay(null);
      throw error;
    }
    return true;
  }

  function refreshRequiredChoicesAfterAction(): void {
    views.closePlanningPanels(document);
    // The overlay stack is reference-counted: release before the next choice pushes, or each one leaks an entry.
    closeRequiredChoicePanel();
    showRequiredChoicesIfNeeded();
  }

  function showRequiredChoicesIfNeeded(): boolean {
    const stateAtOpen = session.getState();
    const civId = stateAtOpen.currentPlayer;
    const openedTurn = stateAtOpen.turn;
    const openedPlaythroughId = stateAtOpen.playthroughId;
    const idleCityIds = getIdleCityIds(stateAtOpen, civId);
    const missingResearch = needsResearchChoice(stateAtOpen, civId);
    const existing = deps.getElementById('required-choice-panel');

    if (!idleCityIds.length && !missingResearch) {
      closeRequiredChoicePanel();
      // Nothing required is blocking the screen: this is the moment to offer the turn-1 homeland choice (#1837).
      deps.maybeShowHomelandChoice();
      return false;
    }

    if (existing) {
      return true;
    }

    views.closePlanningPanels(document);

    const civ = deps.currentCiv();
    const sciencePerTurn = Math.max(1, calculateCivResearchOutput(session.getState(), civId).finalScience);
    const researchChoices = missingResearch
      ? getAvailableTechs(civ.techState).slice(0, 3).map(tech => ({
        techId: tech.id,
        label: tech.name,
        detail: describeResearchChoice(tech),
        turns: estimateTurnsToComplete({ cost: getEffectiveTechCost(tech, civ.techState.completed), outputPerTurn: sciencePerTurn }),
      }))
      : [];

    const cityChoices = idleCityIds
      .map(cityId => {
        const city = session.getState().cities[cityId];
        const choice = getRecommendedIdleCityChoice(session.getState(), civId, cityId);
        if (!city || !choice) {
          return null;
        }
        return {
          cityId,
          cityName: city.name,
          itemId: choice.itemId,
          label: choice.label,
          turns: choice.turns,
        };
      })
      .filter((choice): choice is NonNullable<typeof choice> => choice !== null);

    // Nothing to offer (an idle city with no buildable item): a prompt with no choice in it would
    // only block the screen.
    if (researchChoices.length === 0 && cityChoices.length === 0) {
      closeRequiredChoicePanel();
      deps.maybeShowHomelandChoice();
      return false;
    }

    let modalState: ChoiceModalState = 'active';
    const claimDecision = (): boolean => {
      if (modalState !== 'active') return false;
      modalState = 'resolved';
      return true;
    };
    const isSameChoiceContext = (): boolean => {
      const live = session.getState();
      return live.currentPlayer === civId
        && live.turn === openedTurn
        && live.playthroughId === openedPlaythroughId;
    };

    deps.setBlockingOverlay('required-choice');
    try {
      views.requiredChoice(uiLayer, {
        researchChoices,
        cityChoices,
        onBackToMap: () => {
          if (!claimDecision()) return;
          closeRequiredChoicePanel();
        },
        onChooseResearch: (techId) => {
          if (!claimDecision()) return;
          if (!isSameChoiceContext()) {
            closeRequiredChoicePanel();
            return;
          }
          const civ = deps.currentCiv();
          let nextTechState;
          try {
            nextTechState = enqueueResearch(civ.techState, techId);
          } catch (error) {
            const message = error instanceof Error ? error.message : 'That research choice is no longer available.';
            deps.showNotification(message, 'warning');
            refreshRequiredChoicesAfterAction();
            return;
          }
          session.commit({
            ...session.getState(),
            civilizations: {
              ...session.getState().civilizations,
              [session.getState().currentPlayer]: { ...civ, techState: nextTechState },
            },
          });
          deps.showNotification(`Researching ${getTechById(techId)?.name ?? techId}...`, 'info');
          refreshRequiredChoicesAfterAction();
        },
        onChooseCityBuild: (cityId, itemId) => {
          if (!claimDecision()) return;
          if (!isSameChoiceContext()) {
            closeRequiredChoicePanel();
            return;
          }
          const city = session.getState().cities[cityId];
          if (!city) {
            refreshRequiredChoicesAfterAction();
            return;
          }
          const result = enqueueCityProduction(session.getState(), cityId, itemId);
          if (!result.ok) {
            deps.showNotification(`${city.name}: ${ENQUEUE_DENIAL_MESSAGES[result.reason]}`, 'warning');
            refreshRequiredChoicesAfterAction();
            return;
          }
          session.commit(result.state);
          deps.showNotification(`${city.name}: queued ${getProductionDisplayName(itemId)}`, 'info');
          refreshRequiredChoicesAfterAction();
        },
        onOpenTech: () => {
          if (!claimDecision()) return;
          closeRequiredChoicePanel();
          if (!isSameChoiceContext()) return;
          router.open('tech');
        },
        onOpenCity: (cityId) => {
          if (!claimDecision()) return;
          if (!isSameChoiceContext()) {
            closeRequiredChoicePanel();
            return;
          }
          const city = session.getState().cities[cityId];
          if (!city || city.owner !== session.getState().currentPlayer) {
            closeRequiredChoicePanel();
            return;
          }
          closeRequiredChoicePanel();
          deps.openCityPanelForCity(city);
        },
      });
    } catch (error) {
      deps.setBlockingOverlay(null);
      throw error;
    }
    return true;
  }

  return { closeRequiredChoicePanel, showReligionBoonIfNeeded, refreshRequiredChoicesAfterAction, showRequiredChoicesIfNeeded };
}
