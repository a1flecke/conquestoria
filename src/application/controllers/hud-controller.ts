/**
 * Owns the HUD readout, the treasury drawer, the anti-aircraft-overlay
 * toggle button, and the map viewport bottom inset the primary action bar's
 * height drives (#787 phase 10).
 *
 * The treasury drawer is constructed lazily via `ensureDrawerMounted()`,
 * matching the original module-scope `let drawer: TreasuryDrawer` -- it stays
 * `undefined` until the first real game start, exactly as `startGame()`'s
 * `if (!drawer) { drawer = createTreasuryDrawer(); ... }` guard did.
 *
 * `placeAirDefenseButton()` is exposed separately from construction because
 * the button must be created before `GameSessionController.createUI()` calls
 * it (the button click handler needs to exist before the Map controls do)
 * but can only be placed into the DOM after `createGameShell()` has built
 * that toolbar.
 */
import { getTechById, resolveCivilizationEra } from '@/domain/research';
import type { CurtainView } from '@/engine/views';
import type { GameSession, MapRenderer } from '@/application/ports';
import type { PanelRouter } from '@/application/panel-router';
import type { TreasuryDrawer } from '@/application/hud-panel-views';
import type { PanelViews } from '@/application/panel-views-port';
import { civHasAirDefenseCoverage } from '@/systems/air-defense-system';
import { calculateProjectedCityYields } from '@/domain/cities';
import { calculateCivResearchOutput } from '@/systems/research-output-system';
import { calculateCivEconomy, formatGoldHudText } from '@/systems/economy-system';
import { isGovernanceUnlocked } from '@/systems/governance-opportunity-presentation';
import { getCivHappinessFromResources } from '@/domain/resources';
import { isAutonomyActivated } from '@/domain/networks';
import { getStrategicArsenal, getStrategicArsenalCapacity, isSuperweaponsEnabled } from '@/domain/superweapons';
import { getNetworkPanelModel } from '@/application/view-models/network-panel-model';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import { getUnmovedUnitsForEndTurn } from '@/systems/unit-lifecycle-system';
import { EventBus } from '@/kernel/event-bus';
import {
  FEDERALISM_TECH_ID,
  canToggleFederalism,
  getFederalismLockedUntilTurn,
} from '@/systems/faction-federalism';
import { dispatchPlayerEmpireActionCommand } from './command-empire-action-dispatch';
import { getCivilizationStatusForViewer, requireMajorCiv } from '@/domain/civs';
import { hasRequiredTurnChoices } from './turn-required-choices';
import { buildGrandContestMedalCase, getGrandContestBadge } from '@/systems/grand-contest-presentation';

/** The narrow slice of `MapRenderer` this controller needs. */
export type HudRenderer = Pick<MapRenderer, 'isAirDefenseOverlayEnabled' | 'toggleAirDefenseOverlay' | 'resizeCanvas'>;

export interface HudController {
  update(): void;
  /** Clears outgoing seat HUD text, drawers, tooltips, badges, and live regions while a handoff curtain is up (#2471). */
  clearForHandoff(curtain?: CurtainView): void;
  setMapViewportInsets(bottom: number, right: number): void;
  /** Idempotent -- safe to call every `createUI()` even though it only runs once in practice. */
  placeAirDefenseButton(): void;
  /** Idempotent -- constructs the drawer on first call only, matching the original `if (!drawer)` guard. */
  ensureDrawerMounted(): void;
  closeDrawer(): void;
  isDrawerOpen(): boolean;
}

export interface HudControllerDeps {
  readonly session: GameSession;
  readonly bus?: EventBus;
  readonly renderLoop: HudRenderer;
  readonly canvas: HTMLCanvasElement;
  readonly router: Pick<PanelRouter, 'open'>;
  readonly getElementById: (id: string) => HTMLElement | null;
  /** Where the treasury drawer mounts -- `#game-shell`, falling back to `document.body`. */
  readonly getDrawerMountRoot: () => HTMLElement;
  readonly panelViews: Pick<PanelViews, 'hud'>;
}

interface ActiveResearchBreakdown {
  readonly element: HTMLElement;
  readonly civId: string;
  readonly playthroughId: string | undefined;
  readonly signature: string;
}

export function createHudController(deps: HudControllerDeps): HudController {
  const views = deps.panelViews.hud;
  let drawer: TreasuryDrawer | undefined;
  let researchBreakdown: ActiveResearchBreakdown | null = null;
  let lastScope: { readonly civId: string; readonly playthroughId: string | undefined } | null = null;
  let hudRenderGeneration = 0;

  const dismissResearchBreakdown = (): void => {
    researchBreakdown?.element.remove();
    researchBreakdown = null;
  };

  const getResearchBreakdownSignature = (
    civId: string,
    researchId: string | null,
    output: ReturnType<typeof calculateCivResearchOutput>,
  ): string =>
    JSON.stringify([civId, researchId, output.rows, output.penaltyMultiplier]);

  const getResearchName = (researchId: string | null): string =>
    researchId ? getTechById(researchId)?.name ?? researchId : 'None';

  const airDefense = views.airDefenseControl(() => deps.renderLoop.toggleAirDefenseOverlay());

  return {
    update(): void {
      const state = deps.session.getState();
      const civ = requireMajorCiv(state.civilizations, state.currentPlayer, 'HUD update');
      if (lastScope !== null && (lastScope.civId !== civ.id || lastScope.playthroughId !== state.playthroughId)) {
        drawer?.close();
      }
      lastScope = { civId: civ.id, playthroughId: state.playthroughId };
      const airDefenseAvailable = civHasAirDefenseCoverage(state, civ.id);
      const airDefenseEnabled = deps.renderLoop.isAirDefenseOverlayEnabled(state.currentPlayer);
      airDefense.update(airDefenseEnabled, airDefenseAvailable);
      const hud = deps.getElementById('hud');
      if (!hud) return;
      delete hud.dataset.viewKind;
      const renderGen = ++hudRenderGeneration;
      const renderedCivId = civ.id;
      const renderedPlaythroughId = state.playthroughId;
      const isControlActive = (control: HTMLElement): boolean =>
        renderGen === hudRenderGeneration && hud.contains(control);

      // Sum yields across all cities
      let totalFood = 0, totalProd = 0;
      for (const cityId of civ.cities) {
        const city = state.cities[cityId];
        if (!city) continue;
        const y = calculateProjectedCityYields(state, cityId);
        totalFood += y.food;
        totalProd += y.production;
      }
      const researchOutput = calculateCivResearchOutput(state, civ.id);
      const totalScience = researchOutput.finalScience;
      const researchId = civ.techState.currentResearch;
      const researchSignature = getResearchBreakdownSignature(civ.id, researchId, researchOutput);
      // Refreshes occur during normal rendering as well as after turn changes.
      // Keep an open dialog visible while its owner and canonical output stay
      // unchanged; otherwise remove it before the HUD can show stale or
      // hot-seat-private research details.
      if (researchBreakdown && (
        researchBreakdown.civId !== civ.id
        || researchBreakdown.playthroughId !== state.playthroughId
        || researchBreakdown.signature !== researchSignature
      )) {
        dismissResearchBreakdown();
      }
      const economyStatus = calculateCivEconomy(state, civ.id);

      // The technology's display name, never its raw id (#1692 C3).
      const techName = getResearchName(researchId);
      hud.textContent = '';
      const status = getCivilizationStatusForViewer(state, civ.id);
      if (status) {
        const statusRow = document.createElement('div');
        statusRow.dataset.role = 'civilization-status';
        statusRow.style.cssText = 'width:100%;white-space:normal;line-height:1.35;margin-bottom:4px;';
        statusRow.textContent = status.message;
        hud.appendChild(statusRow);
      }

      const yieldsRow = document.createElement('div');
      yieldsRow.dataset.role = 'hud-yields';
      yieldsRow.style.cssText =
        // One baseline at every width (#437): the row never wraps. The HUD around it does (#1692), so on a
        // phone this row gets a line to itself, and scrolls sideways if late-game chips outgrow the screen.
        'display:flex;align-items:center;gap:10px;flex-wrap:nowrap;min-width:0;max-width:100%;overflow-x:auto;flex:0 1 auto;';

      const yieldSpan = document.createElement('span');
      yieldSpan.textContent = `🌾 ${totalFood}`;
      yieldsRow.appendChild(yieldSpan);

      const prodSpan = document.createElement('span');
      prodSpan.textContent = `⚒️ ${totalProd}`;
      yieldsRow.appendChild(prodSpan);

      const goldBtn = document.createElement('button');
      goldBtn.style.cssText =
        'background:transparent;color:inherit;border:none;font-family:inherit;font-size:inherit;padding:0;cursor:pointer;min-height:44px;display:inline-flex;align-items:center;white-space:nowrap;flex-shrink:0;';
      goldBtn.textContent = `💰 ${formatGoldHudText(economyStatus, civ.gold)}`;
      goldBtn.addEventListener('click', () => {
        if (!isControlActive(goldBtn)) return;
        drawer?.toggle();
      });
      yieldsRow.appendChild(goldBtn);
      drawer?.update(economyStatus, civ.gold);

      const scienceButton = views.researchButton(techName, totalScience, button => {
        if (!isControlActive(button)) return;
        const latestState = deps.session.getStateIfPresent();
        if (!latestState || latestState.currentPlayer !== renderedCivId || latestState.playthroughId !== renderedPlaythroughId) return;
        const latestCiv = latestState.civilizations[latestState.currentPlayer];
        if (!latestCiv) return;
        dismissResearchBreakdown();
        const latestResearchId = latestCiv.techState.currentResearch;
        const latestOutput = calculateCivResearchOutput(latestState, latestCiv.id);
        const element = views.researchBreakdown(latestOutput, {
          researchName: getResearchName(latestResearchId),
          returnFocusTo: button,
          onClose: () => {
            if (researchBreakdown?.element === element) {
              researchBreakdown = null;
            }
          },
        });
        researchBreakdown = {
          element,
          civId: latestCiv.id,
          playthroughId: latestState.playthroughId,
          signature: getResearchBreakdownSignature(latestCiv.id, latestResearchId, latestOutput),
        };
        deps.getDrawerMountRoot().appendChild(element);
        element.querySelector<HTMLButtonElement>('[data-action="close-research-breakdown"]')?.focus();
      });
      yieldsRow.appendChild(scienceButton);

      // #927 Rung 6: Federal Autonomy toggle. Only shown once Decolonization is
      // researched. Disabled (with a title naming the unlock turn) while the
      // post-toggle lock is active. No new panel — this is the "smallest
      // coherent control" for a persistent civ-wide stance, per the rung's own
      // design brief; see docs/superpowers/specs/2026-09-05-issue-927-federalism-design.md.
      if (civ.techState.completed.includes(FEDERALISM_TECH_ID)) {
        const federalismEnabled = civ.federalismEnabled === true;
        const federalismUnlocked = canToggleFederalism(state, civ.id);
        const federalismButton = document.createElement('button');
        federalismButton.type = 'button';
        federalismButton.dataset.action = 'toggle-federalism';
        federalismButton.style.cssText = `background:transparent;color:inherit;border:1px solid rgba(232,193,112,${federalismUnlocked ? '0.45' : '0.2'});border-radius:6px;font:inherit;padding:4px 8px;min-height:44px;${federalismUnlocked ? 'cursor:pointer;' : 'cursor:not-allowed;opacity:0.6;'}`;
        federalismButton.textContent = `🏛 Federal Autonomy: ${federalismEnabled ? 'On' : 'Off'}`;
        federalismButton.setAttribute('aria-pressed', String(federalismEnabled));
        federalismButton.disabled = !federalismUnlocked;
        federalismButton.title = federalismUnlocked
          ? 'Toggle Federal Autonomy — administrative relief for reduced central gold income.'
          : `Locked until turn ${getFederalismLockedUntilTurn(civ)}.`;
        federalismButton.addEventListener('click', () => {
          if (!isControlActive(federalismButton)) return;
          const current = deps.session.getState();
          if (current.currentPlayer !== renderedCivId || current.playthroughId !== renderedPlaythroughId) return;
          const currentCiv = current.civilizations[renderedCivId];
          if (!currentCiv || !canToggleFederalism(current, renderedCivId)) return;
          dispatchPlayerEmpireActionCommand(
            { session: deps.session, bus: deps.bus ?? new EventBus() },
            { action: { kind: 'set-federalism', enabled: !(currentCiv.federalismEnabled === true) } },
          );
        });
        yieldsRow.appendChild(federalismButton);
      }

      // #987: governance panel entry point. Shown once unrest itself starts
      // mattering (era >= 2, matching processFactionTurn's own era<=1 skip) —
      // no point sending a brand-new empire to a panel with nothing to report.
      if (isGovernanceUnlocked(state, civ.id)) {
        const governanceButton = document.createElement('button');
        governanceButton.type = 'button';
        governanceButton.style.cssText = 'background:transparent;color:inherit;border:1px solid rgba(232,193,112,0.45);border-radius:6px;font:inherit;padding:4px 8px;min-height:44px;';
        governanceButton.textContent = '📜 Governance';
        governanceButton.addEventListener('click', () => {
          if (!isControlActive(governanceButton)) return;
          deps.router.open('governance');
        });
        yieldsRow.appendChild(governanceButton);
      }

      if (isAutonomyActivated(state, civ.id)) {
        const networkButton = document.createElement('button');
        networkButton.type = 'button';
        networkButton.style.cssText = 'background:transparent;color:inherit;border:1px solid rgba(232,193,112,0.45);border-radius:6px;font:inherit;padding:4px 8px;min-height:44px;';
        networkButton.textContent = getNetworkPanelModel(state, civ.id).statusText;
        networkButton.addEventListener('click', () => {
          if (!isControlActive(networkButton)) return;
          deps.router.open('network');
        });
        yieldsRow.appendChild(networkButton);
      }

      // #545 MR4: only shown once Manhattan Project gives the civ a real
      // (non-zero) arsenal capacity -- never a dead button on a civ with no
      // strategic-weapons content built yet.
      if (isSuperweaponsEnabled(state) && getStrategicArsenalCapacity(state, civ.id) > 0) {
        const arsenalButton = document.createElement('button');
        arsenalButton.type = 'button';
        arsenalButton.style.cssText = 'background:transparent;color:inherit;border:1px solid rgba(200,60,40,0.45);border-radius:6px;font:inherit;padding:4px 8px;min-height:44px;';
        arsenalButton.textContent = `☢ ${getStrategicArsenal(civ)}/${getStrategicArsenalCapacity(state, civ.id)}`;
        arsenalButton.addEventListener('click', () => {
          if (!isControlActive(arsenalButton)) return;
          deps.router.open('strategic-arsenal');
        });
        yieldsRow.appendChild(arsenalButton);
      }

      // #1693: the open Grand Contest, shown only while contests are on and one is open. Opens the panel through the
      // registry, so a hot-seat handoff closes it like every other main panel.
      const contestBadge = getGrandContestBadge(state);
      if (contestBadge) {
        const contestButton = document.createElement('button');
        contestButton.type = 'button';
        contestButton.dataset.action = 'open-grand-contest';
        contestButton.style.cssText = 'background:transparent;color:inherit;border:1px solid rgba(232,193,112,0.45);border-radius:6px;font:inherit;padding:4px 8px;min-height:44px;';
        const turnsText = `${contestBadge.turnsLeft} ${contestBadge.turnsLeft === 1 ? 'turn' : 'turns'} left`;
        contestButton.textContent = `${contestBadge.icon} ${turnsText}`;
        contestButton.title = `${contestBadge.contestName}: ${turnsText}. Open the contest.`;
        contestButton.setAttribute('aria-label', `${contestBadge.contestName}, ${turnsText}`);
        contestButton.addEventListener('click', () => {
          if (!isControlActive(contestButton)) return;
          deps.router.open('grand-contest');
        });
        yieldsRow.appendChild(contestButton);
      }

      const happiness = getCivHappinessFromResources(state, civ.id);
      if (happiness > 0) {
        const happySpan = document.createElement('span');
        happySpan.title = 'Happiness from luxury resources — each point reduces city unrest pressure by 2';
        happySpan.textContent = `☺ ${happiness} (stability)`;
        yieldsRow.appendChild(happySpan);
      }

      const infoRow = document.createElement('div');
      infoRow.dataset.role = 'hud-turn-info';
      infoRow.style.cssText = 'margin-left:auto;white-space:nowrap;text-align:right;';
      if (state.hotSeat && civ.name) {
        const nameSpan = document.createElement('span');
        nameSpan.textContent = `${civ.name} · `;
        infoRow.appendChild(nameSpan);
      }
      const turnSpan = document.createElement('span');
      turnSpan.textContent = `Turn ${state.turn} · Your Era ${resolveCivilizationEra(civ.techState.completed)} · World Age ${state.era}`;
      infoRow.appendChild(turnSpan);

      hud.appendChild(yieldsRow);
      hud.appendChild(infoRow);

      const pirateWatersButton = deps.getElementById('btn-pirate-waters');
      if (pirateWatersButton) {
        pirateWatersButton.hidden = !getPirateWatersPresentation(state, state.currentPlayer).available;
      }

      // #887 Phase B: the Hall of Fame button appears once the current player
      // has ever earned a General and stays thereafter (history never shrinks).
      // currentPlayer-scoped, so a hot-seat handoff re-evaluates it.
      const hallOfFameButton = deps.getElementById('btn-hall-of-fame');
      if (hallOfFameButton) {
        // #1693: a Grand Contest medal also earns the Hall (its medal case), with or without a General.
        hallOfFameButton.hidden = (state.civilizations[state.currentPlayer]?.generalHistory?.length ?? 0) === 0
          && buildGrandContestMedalCase(state, state.currentPlayer).length === 0;
      }

      const nextUnitBtn = deps.getElementById('btn-next-unit');
      const endTurnStatus = deps.getElementById('end-turn-status');
      const unmovedCount = nextUnitBtn || endTurnStatus ? getUnmovedUnitsForEndTurn(state, civ.id).length : 0;
      if (nextUnitBtn) {
        nextUnitBtn.hidden = unmovedCount === 0;
        if (unmovedCount > 0) {
          nextUnitBtn.textContent = `Next Unit (${unmovedCount})`;
        }
      }
      if (endTurnStatus) {
        let text = '';
        if (!state.gameOver) {
          if (hasRequiredTurnChoices(state)) text = 'Choice due';
          else if (unmovedCount > 0) text = `${unmovedCount} ${unmovedCount === 1 ? 'unit' : 'units'} idle`;
        }
        if (endTurnStatus.textContent !== text) endTurnStatus.textContent = text;
        endTurnStatus.hidden = text === '';
      }
    },

    clearForHandoff(curtain?: CurtainView): void {
      hudRenderGeneration++;
      drawer?.close();
      dismissResearchBreakdown();
      const hud = deps.getElementById('hud');
      if (hud) {
        hud.textContent = '';
        if (curtain) hud.dataset.viewKind = curtain.kind;
        else delete hud.dataset.viewKind;
      }
      const nextUnitBtn = deps.getElementById('btn-next-unit');
      if (nextUnitBtn) {
        nextUnitBtn.hidden = true;
        nextUnitBtn.textContent = 'Next Unit';
      }
      const endTurnStatus = deps.getElementById('end-turn-status');
      if (endTurnStatus) {
        endTurnStatus.textContent = '';
        endTurnStatus.hidden = true;
      }
      const pirateWatersButton = deps.getElementById('btn-pirate-waters');
      if (pirateWatersButton) pirateWatersButton.hidden = true;
      const hallOfFameButton = deps.getElementById('btn-hall-of-fame');
      if (hallOfFameButton) hallOfFameButton.hidden = true;
      deps.getElementById('icon-legend')?.remove();
      deps.getElementById('btn-icon-legend')?.setAttribute('aria-expanded', 'false');
      const cursorStatus = deps.getElementById('keyboard-cursor-status');
      if (cursorStatus) {
        cursorStatus.hidden = true;
        const firstLine = cursorStatus.firstElementChild;
        if (firstLine) firstLine.textContent = '';
      }
      const infoPanel = deps.getElementById('info-panel');
      if (infoPanel) {
        infoPanel.textContent = '';
        infoPanel.hidden = true;
      }
    },

    setMapViewportInsets(bottom: number, right: number): void {
      deps.canvas.style.height = `calc(100% - ${bottom}px)`;
      deps.canvas.style.width = `calc(100% - ${right}px)`;
      deps.renderLoop.resizeCanvas();
    },

    placeAirDefenseButton(): void {
      deps.getElementById('game-nav-map')?.appendChild(airDefense.button);
      const mountRoot = deps.getDrawerMountRoot();
      if (!mountRoot.contains(airDefense.legend)) mountRoot.appendChild(airDefense.legend);
    },

    ensureDrawerMounted(): void {
      if (drawer) return;
      drawer = views.treasuryDrawer();
      deps.getDrawerMountRoot().appendChild(drawer.element);
    },

    closeDrawer(): void {
      drawer?.close();
    },

    isDrawerOpen(): boolean {
      return drawer?.isOpen() ?? false;
    },
  };
}
