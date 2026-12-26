import { requireIndex } from '@/systems/record-entry';
import './freight-replay-panel.css';
import type { DevPanelKit } from '@/app/dev-panel-kit';
import type { VictoryProgressSection } from '@/app/panel-views-port';
import type { GameSession, SaveRepository } from '@/app/ports';
import type { EventBus } from '@/kernel/event-bus';
import type { HexCoord } from '@/kernel/hex';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { BUILDINGS } from '@/systems/city-building-catalog';
import { getProductionDisplayName } from '@/systems/city-production-presentation';
import { hasDiscoveredCity } from '@/systems/discovery-system';
import { applyCapitalOffer, getCapitalComparison, type CapitalOffer } from './freight-replay-capital';
import type { FreightStudySite } from '../engine/setup/scenario-steps/freight-study-sites';
import { FREIGHT_REPLAY } from '../engine/setup/scenario-steps/freight-replay';
import type { ScenarioState } from '../engine/setup/scenario-types';

export { getCoastStudySite } from '../engine/setup/scenario-steps/freight-study-sites';

function matchesLegacyFreightReplay(candidate: ScenarioState, baseline: ScenarioState): boolean {
  return candidate.gameId === baseline.gameId
    && candidate.cities[FREIGHT_REPLAY.west]?.id === FREIGHT_REPLAY.west
    && candidate.map.tiles['3,6']?.terrain === baseline.map.tiles['3,6']?.terrain;
}

function restoreFreightReplay(saved: ScenarioState, baseline: ScenarioState, playthroughId: string): ScenarioState {
  const replay = { ...saved, playthroughId, freightProject: saved.freightProject ?? baseline.freightProject };
  // Early fixtures kept generated city-state cities after removing their owners.
  const entries = Object.entries(replay.cities);
  const cities = entries.filter(([, city]) => !city.owner.startsWith('mc-') || replay.minorCivs[city.owner]);
  if (cities.length === entries.length) return replay;
  return normalizeLoadedState({ ...replay, cities: Object.fromEntries(cities) });
}

/** What the replay needs from the adapters: saved campaigns and the buttons its panel draws. */
export interface FreightReplayTools {
  readonly saves: Pick<SaveRepository, 'autoSave' | 'listSaves' | 'loadSaveEntry'>;
  readonly kit: DevPanelKit;
}

export async function resumeFreightReplay(
  saves: FreightReplayTools['saves'], scenarioName: string, baseline: ScenarioState,
): Promise<ScenarioState> {
  const loadAutosave = async (id: string) => (await saves.loadSaveEntry({ id, kind: 'autosave' }))?.state;
  // Both maps share a seed. Give each map a stable autosave group so the latest
  // save for a different map or campaign cannot hide its progress.
  const prefix = 'dev-freight-replay-';
  const playthroughId = `${prefix}${scenarioName}`;
  const autosaves = (await saves.listSaves({ includeAutoSave: true })).filter(save => save.kind === 'autosave');
  const ownSave = autosaves.find(save => save.gameId === playthroughId);
  const resumed = ownSave && await loadAutosave(ownSave.id);
  if (resumed) return restoreFreightReplay(resumed, baseline, playthroughId);

  // Preserve progress from before these replays had dedicated autosave groups.
  for (const save of autosaves) {
    if (save.gameTitle !== baseline.gameTitle || save.gameId?.startsWith(prefix)) continue;
    const candidate = await loadAutosave(save.id);
    if (candidate && matchesLegacyFreightReplay(candidate, baseline)) return restoreFreightReplay(candidate, baseline, playthroughId);
  }
  return { ...baseline, playthroughId };
}

type CapitalComparison = NonNullable<ReturnType<typeof getCapitalComparison>>;

function getPassageHelp(model: CapitalComparison): string {
  if (model.passageGoldShortfall > 0) return `Need ${model.passageGoldShortfall} more spendable gold.`;
  switch (model.passageBlocker) {
    case 'unit-unavailable':
      return 'The Naval Trader has already acted. End the turn to review the passage again.';
    case 'unit-missing':
      return 'The study’s Naval Trader is unavailable to assess the passage.';
    case 'already-committed':
      return model.traderReturning
        ? 'Wait for the Naval Trader to return to port.'
        : 'The Naval Trader is on another route. Open Trade & Supply and choose Cancel and return.';
    case 'origin-unusable':
      return `Check for a free route slot in ${model.westName} and bring the Naval Trader back to port.`;
    case 'destination-unknown':
      return 'Explore the coast to find a trading partner.';
    case 'no-commercial-agreement':
      return `Arrange a trade agreement with ${model.coalSupplierName ?? 'the supplier'}’s empire in Diplomacy.`;
    case 'at-war':
    case 'relations-too-hostile':
      return 'Restore trading relations with the supplier in Diplomacy.';
    case 'embargoed':
      return 'A trade embargo blocks the coal route.';
    case 'corridor-not-explored':
    case 'unsupported-domain':
      return 'Survey more of the coast to find a navigable route between the ports.';
    case 'domestic-destination-required':
    case 'foreign-destination-required':
    case 'minor-civ-unavailable':
    case 'naval-trader-required':
    case 'no-origin':
    case 'not-a-trader':
    case 'not-your-turn':
    case 'not-your-unit':
    case 'origin-is-destination':
    case 'partner-eliminated':
    case 'requires-technology':
    case undefined:
    default:
      return model.openRounds !== undefined ? 'Opening this passage would leave the trip just as long.' : 'A coal route through this passage is unavailable.';
  }
}

function getCoalStatus(model: CapitalComparison): string {
  if (model.coalDeliveryPending) return model.coalRoutePaused
    ? 'The coal route is paused. Open Trade & Supply to resume it.'
    : `Awaiting the next coal delivery to ${model.westName}.`;
  if (model.traderReturning) return 'Wait for the Naval Trader to return before setting a coal order.';
  if (model.traderCommitted) return 'The Naval Trader has no coal order for this Factory. Use Trade & Supply → Cancel and return, then establish a route with a Coal import order.';
  return model.traderPosition && model.currentRounds !== undefined && model.coalSupplierName
    ? `Choose Find Naval Trader, then Establish Route → ${model.coalSupplierName} → Coal under Bring home.`
    : `Imported coal powers ${model.westName}’s Factory.`;
}

function getFreightResult(state: ScenarioState, viewer: string, model: CapitalComparison, showBuild: boolean): string {
  const homeName = model.westName;
  const project = state.freightProject;
  if (project?.ownerId !== viewer || !project.firstDelivery) return showBuild
    ? getCoalStatus(model) : `Awaiting the next coal delivery to ${homeName}.`;
  const delivery = project.firstDelivery;
  const supplier = hasDiscoveredCity(state, viewer, delivery.supplierCityId) ? state.cities[delivery.supplierCityId] : undefined;
  const from = supplier ? ` from ${supplier.name}` : '';
  const arrival = `A freighter brought ${delivery.quantity} coal${from} to ${homeName} in round ${delivery.round}.`;
  if (project.firstFueledRound === undefined) {
    return showBuild && model.factoryCoalReady && model.factoryFueled !== undefined
      ? `${arrival} The Factory can use it next round.` : arrival;
  }

  const demand = requireIndex(BUILDINGS, 'factory').fuelDemand!;
  const production = (demand.poweredYields?.production ?? requireIndex(BUILDINGS, 'factory').yields.production) - (demand.fallbackYields.production ?? 0);
  const science = (demand.poweredYields?.science ?? requireIndex(BUILDINGS, 'factory').yields.science) - (demand.fallbackYields.science ?? 0);
  const powered = `Round ${project.firstFueledRound}: ${homeName}’s Factory gained +${production} production and +${science} science from imported coal.`;
  const build = showBuild ? project.firstFueledBuild : undefined;
  const work = build ? ` The city put ${build.applied} production into ${getProductionDisplayName(build.itemId)} that round.` : '';
  return `${arrival} ${powered}${work}`;
}

export function getFreightVictoryProgress(
  state: ScenarioState, viewer: string, site: FreightStudySite = FREIGHT_REPLAY,
): VictoryProgressSection | undefined {
  const model = getCapitalComparison(state, viewer, site);
  if (!model) return undefined;

  const rows = [
    { label: site.north ? 'Strait passage' : site.passageName, status: !model.passageKnown ? 'Unsurveyed' : model.passageOpened ? 'Passage open' : 'Passage closed' },
    { label: 'Empire coal reserves', status: `${model.coal} imported coal in reserve` },
  ];
  if (model.northName) rows.splice(1, 0, { label: model.northName, status: model.harborBuilt ? 'Harbor completed' : 'Harbor incomplete' });
  if (model.factoryFueled !== undefined) {
    const lastRound = model.factoryFueled ? 'Fuel used last round' : 'No coal last round';
    const status = model.factoryCoalReady ? `${lastRound}. Coal ready for next round` : lastRound;
    rows.push({ label: `${model.westName} Factory`, status });
  }
  return { title: 'Regional freight project', subtitle: getFreightResult(state, viewer, model, !site.north), rows };
}

function textElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function decorativeIcon(symbol: string, className: string): HTMLElement {
  const icon = textElement('span', className, symbol);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function createInvestmentCard(name: string, icon: string, action: HTMLButtonElement) {
  const kind = name.toLowerCase();
  const card = textElement('section', `freight-choice freight-choice--${kind}`);
  const header = textElement('header', 'freight-choice-heading');
  const title = textElement('h3', 'freight-choice-title', name);
  title.id = `freight-choice-${kind}`;
  title.tabIndex = -1;
  card.setAttribute('aria-labelledby', title.id);
  const place = textElement('p', 'freight-muted');
  const heading = document.createElement('div');
  heading.append(title, place);
  const cost = textElement('p', 'freight-choice-cost');
  header.append(decorativeIcon(icon, 'freight-choice-icon'), heading, cost);
  const details = textElement('div', 'freight-choice-details');
  card.append(header, details, action);
  return { card, title, place, cost, details };
}

function createTripRow(label: string, style: 'current' | 'forecast') {
  const row = textElement('div', `freight-trip-row freight-trip-row--${style}`);
  const value = textElement('strong', 'freight-trip-value');
  const bar = textElement('span', 'freight-trip-fill');
  const track = textElement('div', 'freight-trip-track');
  track.setAttribute('aria-hidden', 'true');
  track.append(bar);
  row.append(textElement('span', 'freight-muted', label), value, track);
  return {
    row,
    update(rounds: number | undefined, longest: number): void {
      row.hidden = rounds === undefined;
      if (rounds === undefined) {
        value.textContent = '';
        bar.style.width = '0';
        return;
      }
      value.textContent = `${rounds} ${rounds === 1 ? 'round' : 'rounds'}`;
      bar.style.width = `${rounds / longest * 100}%`;
    },
  };
}

function createHarborYield(icon: string, unit: string) {
  const tile = textElement('div', 'freight-yield');
  const value = textElement('strong', 'freight-yield-value');
  const description = document.createElement('span');
  description.append(value, ` ${unit}`);
  tile.append(decorativeIcon(icon, 'freight-yield-icon'), description);
  return { tile, value };
}

export function mountFreightReplayPanel(
  { saves, kit }: FreightReplayTools,
  layer: HTMLElement,
  toolbar: HTMLElement,
  session: GameSession,
  bus: EventBus,
  mapActions: { center: (coord: HexCoord) => void; selectTrader: (id: string) => void },
  site: FreightStudySite = FREIGHT_REPLAY,
): void {
  const initial = session.getState();
  const viewer = initial.currentPlayer;
  const open = kit.toolbarButton('btn-freight-investment', '⛵', 'Freight investment', showComparison);
  open.style.touchAction = 'manipulation';
  open.setAttribute('aria-haspopup', 'dialog');
  toolbar.prepend(open);

  let panel: HTMLElement | undefined;
  const comparison = () => getCapitalComparison(session.getState(), viewer, site);
  const unsubscribe = session.subscribe(state => {
    if (state.playthroughId !== initial.playthroughId) {
      panel?.remove();
      open.remove();
      unsubscribe();
    } else if (!comparison()) {
      panel?.remove();
      open.hidden = true;
    } else {
      open.hidden = false;
    }
  });

  function showComparison(): void {
    if (panel?.isConnected || !comparison()) return;
    const modal = textElement('div', 'freight-investment-overlay');
    panel = modal;
    modal.id = 'freight-investment-dialog';
    const card = textElement('section', 'freight-investment-card');
    const header = textElement('header', 'freight-investment-heading');
    const title = textElement('h2', 'freight-investment-title', 'Freight investment');
    const budget = textElement('strong', 'freight-budget');
    const reserves = textElement('p', 'freight-muted freight-budget-detail');
    header.append(title, budget, reserves);
    const homeWork = textElement('p', 'freight-project-status');
    homeWork.hidden = Boolean(site.north);

    const reviewPassage = kit.button('Review passage', 'secondary');
    const viewPassage = kit.button('View passage on map', 'ghost');
    const findTrader = kit.button('Find Naval Trader', 'secondary');
    const reviewHarbor = kit.button('Review Harbor', 'secondary');
    const passage = createInvestmentCard('Passage', '⛵', reviewPassage);
    const harbor = createInvestmentCard('Harbor', '⚓', reviewHarbor);
    const options = textElement('div', 'freight-investment-options');
    options.append(passage.card, harbor.card);

    const tripTitle = textElement('p', 'freight-muted', 'Estimated coal round trip');
    const trip = textElement('div', 'freight-trip');
    const currentTrip = createTripRow('Current', 'current');
    const forecastTrip = createTripRow('With passage', 'forecast');
    trip.append(tripTitle, currentTrip.row, forecastTrip.row);
    const passageStatus = textElement('p', 'freight-project-status');
    const passageHelp = textElement('p', 'freight-muted');
    const coastDecision = textElement('dl', 'freight-decision');
    const coastCost = document.createElement('dd');
    const coastReturn = document.createElement('dd');
    const coastTime = document.createElement('dd');
    coastDecision.append(
      textElement('dt', '', 'Cost'), coastCost,
      textElement('dt', '', 'Expected return'), coastReturn,
      textElement('dt', '', 'Time'), coastTime,
    );
    const coastFundsLeft = textElement('p', 'freight-muted');
    passage.details.append(passageStatus, trip, coastDecision, coastFundsLeft, passageHelp);
    if (site.north) passage.details.append(viewPassage);
    passage.details.append(findTrader);

    const harborStatus = textElement('p', 'freight-completed');
    const harborBenefits = textElement('div', 'freight-harbor-benefits');
    const yields = textElement('div', 'freight-yields');
    const goldYield = createHarborYield('💰', 'net gold');
    const foodYield = createHarborYield('🌾', 'food');
    yields.append(goldYield.tile, foodYield.tile);
    harborBenefits.append(textElement('p', 'freight-muted', 'Per round after completion'), yields);
    harbor.details.append(harborBenefits);

    const reviewDetails = textElement('dl', 'freight-review-details');
    const onPurchase = document.createElement('dd');
    const payoff = document.createElement('dd');
    const fundsLeft = document.createElement('dd');
    reviewDetails.append(
      textElement('dt', '', 'On purchase'), onPurchase,
      textElement('dt', '', 'Payoff'), payoff,
      textElement('dt', '', 'After purchase'), fundsLeft,
    );

    const stock = textElement('div', 'freight-factory');
    const stockTitle = textElement('strong', 'freight-factory-title');
    const coal = textElement('span', 'freight-muted');
    const lastRound = textElement('span', 'freight-muted');
    const nextFuel = textElement('span', 'freight-muted', 'Coal ready for next fuel allocation');
    const result = textElement('span', 'freight-result');
    stock.append(decorativeIcon('🏭', 'freight-factory-icon'), stockTitle, coal, lastRound, nextFuel);
    const more = textElement('details', 'freight-more');
    more.append(textElement('summary', '', 'More details'));
    if (site.north) {
      stock.append(result);
    } else {
      more.append(reserves, homeWork, stock, viewPassage);
    }
    const status = textElement('p', 'freight-investment-status');
    status.setAttribute('role', 'status');

    const footer = textElement('footer', 'freight-investment-footer');
    const actions = textElement('div', 'freight-investment-actions');
    const defer = kit.button('Defer', 'ghost');
    const confirm = kit.button('Confirm', 'primary');
    const back = kit.button('Back', 'secondary');
    let reviewed: CapitalOffer | undefined;
    function paint(): void {
      const model = comparison();
      if (!model) {
        modal.remove();
        return;
      }
      budget.textContent = `${model.freeGold} spendable gold`;
      reserves.textContent = `${model.treasuryGold} gold in treasury · ${model.protectedGold} gold kept in reserve`;
      homeWork.textContent = model.homeProductionItem
        ? `${model.westName} is building ${getProductionDisplayName(model.homeProductionItem)}`
        : `Choose a build in ${model.westName}’s City panel.`;

      const firstConnection = !site.north && model.currentRounds === undefined && model.openRounds !== undefined;
      passage.place.textContent = model.passageKnown ? site.passageName : '';
      passage.cost.textContent = site.north && model.passageKnown && !model.passageOpened ? `${site.passageCost} gold` : '';
      passageStatus.textContent = model.passageOpened ? 'Passage opened' : '';
      if (!site.north && !model.passageOpened) {
        passageStatus.textContent = model.passageKnown ? 'A closed gate blocks the channel.' : 'No surveyed passage';
      } else if (model.currentRounds === undefined && site.north) {
        const missing = model.passageKnown ? 'No known route estimate' : 'No surveyed passage';
        passageStatus.textContent = [passageStatus.textContent, missing].filter(Boolean).join(' · ');
      }
      const closedCoast = !site.north && model.passageKnown && !model.passageOpened;
      coastDecision.hidden = !closedCoast;
      if (closedCoast) {
        coastCost.textContent = site.passageCost + ' gold';
        const saved = model.currentRounds !== undefined && model.openRounds !== undefined
          ? model.currentRounds - model.openRounds : 0;
        coastReturn.textContent = firstConnection
          ? 'Connects ' + model.westName + ' and ' + model.coalSupplierName
          : saved > 0 ? 'Saves ' + saved + (saved === 1 ? ' round per trip' : ' rounds per trip')
            : model.openRounds === undefined ? 'Unknown' : 'No faster than the current route';
        coastTime.textContent = model.openRounds === undefined
          ? 'No known route estimate'
          : model.openRounds + ' rounds through the gate'
            + (model.currentRounds === undefined ? '' : ' · ' + model.currentRounds + ' rounds around it');
      }
      coastFundsLeft.hidden = !closedCoast || !reviewed;
      if (reviewed) coastFundsLeft.textContent = (model.treasuryGold - reviewed.cost) + ' gold left in your treasury.';
      const funds = model.passageGoldShortfall > 0 ? `Need ${model.passageGoldShortfall} more spendable gold.` : '';
      passageHelp.textContent = closedCoast && !reviewed && !model.passage ? getPassageHelp(model) : funds;
      if (closedCoast && !reviewed && model.passage && model.currentRounds !== undefined) {
        passageHelp.textContent = 'You can trade without opening the gate.';
      }
      passageHelp.hidden = !passageHelp.textContent;
      trip.hidden = !site.north || model.currentRounds === undefined;
      const longest = Math.max(model.currentRounds ?? 0, model.openRounds ?? 0, 1);
      currentTrip.update(model.currentRounds, longest);
      forecastTrip.update(model.openRounds, longest);
      viewPassage.hidden = !model.passageKnown || Boolean(reviewed);
      if (!site.north && model.passageOpened && viewPassage.parentElement !== passage.details) {
        passage.details.append(viewPassage);
      }
      findTrader.hidden = Boolean(site.north || reviewed || !model.traderPosition
        || (model.currentRounds === undefined && model.passageBlocker !== 'unit-unavailable'));

      harbor.place.textContent = model.northName ?? '';
      harbor.cost.textContent = model.harborBuilt || model.harborCost === undefined ? '' : `${model.harborCost} gold`;
      harborStatus.textContent = `Harbor completed in ${model.northName}`;
      harborStatus.hidden = !model.harborBuilt || Boolean(reviewed);
      const harborYields = requireIndex(BUILDINGS, 'harbor').yields;
      const netGold = harborYields.gold - model.harborUpkeep;
      goldYield.value.textContent = `${netGold > 0 ? '+' : ''}${netGold}`;
      foodYield.value.textContent = `+${harborYields.food}`;

      stockTitle.textContent = model.factoryFueled === undefined ? model.westName : `${model.westName} Factory`;
      coal.textContent = `${model.coal} imported coal in reserve`;
      lastRound.hidden = model.factoryFueled === undefined;
      lastRound.textContent = model.factoryFueled ? 'Fuel used last round' : 'No coal last round';
      nextFuel.hidden = model.factoryFueled === undefined || !model.factoryCoalReady;
      result.textContent = getFreightResult(session.getState(), viewer, model, !site.north);
      result.hidden = !site.north && Boolean(reviewed || (closedCoast && firstConnection));
      more.hidden = Boolean(reviewed);
      kit.setButtonDisabled(reviewPassage, !model.passage);
      kit.setButtonDisabled(reviewHarbor, !model.harbor);
      confirm.hidden = !reviewed;
      back.hidden = !reviewed;
      reviewPassage.hidden = Boolean(reviewed);
      reviewHarbor.hidden = Boolean(reviewed);
      passage.card.hidden = reviewed?.choice === 'Harbor';
      harbor.card.hidden = !site.north || model.harborBuilt || reviewed?.choice === 'passage';
      stock.hidden = Boolean(reviewed);
      defer.hidden = Boolean(reviewed);
      defer.textContent = model.passageOpened || model.harborBuilt ? 'Close' : 'Defer';

      reviewDetails.remove();
      if (site.north && reviewed?.choice === 'passage') {
        const shortcut = model.coalSupplierName
          ? `between ${model.westName} and ${model.coalSupplierName}`
          : 'through the Strait';
        onPurchase.textContent = firstConnection
          ? `Opens ${site.passageName} immediately. Assign a Naval Trader to start bringing coal to ${model.westName}.`
          : `Opens ${site.passageName} immediately. The coal trader can use the shortcut ${shortcut}.`;
        const factoryTiming = model.factoryFueled === undefined ? '' : ' The Factory can use it the following round.';
        payoff.textContent = `Coal enters your reserves when the trader unloads at ${model.westName}.${factoryTiming}`;
        passage.details.append(reviewDetails);
      } else if (reviewed?.choice === 'Harbor') {
        onPurchase.textContent = `Completes the queued Harbor in ${model.northName} immediately.`;
        payoff.textContent = 'Food and net gold start accruing next round.';
        harbor.details.append(reviewDetails);
      }
      if (reviewed) {
        const treasuryAfterPurchase = model.treasuryGold - reviewed.cost;
        const spendableAfterPurchase = model.freeGold - reviewed.cost;
        fundsLeft.textContent = `${treasuryAfterPurchase} gold in treasury · ${model.protectedGold} reserved · ${spendableAfterPurchase} spendable`;
      }
    }

    function review(offer: CapitalOffer | undefined): void {
      if (!offer) return;
      reviewed = offer;
      status.textContent = '';
      confirm.textContent = `Confirm ${offer.choice}`;
      paint();
      (offer.choice === 'passage' ? passage.title : harbor.title).focus();
    }

    reviewPassage.addEventListener('click', () => review(comparison()?.passage));
    viewPassage.addEventListener('click', () => {
      if (!comparison()?.passageKnown) return;
      modal.remove();
      mapActions.center(site.passage);
    });
    findTrader.addEventListener('click', () => {
      const position = comparison()?.traderPosition;
      if (!position) return;
      modal.remove();
      mapActions.center(position);
      mapActions.selectTrader(site.trader);
    });
    reviewHarbor.addEventListener('click', () => review(comparison()?.harbor));
    defer.addEventListener('click', () => modal.remove());
    back.addEventListener('click', () => {
      const previousButton = reviewed?.choice === 'passage' ? reviewPassage : reviewHarbor;
      reviewed = undefined;
      status.textContent = '';
      paint();
      previousButton.focus();
    });
    confirm.addEventListener('click', () => {
      if (!reviewed) return;
      const result = applyCapitalOffer(session.getState(), viewer, reviewed, bus, site);
      reviewed = undefined;
      status.textContent = result.ok ? 'Saving investment…' : result.message;
      if (result.ok) {
        session.commit(result.state);
        void saves.autoSave(result.state).then(
          () => { if (modal.isConnected) status.textContent = 'Investment confirmed.'; },
          () => { if (modal.isConnected) status.textContent = 'Investment applied. Save failed.'; },
        );
      }
      paint();
      defer.focus();
    });
    actions.append(back, confirm, defer);
    footer.append(status, actions);
    if (site.north) {
      card.append(header, options, harborStatus, stock, footer);
    } else {
      card.append(header, options, result, more, footer);
    }
    modal.append(card);
    kit.markModal(modal, { cancel: defer, initialFocus: defer });
    paint();
    layer.append(modal);
  }
}
