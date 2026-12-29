// The city panel's status banners (unrest, levy, crises, faith and the like): what each says and the buttons it
// offers. The panel wires those buttons by their data attributes.
import { appendElement, appendStyledButton, appendText, appendSlot } from '@/adapters/ui/dom-text';
import { getCityAppeaseCost, getConcessionCost, CONCESSION_IMMUNITY_TURNS } from '@/systems/faction-commands';
import { getContagionSpread, getUnrestPressureBreakdown } from '@/systems/faction-pressure';
import { REVOLT_REBEL_RADIUS } from '@/systems/faction-unrest-model';
import { isCityProductionLocked } from '@/systems/city-unrest-effects';
import { getVisibility } from '@/domain/visibility';
import { mapDistance } from '@/kernel/hex-utils';
import { getUnrestRecommendations } from '@/systems/unrest-guidance';
import { unrestRecommendationCopy } from '@/adapters/ui/unrest-guidance-copy';
import { getCrisisFlavor, getCrisisDisplayName } from '@/systems/crisis-flavor-definitions';
import { getOutbreakSeverityMultiplier, getCatastropheRecoveryMultiplier, FAMINE_CONTAINMENT_SURPLUS_TURNS } from '@/systems/crisis-system';
import { getStrongestPressure } from '@/systems/religion-system';
import { CONVERSION_THRESHOLD } from '@/systems/religion-definitions';
import { getLoyaltyThreshold, getLoyaltyTickAmount, isLoyaltyTrackEligible } from '@/systems/religion-loyalty-system';
import { resolvePressureSeverityForCiv } from '@/domain/civs';
import { getWorldPressurePresentationForViewer } from '@/systems/world-pressure-presentation';
import {
  CITY_LEVY_GOLD_BONUS,
  CITY_LEVY_LOCK_TURNS,
  CITY_LEVY_UNREST,
  getCityLevyUnrestAmount,
  getSetCityLevyDenial,
  isCityHeldByRecentConquest,
} from '@/systems/city-levy-system';
import { type City, type CityPanelCallbacks, type GameState, civHappinessForBreakdown } from './city-panel-helpers';

const GOLD = '#d4aa2c';
const BLUE = '#4a90d9';
const DARK = '#1a1a1a';

const plural = (count: number, word: string): string => (count === 1 ? word : `${word}s`);

function appendBanner(panel: HTMLElement, background: string, border: string): HTMLDivElement {
  return appendElement(panel, 'div', `background:${background};border:1px solid ${border};border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;`);
}

function appendActionButton(
  parent: HTMLElement,
  label: string,
  options: {
    readonly disabled: boolean;
    readonly background: string;
    readonly color: string;
    readonly title: string;
    readonly data: Readonly<Record<string, string>>;
  },
): void {
  const style = `min-height:44px;padding:7px 12px;border-radius:6px;font-size:12px;font-weight:bold;cursor:${options.disabled ? 'default' : 'pointer'};background:${options.disabled ? 'rgba(255,255,255,0.08)' : options.background};color:${options.disabled ? 'rgba(255,255,255,0.4)' : options.color};border:none;`;
  appendStyledButton(parent, label, style, { type: 'button', ...options.data, title: options.title }).disabled = options.disabled;
}

interface CrisisResponses {
  readonly quarantineDisabled: boolean;
  readonly quarantineLabel: string;
  readonly remedyDisabled: boolean;
  readonly remedyLabel: string;
}

/** #2312: the armed bands this city's owner can see on the ground the revolt is judged on. */
function describeRebelThreat(state: GameState, city: City): string {
  const visibility = state.civilizations[city.owner]?.visibility;
  const seen = Object.values(state.units).filter(unit => unit.owner === 'rebels'
    && mapDistance(state.map, unit.position, city.position) <= REVOLT_REBEL_RADIUS
    && getVisibility(visibility, unit.position) === 'visible').length;
  if (seen === 0) return 'No rebels in sight near the city.';
  return `🔥 ${seen} rebel ${seen === 1 ? 'band' : 'bands'} in sight. They burn improvements and attack units caught alone; the revolt holds while any are near.`;
}

export function appendCityStatusSections(
  panel: HTMLElement,
  { city, state, callbacks, era }: {
    readonly city: City;
    readonly state: GameState;
    readonly callbacks: CityPanelCallbacks;
    readonly era: number;
  },
): void {
  const advisorLine = (flavor: { readonly advisorLine: string }, displayName: string): string =>
    flavor.advisorLine.replace('{name}', displayName).replace('{city}', city.name);
  const appendCrisisResponses = (box: HTMLElement, crisisId: string, chip: CrisisResponses): HTMLElement => {
    const buttons = appendElement(box, 'div', 'display:flex;gap:8px;flex-wrap:wrap;');
    appendActionButton(buttons, chip.quarantineLabel, {
      disabled: chip.quarantineDisabled, background: BLUE, color: '#fff', title: chip.quarantineLabel,
      data: { 'data-quarantine-crisis': `${crisisId}:${city.id}` },
    });
    appendActionButton(buttons, chip.remedyLabel, {
      disabled: chip.remedyDisabled, background: GOLD, color: DARK, title: chip.remedyLabel,
      data: { 'data-remedy-crisis': `${crisisId}:${city.id}` },
    });
    return buttons;
  };
  const appeaseCost = getCityAppeaseCost(city);
  const civGoldForAppease = state.civilizations[city.owner]?.gold ?? 0;
  const appeasedThisTurn = city.appeasedOnTurn === state.turn;
  const canAffordAppease = civGoldForAppease >= appeaseCost;
  const concessionImmuneTurnsLeft = (city.concessionImmunityUntilTurn ?? 0) - state.turn;
  const isConcessionImmune = concessionImmuneTurnsLeft > 0;
  const appeaseDisabled = !canAffordAppease || appeasedThisTurn || isConcessionImmune || !callbacks.onAppeaseFaction;
  const appeaseLabel = appeasedThisTurn
    ? 'Already appeased this turn'
    : !canAffordAppease
      ? `Not enough gold (needs ${appeaseCost})`
      : `Appease (${appeaseCost} gold)`;
  const concessionCost = getConcessionCost(state, city);
  const canAffordConcession = civGoldForAppease >= concessionCost;
  const concedeDisabled = !canAffordConcession || isConcessionImmune || !callbacks.onConcedeToMovement;
  const concedeLabel = !canAffordConcession
    ? `Not enough gold (needs ${concessionCost})`
    : `Concede (${concessionCost} gold)`;
  const appeaseTooltip = `Appease: pay ${appeaseCost} gold to calm this city right now. Cheap and repeatable, but new pressure can build again next turn.`;
  const concedeTooltip = `Concede: pay ${concessionCost} gold for a charter — clears unrest immediately and makes this city immune to new unrest (including spread from other cities) for ${CONCESSION_IMMUNITY_TURNS} turns. Costs more than Appease, but lasts.`;
  // Uprising contagion (MR4): only shown when the term is actually > 0 for THIS city —
  // garrisoning or concession immunity zero out getContagionSpread entirely, so this
  // stays honest rather than a blanket "any revolting civ city" check.
  const contagionSpread = getContagionSpread(city.id, state);
  const contagionSourceCity = contagionSpread.nearestCityId ? state.cities[contagionSpread.nearestCityId] : null;
  const showSpreadWarning = contagionSpread.pressure > 0 && contagionSourceCity !== null;
  if (isConcessionImmune) {
    const box = appendBanner(panel, 'rgba(74,144,217,0.12)', 'rgba(74,144,217,0.35)');
    appendText(box, 'div', `🕊️ Immune to unrest for ${concessionImmuneTurnsLeft} more ${plural(concessionImmuneTurnsLeft, 'turn')}`, 'font-weight:bold;color:#7fb3e8;');
  }
  if (showSpreadWarning && contagionSourceCity) {
    appendSlot(panel, 'div', 'contagion-spread-warning',
      `Unrest is spreading from ${contagionSourceCity.name} (+${Math.round(contagionSpread.pressure)} pressure/turn) — garrison a unit to block it.`,
      'background:rgba(217,80,80,0.10);border:1px solid rgba(217,80,80,0.3);border-radius:8px;padding:8px 12px;margin-bottom:16px;font-size:12px;color:#e88;');
  }
  const pressureBreakdownRows = city.unrestLevel > 0
    ? getUnrestPressureBreakdown(city.id, state, civHappinessForBreakdown(state, city.owner))
    : [];
  // #919 MR3: actionable "→ do this" advice, one entry per matching pressure row (plus
  // empty-state recs with rowLabel === '' rendered once beneath the list). Text/icons
  // come from the UI copy layer; the systems helper is string-free.
  const unrestRecommendations = city.unrestLevel > 0
    ? getUnrestRecommendations(city.id, state)
    : [];
  // #419: a cyber attack locks production with no unrest involved; say so, with the real turns left.
  const lockoutTurns = city.productionDisabledTurns ?? 0;
  if (lockoutTurns > 0 && city.unrestLevel === 0) {
    const box = appendBanner(panel, 'rgba(217,80,80,0.12)', 'rgba(217,80,80,0.35)');
    box.dataset.cyberLockout = city.id;
    appendText(box, 'div', `⚠️ Cyber attack — production locked for ${lockoutTurns} more ${plural(lockoutTurns, 'turn')}`, 'font-weight:bold;color:#e88;margin-bottom:4px;');
    appendText(box, 'div', 'Rush-buy the current item to break the lock, or wait it out. A Cyber Defense Center makes these attacks fail more often.');
  }
  if (city.unrestLevel > 0) {
    const box = appendBanner(panel, 'rgba(217,80,80,0.12)', 'rgba(217,80,80,0.35)');
    appendText(box, 'div', `${city.unrestLevel === 2 ? '⚠️ Revolt' : '⚠️ Unrest'} — yields reduced${isCityProductionLocked(city) ? ', production locked' : ''}`, 'font-weight:bold;color:#e88;margin-bottom:4px;');
    if (city.unrestLevel === 2) {
      appendSlot(box, 'div', 'rebel-threat', describeRebelThreat(state, city), 'margin-bottom:6px;font-size:12px;');
    }
    const rows = appendElement(box, 'div', 'margin-bottom:8px;');
    const appendRecommendation = (rec: typeof unrestRecommendations[number], index: number): void => {
      const { icon, text } = unrestRecommendationCopy(rec);
      const line = appendText(rows, 'div', `→ ${icon} ${text}`, 'font-size:11px;margin-left:12px;margin-top:2px;');
      line.dataset.recommendationRow = String(index);
      line.dataset.availability = rec.availability;
      if (rec.availability !== 'now') line.style.opacity = '0.6';
    };
    pressureBreakdownRows.forEach((row, index) => {
      appendText(rows, 'div', `${row.label}: ${row.amount > 0 ? '+' : ''}${Math.round(row.amount)}`, 'font-size:11px;opacity:0.85;')
        .dataset.pressureRow = String(index);
      unrestRecommendations.forEach((rec, ri) => { if (rec.rowLabel === row.label) appendRecommendation(rec, ri); });
    });
    unrestRecommendations.forEach((rec, ri) => { if (rec.rowLabel === '') appendRecommendation(rec, ri); });
    const buttons = appendElement(box, 'div', 'display:flex;gap:8px;flex-wrap:wrap;');
    appendActionButton(buttons, appeaseLabel, { disabled: appeaseDisabled, background: GOLD, color: DARK, title: appeaseTooltip, data: { 'data-appease': city.id } });
    appendActionButton(buttons, concedeLabel, { disabled: concedeDisabled, background: BLUE, color: '#fff', title: concedeTooltip, data: { 'data-concede': city.id } });
    appendSlot(box, 'div', 'concede-appease-help',
      'Appease is cheap and repeatable but unrest can return. Concede costs more but grants long immunity to new unrest.',
      'opacity:0.7;margin-top:6px;');
  }
  // #1338: the light-only Imperial Levy. Shown only for a city that is (or was)
  // held by recent conquest, and only to its owner's panel. Consequences are
  // stated before the player confirms, and the button is disabled (not hidden)
  // while the anti-thrash lock or eligibility denies a change.
  const levyActive = city.levy === 'light';
  const levyEligible = isCityHeldByRecentConquest(city, state);
  const levyDenial = getSetCityLevyDenial(state, { cityId: city.id, actorId: city.owner, enabled: !levyActive });
  const levyDisabled = !callbacks.onSetCityLevy || levyDenial !== null;
  const levyLabel = levyActive ? 'End Imperial Levy' : 'Place light Imperial Levy';
  const levyTooltip = levyActive
    ? 'End the Imperial Levy: removes the extra gold and its unrest row.'
    : 'Place the light Imperial Levy: extra gold now, extra unrest while it stands.';
  const levyStatusText = levyActive
    ? `Levied — +${CITY_LEVY_GOLD_BONUS} gold/turn, +${getCityLevyUnrestAmount(state, city)} unrest pressure.`
    : `Not levied — placing it would add +${CITY_LEVY_GOLD_BONUS} gold/turn and +${CITY_LEVY_UNREST} unrest pressure.`;
  const levyEaseText = levyActive
    ? `Locked for ${CITY_LEVY_LOCK_TURNS} turns after each change. Local Autonomy Writ and decolonization ease the unrest; ordinary relief cannot erase it.`
    : `Each change is locked for ${CITY_LEVY_LOCK_TURNS} turns.`;
  if ((levyEligible || levyActive) && city.owner === state.currentPlayer) {
    const box = appendBanner(panel, 'rgba(232,193,112,0.10)', 'rgba(232,193,112,0.3)');
    appendText(box, 'div', 'Imperial Levy', 'font-weight:bold;color:#e8c170;margin-bottom:4px;');
    appendText(box, 'div', levyStatusText, 'opacity:0.85;margin-bottom:4px;');
    appendText(box, 'div', levyEaseText, 'opacity:0.7;margin-bottom:8px;');
    appendActionButton(box, levyLabel, {
      disabled: levyDisabled, background: GOLD, color: DARK, title: levyTooltip,
      data: { 'data-set-levy': `${city.id}:${levyActive ? 'off' : 'on'}` },
    });
  }
  // Post-catastrophe reward: transient, and the crisis itself may already be gone from
  // activeCrises by the time this is active — must render on its own, not piggyback on
  // the catastrophe crisis chip (see .claude/rules/end-to-end-wiring.md "never compute
  // without rendering").
  const resilienceTurnsLeft = (city.resilienceBonusUntilTurn ?? 0) - state.turn;
  const stampedeStatus = city.owner === state.currentPlayer
    ? (getWorldPressurePresentationForViewer(state, state.currentPlayer).ownStampedeStatus
      ?? getWorldPressurePresentationForViewer(state, state.currentPlayer).ownRogueElephantHostStatus)
    : undefined;
  const cityCrises = Object.values(state.activeCrises ?? {})
    .filter(c => c.archetype === 'outbreak' && c.cityIds.includes(city.id));
  const crisisChips = cityCrises.map(crisis => {
    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) return null;
    const civ = state.civilizations[crisis.targetCivId];
    const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
    const isQuarantined = crisis.quarantinedCityIds?.includes(city.id) ?? false;
    const remedyCompletionTurn = crisis.remedyCompletionByCity?.[city.id];
    const remedyPending = remedyCompletionTurn !== undefined;
    // #526 MR7 sabotage_relief: while an unexpired sabotage holds this crisis, the
    // scheduler (crisis-system.ts) freezes remedyCompletionByCity rather than clearing
    // it -- the affected player still deserves an honest status line instead of a
    // "cured in 0 turns" countdown that never resolves. Undiscovered sabotage names no
    // one (matching "undiscovered: no penalty/notification" -- the saboteur stays
    // anonymous); once discovered, the target already knows via the reputation hit and
    // witnessed notification, so naming them here is consistent, not a new leak.
    const sabotaged = crisis.sabotage !== undefined && crisis.sabotage.untilTurn > state.turn;
    const sabotageDiscoveredBy = sabotaged && crisis.sabotage!.discovered
      ? state.civilizations[crisis.sabotage!.byCivId]?.name ?? null
      : null;
    const remedyCost = getCityAppeaseCost(city);
    const canAffordRemedy = (civ?.gold ?? 0) >= remedyCost;
    const yieldPenaltyPct = Math.round(severity.yieldPenalty * 100);
    const quarantinedPenaltyPct = Math.round((1 - getOutbreakSeverityMultiplier(severity, true)) * 100);

    const quarantineDisabled = isQuarantined || !callbacks.onQuarantineCrisis;
    const quarantineLabel = isQuarantined ? 'Quarantined' : 'Quarantine (free)';
    const remedyDisabled = remedyPending || !canAffordRemedy || !callbacks.onRemedyCrisis;
    const remedyLabel = remedyPending
      ? 'Remedy underway'
      : !canAffordRemedy
        ? `Not enough gold (needs ${remedyCost})`
        : `Remedy (${remedyCost} gold)`;

    // #919 MR1: Nationwide Remedy — only for the owning player, only with Medicine,
    // and only when the outbreak spans 2+ still-untreated cities.
    const hasMedicine = civ?.techState.completed.includes('medicine') ?? false;
    const unremediedCount = crisis.cityIds.filter(id => crisis.remedyCompletionByCity?.[id] === undefined).length;
    const empireContainCost = crisis.cityIds
      .filter(id => crisis.remedyCompletionByCity?.[id] === undefined)
      .reduce((sum, id) => {
        const c = state.cities[id];
        return sum + (c ? getCityAppeaseCost(c) : 0);
      }, 0);
    const canAffordEmpireContain = (civ?.gold ?? 0) >= empireContainCost;
    const showEmpireContain =
      hasMedicine && unremediedCount >= 2 && crisis.targetCivId === state.currentPlayer && !!callbacks.onEmpireContainment;
    const empireContainDisabled = !canAffordEmpireContain || sabotaged;
    const empireContainLabel = sabotaged
      ? 'Blocked by sabotage'
      : !canAffordEmpireContain
        ? `Nationwide Remedy — not enough gold (needs ${empireContainCost})`
        : `Nationwide Remedy (${empireContainCost} gold)`;

    return {
      crisis, flavor, isQuarantined, remedyPending, remedyCompletionTurn, sabotaged, sabotageDiscoveredBy,
      yieldPenaltyPct, quarantinedPenaltyPct,
      quarantineDisabled, quarantineLabel, remedyDisabled, remedyLabel,
      showEmpireContain, empireContainDisabled, empireContainLabel,
    };
  }).filter((c): c is NonNullable<typeof c> => c !== null);
  // Catastrophes respond via worker restore_land, not city-panel buttons — the chip is
  // status-only. Distinct data-text namespace so it never collides with outbreak chips.
  const catastropheCrises = Object.values(state.activeCrises ?? {})
    .filter(c => c.archetype === 'catastrophe' && c.cityIds.includes(city.id));
  const catastropheChips = catastropheCrises.map(crisis => {
    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) return null;
    const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
    const recoveryPenaltyPct = Math.round((1 - getCatastropheRecoveryMultiplier(severity)) * 100);
    return { crisis, flavor, recoveryPenaltyPct };
  }).filter((c): c is NonNullable<typeof c> => c !== null);
  // Famine (#590 MR3): food-specific wording ("−X% food", never generic "yields"),
  // plus a legible auto-contain progress line (end-to-end-wiring: computed streak
  // progress must render, not just be tracked in state).
  const famineCrises = Object.values(state.activeCrises ?? {})
    .filter(c => c.archetype === 'famine' && c.cityIds.includes(city.id));
  const famineChips = famineCrises.map(crisis => {
    const flavor = getCrisisFlavor(crisis.flavorId);
    if (!flavor) return null;
    const severity = flavor.severityByChallenge[resolvePressureSeverityForCiv(state, crisis.targetCivId)];
    const civForCrisis = state.civilizations[crisis.targetCivId];
    const isQuarantined = crisis.quarantinedCityIds?.includes(city.id) ?? false;
    const remedyCompletionTurn = crisis.remedyCompletionByCity?.[city.id];
    const remedyPending = remedyCompletionTurn !== undefined;
    const remedyCost = getCityAppeaseCost(city);
    const canAffordRemedy = (civForCrisis?.gold ?? 0) >= remedyCost;
    const foodPenaltyPct = Math.round(severity.yieldPenalty * 100);
    const surplusStreak = crisis.famineSurplusStreakByCity?.[city.id] ?? 0;
    const turnsToAutoContain = Math.max(0, FAMINE_CONTAINMENT_SURPLUS_TURNS - surplusStreak);
    // #594 MR7: only relevant when this severity tier actually has pop-loss risk
    // (veteran) AND the civ has researched the tech that halves it -- otherwise the
    // line would be a dead/irrelevant claim on explorer/standard difficulty.
    const hasEpidemicControl = civForCrisis?.techState.completed.includes('epidemic-control') ?? false;
    const showsEpidemicControlLine = severity.popLossEveryNTurnsIgnored !== null && hasEpidemicControl;

    const quarantineDisabled = isQuarantined || !callbacks.onQuarantineCrisis;
    const quarantineLabel = isQuarantined ? 'Quarantined' : 'Quarantine (free)';
    const remedyDisabled = remedyPending || !canAffordRemedy || !callbacks.onRemedyCrisis;
    const remedyLabel = remedyPending
      ? 'Grain shipment underway'
      : !canAffordRemedy
        ? `Not enough gold (needs ${remedyCost})`
        : `Import Grain (${remedyCost} gold)`;

    return {
      crisis, flavor, isQuarantined, remedyPending, remedyCompletionTurn, foodPenaltyPct,
      surplusStreak, turnsToAutoContain, showsEpidemicControlLine,
      quarantineDisabled, quarantineLabel, remedyDisabled, remedyLabel,
    };
  }).filter((c): c is NonNullable<typeof c> => c !== null);
  // Faith row (#591 MR4): a city has at most one faith relationship at a time, so this
  // is a single optional row, not a chip list like crises. `getStrongestPressure` is
  // recomputed at display time only to derive turns-remaining (display-only per the
  // issue's "points ÷ current rate" spec) — it never mutates state.
  const cityFaithEntry = state.cityFaith?.[city.id];
  const faithReligion = cityFaithEntry ? state.religions?.[cityFaithEntry.religionId] : undefined;
  const faithData = cityFaithEntry && faithReligion ? (() => {
    // #592 MR5: conversionProgress is now a per-religion map (see CityFaith doc comment in
    // types.ts) — the bucket relevant to this display is the one keyed by the city's
    // current pending/settled target, cityFaithEntry.religionId.
    const pointsTowardCurrentTarget = cityFaithEntry.conversionProgress?.[cityFaithEntry.religionId];
    const pressure = pointsTowardCurrentTarget !== undefined ? getStrongestPressure(state, city.id) : null;
    const turnsRemaining = pointsTowardCurrentTarget !== undefined && pressure && pressure.accrual > 0
      ? Math.ceil((CONVERSION_THRESHOLD - pointsTowardCurrentTarget) / pressure.accrual)
      : null;
    // #593 MR6: loyalty-flip counterplay display. Only present when the city is
    // actively on the loyalty track (loyaltyProgress set) -- most cities, most of the
    // time, have none. Inline review fix: re-verify against live eligibility, not just
    // field presence -- a city captured by unrelated combat this same turn (before the
    // next processLoyaltyTurn self-heal) could otherwise show a stale row on a now-
    // immune (e.g. human-owned) city.
    const liveLoyaltyEligibility = isLoyaltyTrackEligible(state, city.id);
    const loyalty = cityFaithEntry.loyaltyProgress
      && liveLoyaltyEligibility?.pressuringCivId === cityFaithEntry.loyaltyProgress.toCivId
      && cityFaithEntry.loyaltyProgress.sinceOwnerId === city.owner ? (() => {
      const pressuringCiv = state.civilizations[cityFaithEntry.loyaltyProgress!.toCivId];
      const threshold = getLoyaltyThreshold(state);
      const tick = getLoyaltyTickAmount(state, city, faithReligion);
      const counterplaySuffix = tick === 0
        ? ' (garrisoned — paused)'
        : city.buildings.includes('temple')
          ? ' (temple — halved)'
          : '';
      return {
        pressuringCivName: pressuringCiv?.name ?? 'Unknown',
        points: cityFaithEntry.loyaltyProgress!.points,
        threshold,
        tick,
        counterplaySuffix,
      };
    })() : null;
    return {
      religionName: faithReligion.name,
      isHolyCity: !!cityFaithEntry.isHolyCity,
      inProgress: pointsTowardCurrentTarget !== undefined,
      turnsRemaining,
      loyalty,
    };
  })() : null;

  crisisChips.forEach((chip, idx) => {
    const box = appendBanner(panel, 'rgba(217,80,80,0.12)', 'rgba(217,80,80,0.35)');
    const displayName = getCrisisDisplayName(chip.flavor, era);
    const remedyTurns = Math.max(0, (chip.remedyCompletionTurn ?? state.turn) - state.turn);
    const stageText = chip.sabotaged
      ? chip.sabotageDiscoveredBy
        ? `Remedy underway — ${chip.sabotageDiscoveredBy}'s spies were caught disrupting relief!`
        : 'Remedy underway — relief efforts have been mysteriously disrupted'
      : chip.remedyPending
      ? `Remedy underway — cured in ${remedyTurns} ${plural(remedyTurns, 'turn')}`
      : chip.isQuarantined
        ? `Quarantined — spread stopped, −${chip.quarantinedPenaltyPct}% yields`
        : `⚠️ ${displayName} — −${chip.yieldPenaltyPct}% yields`;
    appendSlot(box, 'div', `crisis-stage-${idx}`, stageText, 'font-weight:bold;color:#e88;margin-bottom:4px;');
    appendSlot(box, 'div', `crisis-advisor-${idx}`, advisorLine(chip.flavor, displayName), 'margin-bottom:8px;opacity:0.85;');
    const buttons = appendCrisisResponses(box, chip.crisis.id, chip);
    if (chip.showEmpireContain) {
      appendActionButton(buttons, chip.empireContainLabel, {
        disabled: chip.empireContainDisabled, background: GOLD, color: DARK,
        title: 'Fund a remedy in every affected city at once (requires Medicine)',
        data: { 'data-empire-contain-crisis': chip.crisis.id },
      });
    }
  });

  famineChips.forEach((chip, idx) => {
    const box = appendBanner(panel, 'rgba(217,150,80,0.12)', 'rgba(217,150,80,0.35)');
    const displayName = getCrisisDisplayName(chip.flavor, era);
    const remedyTurns = Math.max(0, (chip.remedyCompletionTurn ?? state.turn) - state.turn);
    const stageText = chip.remedyPending
      ? `Grain shipment underway — arrives in ${remedyTurns} ${plural(remedyTurns, 'turn')}`
      : chip.isQuarantined
        ? `Quarantined — spread stopped, −${chip.foodPenaltyPct}% food`
        : `⚠️ ${displayName} — −${chip.foodPenaltyPct}% food`;
    appendSlot(box, 'div', `famine-stage-${idx}`, stageText, 'font-weight:bold;color:#e8a85a;margin-bottom:4px;');
    appendSlot(box, 'div', `famine-advisor-${idx}`, advisorLine(chip.flavor, displayName), 'margin-bottom:4px;opacity:0.85;');
    appendSlot(box, 'div', `famine-progress-${idx}`, chip.surplusStreak > 0
      ? `Food surplus is recovering — ${chip.turnsToAutoContain} more ${plural(chip.turnsToAutoContain, 'turn')} of surplus ends the famine here`
      : 'Build farms or a granary to run a food surplus and end the famine naturally', 'margin-bottom:8px;opacity:0.7;');
    if (chip.showsEpidemicControlLine) {
      appendSlot(box, 'div', `famine-epidemic-control-${idx}`,
        'Epidemic Control halves how often this famine costs population on Veteran difficulty.',
        'margin-bottom:8px;opacity:0.7;color:#8ac97a;');
    }
    appendCrisisResponses(box, chip.crisis.id, chip);
  });

  catastropheChips.forEach((chip, idx) => {
    const box = appendBanner(panel, 'rgba(217,80,80,0.12)', 'rgba(217,80,80,0.35)');
    const displayName = getCrisisDisplayName(chip.flavor, era);
    // 'active' should be effectively unobservable (the shock applies the same turn the
    // scheduler starts it), but shown honestly rather than assuming it never renders.
    const stageText = chip.crisis.stage === 'recovery'
      ? `Recovering — restore devastated tiles, −${chip.recoveryPenaltyPct}% city yields`
      : `⚠️ ${displayName} strikes!`;
    appendSlot(box, 'div', `catastrophe-stage-${idx}`, stageText, 'font-weight:bold;color:#e88;margin-bottom:4px;');
    appendSlot(box, 'div', `catastrophe-advisor-${idx}`, advisorLine(chip.flavor, displayName), 'opacity:0.85;');
  });

  if (faithData) {
    const box = appendBanner(panel, 'rgba(150,120,217,0.12)', 'rgba(150,120,217,0.35)');
    appendText(box, 'div', '🙏 Faith', 'font-weight:bold;color:#b39ddb;margin-bottom:4px;');
    appendSlot(box, 'div', 'faith-status', faithData.isHolyCity
      ? `Holy City of ${faithData.religionName}`
      : faithData.inProgress
        ? `Converting to ${faithData.religionName}${faithData.turnsRemaining !== null ? ` — ~${faithData.turnsRemaining} ${plural(faithData.turnsRemaining, 'turn')} remaining` : ''}`
        : `Follows ${faithData.religionName}`);
    if (faithData.loyalty) {
      const { pressuringCivName, points, threshold, tick, counterplaySuffix } = faithData.loyalty;
      appendSlot(box, 'div', 'faith-loyalty', `Loyalty to ${pressuringCivName}: ${points} / ${threshold}${counterplaySuffix}`, 'margin-top:4px;color:#e0b0ff;')
        .title = `Rises by ${tick}/turn toward ${pressuringCivName}. Garrisoning a unit in this city pauses the tick entirely. A Temple halves the tick. At ${threshold} points the city defects.`;
    }
  }

  // Its own banner, not part of the catastrophe chip (see above).
  if (resilienceTurnsLeft > 0) {
    const box = appendBanner(panel, 'rgba(107,155,75,0.12)', 'rgba(107,155,75,0.35)');
    appendText(box, 'div', `🌱 Rebuilding — +1 🌾 +1 ⚒️ for ${resilienceTurnsLeft} more ${plural(resilienceTurnsLeft, 'turn')}`, 'font-weight:bold;color:#9bd97b;');
  }
  if (stampedeStatus) {
    const box = appendBanner(panel, 'rgba(193,137,68,0.14)', 'rgba(224,172,87,0.45)');
    appendSlot(box, 'div', 'stampede-status', stampedeStatus, 'font-weight:bold;color:#e8c170;');
  }
}
