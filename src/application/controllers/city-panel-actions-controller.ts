import { published } from '@/kernel/event-bus';
import { requireIndex } from '@/kernel/record-entry';
/**
 * City / empire-management panel openers (#1242), split out of the monolithic
 * `panel-actions-controller.ts`. Covers the City panel and its production /
 * wonder / crisis callbacks, the City overview, Strategic arsenal, Governance,
 * Victory progress, and the unit-stack picker (a stack often resolves to its
 * city).
 *
 * No behaviour change: same panels, same publication (`session.commit`), same
 * copy. Cross-use-case openers (Wonder, City-cycling) go through
 * `PanelActionsCrossCalls` so this module never imports a peer controller.
 */
import type { City, GameState, HexCoord } from '@/core/types';
import { getStrategicArsenalSummaryPresentation } from '@/domain/superweapons';
import { getGovernancePresentation } from '@/systems/governance-presentation';
import { setGovernancePolicy } from '@/systems/governance-policy-system';
import { assignGovernor, removeGovernor, moveGovernor } from '@/systems/governor-system';
import type { CityPanelView, VictoryProgressSection } from '@/application/panel-views-port';
import { projectLegacyVictoryHubForViewer } from '@/systems/legacy-victory-presentation';
import { projectDominationProgressForViewer } from '@/systems/domination-presentation';
import { executeStrategicLaunch } from '@/systems/strategic-launch-execution-system';
import { initializeLegendaryWonderProjectsForCity, startLegendaryWonderBuild } from '@/domain/wonders';
import { chooseCircularManufacturingMaterial, getProductionDisplayName, TRAINABLE_UNITS } from '@/domain/production';
import {
  assignCityFocus,
  setCityWorkedTile,
} from '@/domain/cities';
import { setCityLevy } from '@/systems/city-levy-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { evaluateUnitUpgrade } from '@/systems/unit-upgrade-system';
import { dispatchPlayerCrisisChoiceCommand } from './command-diplomacy-crisis-dispatch';
import {
  dispatchPlayerCityProductionCommand,
  dispatchPlayerRushBuyCommand,
} from './command-move-dispatch';
import { controlTradeRoute, createPanelMountProbe, type PanelActionsCommonDeps, type PanelActionsCrossCalls } from './panel-actions-shared';

type VictoryProgressProjector = (state: GameState, viewerId: string) => VictoryProgressSection | undefined;

export interface CityPanelActionsController {
  openCityPanelForCity(city: City): void;
  openWonderPanelForCityId(selectedCityId: string): void;
  openCityOverviewPanel(): void;
  openStrategicArsenalPanel(): void;
  openGovernancePanel(): void;
  openVictoryProgressPanel(projectAdditionalProgress?: VictoryProgressProjector): void;
  closeVictoryProgressPanel(): void;
  refreshVictoryProgressPanel(): void;
  openUnitStackPicker(coord: HexCoord, unitIds: string[]): void;
}

export function createCityPanelActionsController(
  deps: PanelActionsCommonDeps,
  cross: PanelActionsCrossCalls,
): CityPanelActionsController {
  const views = deps.panelViews.city;
  interface ActiveVictoryProgressSession {
    panel: HTMLElement | null;
    isMounted: () => boolean;
    readonly render: (state: GameState) => void;
    unsubscribe: () => void;
  }

  interface ActiveCityPanelSession {
    readonly viewerId: string;
    readonly playthroughId: string | undefined;
    readonly cityId: string;
    view: CityPanelView | undefined;
    isMounted: () => boolean;
    unsubscribe: () => void;
  }

  let victoryProgressSession: ActiveVictoryProgressSession | null = null;
  let cityPanelSession: ActiveCityPanelSession | null = null;
  let wonderGeneration = 0;
  let overviewGeneration = 0;

  function closeCityPanel(): void {
    const active = cityPanelSession;
    cityPanelSession = null;
    active?.unsubscribe();
    active?.view?.close();
  }

  function openStrategicArsenalPanel(): void {
    const presentation = getStrategicArsenalSummaryPresentation(deps.session.getState(), deps.session.getState().currentPlayer);
    views.strategicArsenal(deps.uiLayer, presentation, () => {});
  }

  function openGovernancePanel(): void {
    const opened = deps.session.getState();
    const civId = opened.currentPlayer;
    const openingPlaythroughId = opened.playthroughId;
    const stillCurrent = (): boolean => {
      const live = deps.session.getState();
      return live.currentPlayer === civId && live.playthroughId === openingPlaythroughId;
    };
    const rerender = () => {
      if (!stillCurrent()) return;
      views.governance(
        deps.uiLayer,
        getGovernancePresentation(deps.session.getState(), civId),
        (policyId, enabled) => {
          if (!stillCurrent()) return;
          const result = setGovernancePolicy(deps.session.getState(), civId, policyId, enabled);
          if (!result.ok) {
            deps.showNotification(result.message, 'warning');
            return;
          }
          deps.session.commit(result.state);
          deps.showNotification(result.message, 'success');
          rerender();
        },
        (cityId, assign) => {
          if (!stillCurrent()) return;
          const result = assign
            ? assignGovernor(deps.session.getState(), civId, cityId)
            : removeGovernor(deps.session.getState(), civId, cityId);
          if (!result.ok) {
            deps.showNotification(result.message, 'warning');
            return;
          }
          deps.session.commit(result.state);
          deps.showNotification(result.message, 'success');
          rerender();
        },
        (fromCityId, toCityId) => {
          if (!stillCurrent()) return;
          const result = moveGovernor(deps.session.getState(), civId, fromCityId, toCityId);
          if (!result.ok) {
            deps.showNotification(result.message, 'warning');
            return;
          }
          deps.session.commit(result.state);
          deps.showNotification(result.message, 'success');
          rerender();
        },
        () => {},
      );
    };
    rerender();
  }

  function closeVictoryProgressPanel(): void {
    const active = victoryProgressSession;
    victoryProgressSession = null;
    if (!active) return;
    active.unsubscribe();
    active.panel?.remove();
    active.panel = null;
  }

  function refreshVictoryProgressPanel(): void {
    victoryProgressSession?.render(deps.session.getState());
  }

  function openVictoryProgressPanel(projectAdditionalProgress?: VictoryProgressProjector): void {
    deps.hud.closeDrawer();
    closeVictoryProgressPanel();
    deps.getElementById('victory-progress-panel')?.remove();
    const opened = deps.session.getState();
    const viewerId = opened.currentPlayer;
    const openingPlaythroughId = opened.playthroughId;
    const close = () => closeVictoryProgressPanel();
    const activeSession: ActiveVictoryProgressSession = {
      panel: null,
      isMounted: () => true,
      unsubscribe: () => {},
      render: (state: GameState) => {
        if (victoryProgressSession !== activeSession) return;
        if (activeSession.panel && !activeSession.isMounted()) {
          closeVictoryProgressPanel();
          return;
        }
        if (state.currentPlayer !== viewerId || state.playthroughId !== openingPlaythroughId) {
          close();
          return;
        }
        activeSession.panel?.remove();
        const nextPanel = views.victoryProgress(projectDominationProgressForViewer(state, viewerId), {
          onClose: close,
          onOpenDiplomacy: () => {
            close();
            deps.router.open('diplomacy');
          },
          onOpenCity: cityId => {
            const city = deps.session.getState().cities[cityId];
            if (!city || city.owner !== deps.session.getState().currentPlayer) {
              deps.showNotification('That city is no longer available to this seat.', 'info');
              return;
            }
            close();
            openCityPanelForCity(city);
          },
          onOpenEspionage: () => {
            close();
            deps.router.open('espionage');
          },
          onOpenTech: () => {
            close();
            deps.router.open('tech');
          },
          onOpenLegacyRoute: route => {
            close();
            if (route === 'diplomacy') {
              deps.router.open('diplomacy');
              return;
            }
            if (route === 'trade') {
              deps.router.open('marketplace');
              return;
            }
            const latest = deps.session.getState();
            const ownedCity = Object.values(latest.cities).find(c => c.owner === latest.currentPlayer);
            if (!ownedCity) {
              deps.showNotification('Found a city first to start building Wonders.', 'info');
              return;
            }
            if (route === 'wonders') {
              openWonderPanelForCityId(ownedCity.id);
            } else {
              openCityPanelForCity(ownedCity);
            }
          },
        }, projectAdditionalProgress?.(state, viewerId), projectLegacyVictoryHubForViewer(state, viewerId));
        activeSession.panel = nextPanel;
        deps.uiLayer.appendChild(nextPanel);
        activeSession.isMounted = createPanelMountProbe(deps.uiLayer, nextPanel);
      },
    };
    victoryProgressSession = activeSession;
    activeSession.render(deps.session.getState());
    activeSession.unsubscribe = deps.session.subscribe(activeSession.render);
  }

  function openWonderPanelForCityId(selectedCityId: string): void {
    const opened = deps.session.getState();
    if (!opened.cities[selectedCityId]) return;
    const viewerId = opened.currentPlayer;
    const playthroughId = opened.playthroughId;

    const openWonderPanel = () => {
      const state = deps.session.getState();
      if (state.currentPlayer !== viewerId || state.playthroughId !== playthroughId) {
        deps.getElementById('wonder-panel')?.remove();
        return;
      }
      const generation = ++wonderGeneration;
      const closeIfCurrent = (): void => {
        if (wonderGeneration !== generation) return;
        wonderGeneration++;
        deps.getElementById('wonder-panel')?.remove();
      };
      const guardCurrent = (): boolean => {
        if (wonderGeneration !== generation) return false;
        const live = deps.session.getState();
        if (live.currentPlayer !== viewerId || live.playthroughId !== playthroughId) {
          closeIfCurrent();
          return false;
        }
        return true;
      };
      deps.getElementById('wonder-panel')?.remove();
      views.wonder(deps.uiLayer, state, selectedCityId, {
        onStartBuild: (buildCityId, wonderId) => {
          if (!guardCurrent()) return;
          const live = deps.session.getState();
          deps.session.commit(published(deps.bus, startLegendaryWonderBuild(live, live.currentPlayer, buildCityId, wonderId)));
          const targetCity = deps.session.getState().cities[buildCityId];
          if (targetCity) {
            const productionItemId = `legendary:${wonderId}`;
            if (targetCity.productionQueue[0] === productionItemId) {
              deps.showNotification(`${targetCity.name}: preparing ${getProductionDisplayName(productionItemId)}`, 'info');
            } else {
              deps.showNotification(`${targetCity.name}: ${getProductionDisplayName(productionItemId)} is not ready to start.`, 'warning');
            }
            openWonderPanel();
          }
        },
        onClose: closeIfCurrent,
      });
    };
    // Opening the panel lazily initialises its project records; publish only if that changed anything.
    const initialized = initializeLegendaryWonderProjectsForCity(opened, viewerId, selectedCityId);
    if (initialized !== opened) deps.session.commit(initialized);
    openWonderPanel();
  }

  function openCityOverviewPanel(): void {
    deps.hud.closeDrawer();
    const opening = deps.session.getState();
    const viewerId = opening.currentPlayer;
    const playthroughId = opening.playthroughId;
    const generation = ++overviewGeneration;
    const closeIfCurrent = (): void => {
      if (overviewGeneration !== generation) return;
      overviewGeneration++;
      deps.getElementById('city-overview-panel')?.remove();
    };
    const guardCurrent = (): boolean => {
      if (overviewGeneration !== generation) return false;
      const live = deps.session.getState();
      if (live.currentPlayer !== viewerId || live.playthroughId !== playthroughId) {
        closeIfCurrent();
        return false;
      }
      return true;
    };
    const existing = deps.getElementById('city-overview-panel');
    if (existing) existing.remove();
    views.overview(deps.uiLayer, opening, {
      onOpenCity: (cityId) => {
        if (!guardCurrent()) return;
        closeIfCurrent();
        const city = deps.session.getState().cities[cityId];
        if (city) openCityPanelForCity(city);
      },
      onFocusCity: (cityId) => {
        if (!guardCurrent()) return;
        closeIfCurrent();
        const city = deps.session.getState().cities[cityId];
        if (city) deps.renderLoop.camera.centerOn(city.position);
      },
      onAppeaseFaction: (cityId) => {
        if (!guardCurrent()) return;
        deps.diplomacyActions.handleAppeaseFaction(cityId);
        openCityOverviewPanel(); // re-render with updated unrest/gold state
      },
      onConcedeToMovement: (cityId) => {
        if (!guardCurrent()) return;
        deps.diplomacyActions.handleConcedeToMovement(cityId);
        openCityOverviewPanel(); // re-render with updated unrest/gold state
      },
      onClose: closeIfCurrent,
    });
  }

  function openUnitStackPicker(coord: HexCoord, unitIds: string[]): void {
    const panel = deps.getElementById('info-panel');
    if (!panel) return;

    views.unitStack(panel, deps.session.getState(), coord, unitIds, {
      onSelectUnit: (unitId) => deps.selectionController.selectUnit(unitId),
      onOpenCity: (cityId) => {
        const city = deps.session.getState().cities[cityId];
        if (!city) return;
        deps.getElementById('tech-panel')?.remove();
        closeCityPanel();
        deps.getElementById('city-panel')?.remove();
        deps.getElementById('espionage-panel')?.remove();
        deps.getElementById('diplomacy-panel')?.remove();
        deps.getElementById('marketplace-panel')?.remove();
        deps.getElementById('council-panel')?.remove();
        deps.selectionController.deselectUnit();
        openCityPanelForCity(city);
      },
      onClose: () => deps.selectionController.deselectUnit(),
    }, { selectedUnitId: deps.selection.getSelectedUnitId() });
  }

  function openCityPanelForCity(city: City): void {
    deps.hud.closeDrawer();
    if (city.owner !== deps.session.getState().currentPlayer) return;

    closeCityPanel();
    const openedState = deps.session.getState();
    const viewerId = openedState.currentPlayer;
    const openingPlaythroughId = openedState.playthroughId;
    const activeSession: ActiveCityPanelSession = {
      viewerId,
      playthroughId: openingPlaythroughId,
      cityId: city.id,
      view: undefined,
      isMounted: () => false,
      unsubscribe: () => {},
    };
    cityPanelSession = activeSession;
    const guardCitySession = (): boolean => {
      if (cityPanelSession !== activeSession) return false;
      const live = deps.session.getState();
      const liveCity = live.cities[city.id];
      if (
        live.currentPlayer !== viewerId
        || live.playthroughId !== openingPlaythroughId
        || !liveCity
        || liveCity.owner !== viewerId
      ) {
        closeCityPanel();
        return false;
      }
      return true;
    };
    const view = views.cityPanel(deps.uiLayer, city, openedState, {
      art: deps.art,
      onBuild: (cityId, itemId) => {
        if (!guardCitySession()) return;
        const targetCity = deps.session.getState().cities[cityId];
        if (!targetCity) return;
        const result = dispatchPlayerCityProductionCommand(
          { session: deps.session, bus: deps.bus },
          { cityId, edit: { kind: 'enqueue', itemId } },
        );
        if (!result.ok) {
          deps.showNotification(`${targetCity.name}: ${result.message}`, 'warning');
          return;
        }
        deps.showNotification(`${targetCity.name}: queued ${getProductionDisplayName(itemId)}`, 'info');
        return deps.session.getState();
      },
      onPrepareStrategicLaunch: (cityId: string) => {
        if (!guardCitySession()) return;
        const opened = deps.session.getState();
        const launchingCity = opened.cities[cityId];
        if (!launchingCity || launchingCity.owner !== opened.currentPlayer) return;
        const launchViewerId = opened.currentPlayer;
        const launchTurn = opened.turn;
        const launchPlaythroughId = opened.playthroughId;
        type LaunchDecisionState = 'pending' | 'settled';
        let launchState: LaunchDecisionState = 'pending';
        const stillCurrent = (): boolean => {
          const live = deps.session.getState();
          return live.currentPlayer === launchViewerId
            && live.turn === launchTurn
            && live.playthroughId === launchPlaythroughId
            && live.cities[cityId]?.owner === launchViewerId;
        };
        views.strategicLaunch(deps.uiLayer, opened, launchViewerId, {
          onSetPreview: preview => {
            if (preview === null) {
              deps.renderLoop.setStrategicLaunchPreview(null);
              return;
            }
            if (launchState !== 'pending' || !stillCurrent()) return;
            deps.renderLoop.setStrategicLaunchPreview(preview);
          },
          onConfirmLaunch: targetCityId => {
            if (launchState !== 'pending') return;
            launchState = 'settled';
            if (!stillCurrent()) return;
            const live = deps.session.getState();
            const targetCivId = live.cities[targetCityId]?.owner;
            const result = executeStrategicLaunch(live, launchViewerId, targetCityId);
            if (result.ok && targetCivId) {
              deps.session.commit(result.state);
              deps.showNotification('Strategic strike launched.', 'warning');
              deps.bus.emit('city:strategic-strike', { cityId: targetCityId, recipientCivId: targetCivId, actorCivId: launchViewerId, goldLost: result.goldLost, garrisonHpLost: result.garrison?.hpLost, garrisonObservedByActor: result.garrison?.observedByActor });
            }
          },
          onClose: () => {},
        });
      },
      onMoveQueueItem: (cityId, fromIndex, toIndex) => {
        if (!guardCitySession()) return;
        const targetCity = deps.session.getState().cities[cityId];
        if (!targetCity) return;
        const result = dispatchPlayerCityProductionCommand(
          { session: deps.session, bus: deps.bus },
          {
            cityId,
            edit: {
              kind: 'reorder',
              fromIndex,
              toIndex,
              expectedQueueRevision: targetCity.productionMaterials?.queueRevision ?? 0,
            },
          },
        );
        if (!result.ok) {
          if (result.reason !== 'city-not-found') {
            deps.showNotification(result.message, 'warning');
          }
          return deps.session.getState();
        }
        return deps.session.getState();
      },
      onRemoveQueueItem: (cityId, index) => {
        if (!guardCitySession()) return;
        const targetCity = deps.session.getState().cities[cityId];
        if (!targetCity) return;
        const result = dispatchPlayerCityProductionCommand(
          { session: deps.session, bus: deps.bus },
          {
            cityId,
            edit: {
              kind: 'remove',
              index,
              expectedQueueRevision: targetCity.productionMaterials?.queueRevision ?? 0,
            },
          },
        );
        if (!result.ok) {
          if (result.reason !== 'city-not-found') {
            deps.showNotification(result.message, 'warning');
          }
          return deps.session.getState();
        }
        return deps.session.getState();
      },
      onOpenWonderPanel: (selectedCityId) => {
        if (!guardCitySession()) return;
        openWonderPanelForCityId(selectedCityId);
      },
      onSetCityFocus: (cityId, focus) => {
        if (!guardCitySession()) return;
        const result = assignCityFocus(deps.session.getState(), cityId, focus);
        deps.session.commit(result.state);
        deps.showNotification(`${requireIndex(deps.session.getState().cities, cityId).name} reassigned citizens for ${focus} focus.`, 'info');
        return deps.session.getState();
      },
      onToggleWorkedTile: (cityId, coord, worked) => {
        if (!guardCitySession()) return;
        const result = setCityWorkedTile(deps.session.getState(), cityId, coord, worked);
        deps.session.commit(result.state);
        if (!result.changed && result.reason === 'claimed') {
          deps.showNotification('That tile is already worked by another city.', 'warning');
        }
        return deps.session.getState();
      },
      onClose: () => {
        if (cityPanelSession !== activeSession) return;
        closeCityPanel();
      },
      onTip: (message) => {
        if (!guardCitySession()) return;
        deps.showNotification(message, 'info');
      },
      onSelectUnit: (unitId) => {
        if (!guardCitySession()) return;
        deps.selectionController.selectUnit(unitId);
      },
      onRouteControl: (routeId, action) => {
        if (!guardCitySession()) return;
        controlTradeRoute(deps, routeId, action);
      },
      onEstablishRoute: (caravanUnitId) => {
        if (!guardCitySession()) return;
        deps.diplomacyActions.handleEstablishRoute(caravanUnitId);
      },
      onPrevCity: () => {
        if (!guardCitySession()) return;
        const cities = deps.currentCiv().cities;
        if (cities.length <= 1) return;
        const currentIdx = cities.indexOf(city.id);
        const prevIdx = (currentIdx - 1 + cities.length) % cities.length;
        const prevCity = deps.session.getState().cities[requireIndex(cities, prevIdx)];
        if (prevCity) openCityPanelForCity(prevCity);
      },
      onNextCity: () => {
        if (!guardCitySession()) return;
        const cities = deps.currentCiv().cities;
        if (cities.length <= 1) return;
        const currentIdx = cities.indexOf(city.id);
        const nextIdx = (currentIdx + 1) % cities.length;
        const nextCity = deps.session.getState().cities[requireIndex(cities, nextIdx)];
        if (nextCity) openCityPanelForCity(nextCity);
      },
      onUpgradeUnit: (unitId) => {
        if (!guardCitySession()) return;
        const unit = deps.session.getState().units[unitId];
        if (!unit || unit.owner !== deps.session.getState().currentPlayer) return;
        const targetType = TRAINABLE_UNITS.find(entry => entry.type === unit.type)?.upgradesTo;
        if (!targetType) return;
        const upgrade = evaluateUnitUpgrade(deps.session.getState(), unitId, targetType);
        if (!upgrade.canUpgrade || !upgrade.targetType) return;
        if (deps.executeUpgrade(unitId, upgrade.targetType)) {
          deps.showNotification(`Upgraded to ${UNIT_DEFINITIONS[upgrade.targetType].name}!`, 'success');
        }
      },
      onSetIdleProduction: (cityId, mode) => {
        if (!guardCitySession()) return;
        const targetCity = deps.session.getState().cities[cityId];
        if (!targetCity) return;
        dispatchPlayerCityProductionCommand(
          { session: deps.session, bus: deps.bus },
          { cityId, edit: { kind: 'set-idle', mode } },
        );
        return deps.session.getState();
      },
      onRushBuyActiveProduction: (cityId, expectedOccurrence) => {
        if (!guardCitySession()) return deps.session.getState();
        const state = deps.session.getState();
        const result = dispatchPlayerRushBuyCommand(
          { session: deps.session, bus: deps.bus },
          { cityId, expectedOccurrence },
        );
        if (!result.ok) {
          deps.showNotification(result.message, 'warning');
          return state;
        }
        const cityName = requireIndex(result.state.cities, cityId).name;
        deps.showNotification(`${cityName}: rush bought ${result.label} for ${result.cost} gold.`, 'success');
        return deps.session.getState();
      },
      onAppeaseFaction: (cityId) => {
        if (!guardCitySession()) return deps.session.getState();
        return deps.diplomacyActions.handleAppeaseFaction(cityId);
      },
      onConcedeToMovement: (cityId) => {
        if (!guardCitySession()) return deps.session.getState();
        return deps.diplomacyActions.handleConcedeToMovement(cityId);
      },
      onSetCityLevy: (cityId, enabled) => {
        if (!guardCitySession()) return deps.session.getState();
        const targetCity = deps.session.getState().cities[cityId];
        if (!targetCity) return deps.session.getState();
        const result = setCityLevy(deps.session.getState(), {
          cityId,
          actorId: deps.session.getState().currentPlayer,
          enabled,
        });
        if (!result.ok) {
          deps.showNotification(`${targetCity.name}: cannot change the levy (${result.reason}).`, 'warning');
          return deps.session.getState();
        }
        deps.session.commit(result.state);
        deps.showNotification(
          enabled ? `${targetCity.name}: Imperial Levy placed.` : `${targetCity.name}: Imperial Levy ended.`,
          'info',
        );
        return deps.session.getState();
      },
      onQuarantineCrisis: (crisisId, cityId) => {
        if (!guardCitySession()) return deps.session.getState();
        const result = dispatchPlayerCrisisChoiceCommand(deps, {
          choice: { kind: 'quarantine-city', crisisId, cityId },
        });
        if (!result.ok) {
          deps.showNotification(result.message, 'warning');
          return deps.session.getState();
        }
        deps.showNotification(result.message, 'success');
        return deps.session.getState();
      },
      onRemedyCrisis: (crisisId, cityId) => {
        if (!guardCitySession()) return deps.session.getState();
        const result = dispatchPlayerCrisisChoiceCommand(deps, {
          choice: { kind: 'fund-remedy', crisisId, cityId },
        });
        if (!result.ok) {
          deps.showNotification(result.message, 'warning');
          return deps.session.getState();
        }
        deps.showNotification(result.message, 'success');
        return deps.session.getState();
      },
      onEmpireContainment: (crisisId) => {
        if (!guardCitySession()) return deps.session.getState();
        const result = dispatchPlayerCrisisChoiceCommand(deps, {
          choice: { kind: 'empire-contain', crisisId },
        });
        if (!result.ok) {
          deps.showNotification(result.message, 'warning');
          return deps.session.getState();
        }
        // Success feedback comes from the crisis:contained event via routeCrisisContained
        // (delivered immediately to the acting player, queued for a non-active hot-seat
        // player) — a showNotification here would double it.
        return deps.session.getState();
      },
      onFindResources: (highlights, toasts) => {
        if (!guardCitySession()) return;
        deps.renderLoop.setHighlights(highlights.map(coord => ({ coord, type: 'worker-buildable' as const })));
        for (const t of toasts) deps.showNotification(t.message, t.type);
      },
      onChooseCircularManufacturingMaterial: (material) => {
        if (!guardCitySession()) return;
        try {
          deps.session.commit(chooseCircularManufacturingMaterial(deps.session.getState(), deps.session.getState().currentPlayer, material));
        } catch (error) {
          deps.showNotification(error instanceof Error ? error.message : 'That material choice is unavailable.', 'warning');
          return;
        }
        deps.showNotification(`Circular Manufacturing Network will substitute ${material.replaceAll('-', ' ')} when it helps.`, 'success');
        const refreshedCity = deps.session.getState().cities[city.id];
        if (refreshedCity) openCityPanelForCity(refreshedCity);
      },
    }) as CityPanelView | undefined;
    if (cityPanelSession !== activeSession) {
      view?.close();
      return;
    }
    activeSession.view = view;
    activeSession.isMounted = createPanelMountProbe(deps.uiLayer, () => view?.element);
    activeSession.unsubscribe = deps.session.subscribe(next => {
      if (cityPanelSession !== activeSession) return;
      const current = next.cities[city.id];
      if (
        !activeSession.isMounted()
        || next.currentPlayer !== viewerId
        || next.playthroughId !== openingPlaythroughId
        || !current
        || current.owner !== viewerId
      ) {
        closeCityPanel();
        return;
      }
      activeSession.view?.update(next);
    });
  }

  // `cross` is part of the shared handle's contract; the city group currently
  // needs none of its peer openers (it is the destination of several), but the
  // parameter keeps every group factory symmetrical for the composite.
  void cross;

  return {
    openCityPanelForCity,
    openWonderPanelForCityId,
    openCityOverviewPanel,
    openStrategicArsenalPanel,
    openGovernancePanel,
    openVictoryProgressPanel,
    closeVictoryProgressPanel,
    refreshVictoryProgressPanel,
    openUnitStackPicker,
  };
}
