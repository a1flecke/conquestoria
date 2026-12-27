import { requireIndex } from '@/kernel/record-entry';
import { createVassalageControls } from '@/adapters/ui/vassalage-controls';
import { createTributeControls } from '@/adapters/ui/tribute-controls';
import { createBorderConfrontationControls } from '@/adapters/ui/border-confrontation-controls';
import type { DiplomaticAction, SettlementTerm, TreatyType } from '@/core/types/diplomacy';
import { getRelationship, isAtWar } from '@/systems/diplomacy-queries';
import { hasBorderTension } from '@/systems/border-tension';
import { hasExploredCoord } from '@/systems/discovery-system';
import { isVisible } from '@/systems/fog-of-war';
import { getPendingWarResolutionRequestForPair, getPendingTreatyProposalsFor, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/systems/diplomacy-requests';
import { getAvailableDiplomaticActions } from '@/systems/diplomacy-system';
import { getReabsorbQuote, getReunificationRate, REUNIFICATION_NEIGHBOUR_RADIUS, REUNIFICATION_OFFER_THRESHOLD } from '@/systems/breakaway-system';
import { isVassalBlocked } from '@/systems/diplomacy-vassal-rules';
import { findActiveWarBetween } from '@/systems/war-history-system';
import { openWarGoalPanel } from '@/adapters/ui/war-goal-panel';
import { openSettlementOfferPanel } from '@/adapters/ui/settlement-offer-panel';
import { openWarConferencePanel } from '@/adapters/ui/war-conference-panel';
import { TREATY_LABELS, describeWarReason } from '@/application/notification-routes/diplomacy-routes';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { hasDiscoveredMinorCiv } from '@/systems/discovery-system';
import { shouldListMajorCivForViewer } from '@/systems/viewer-intel';
import { getCivilizationLiveness, requireMajorCiv } from '@/systems/civilization-liveness';
import {
  getMinorCivEconomyPresentationForPlayer,
  getMinorCivPresentationForPlayer,
} from '@/systems/minor-civ-presentation';
import { getMinorCivLeaguePresentationForPlayer } from '@/systems/minor-civ-league-presentation';
import {
  formatQuestReward,
  getMinorCivChainPresentationForPlayer,
  getMinorCivQuestPresentationForPlayer,
} from '@/systems/quest-presentation';
import { getMinorCivRelationshipStatus } from '@/systems/quest-chain-system';
import { isMinorCivAtWar } from '@/systems/minor-civ-diplomacy';
import { hasAccessibleLuxury } from '@/systems/quest-objective-system';
import { minorCivReparationsCost } from '@/systems/minor-civ-actions';
import { getWorldPressurePresentationForViewer } from '@/systems/world-pressure-presentation';
import { canSendAid } from '@/systems/crisis-interaction-system';
import { hasKnownStrategicCapability } from '@/systems/strategic-arsenal-system';

import {
  type CivRowData,
  type DiplomacyPanelCallbacks,
  type GameState,
  type MinorCivRowData,
  describeRivalry,
  describeSendAidDisabledReason,
  describeWarGoal,
  summarizeSettlementTerms,
} from './diplomacy-panel-formatting';
import {
  appendDiplomacyFilters,
  appendMajorCivCard,
  appendMinorCivCard,
  appendReligionSummary,
  hasPendingDecision,
} from './diplomacy-panel-cards';
import { appendElement, appendText } from '@/adapters/ui/dom-text';

export type { DiplomacyPanelCallbacks };

const activeDiplomacyPanelCleanup = new WeakMap<Element, () => void>();

export function createDiplomacyPanel(
  container: HTMLElement,
  state: GameState,
  callbacks: DiplomacyPanelCallbacks,
): HTMLElement {
  const existingPanel = container.querySelector('#diplomacy-panel');
  if (existingPanel) {
    activeDiplomacyPanelCleanup.get(existingPanel)?.();
    existingPanel.remove();
  }

  const panel = document.createElement('div');
  panel.id = 'diplomacy-panel';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(15,15,25,0.95);z-index:30;overflow-y:auto;padding:16px;padding-bottom:80px;';

  const playerCiv = requireMajorCiv(state.civilizations, state.currentPlayer, 'createDiplomacyPanel');
  const playerDiplomacy = playerCiv.diplomacy;
  // Anchor surface for the later interaction buttons (spec §Visibility) -- viewer-safe,
  // single read path, never state.activeCrises directly.
  const worldPressurePresentation = getWorldPressurePresentationForViewer(state, state.currentPlayer);

  // Religion summary (#591 MR4): the viewer's OWN religion only -- name, boon (or a
  // pending-choice note), and own/foreign follower counts.
  const ownReligion = Object.values(state.religions ?? {}).find(r => r.ownerCivId === state.currentPlayer);
  const religionSummary = ownReligion ? (() => {
    const followerCityIds = Object.entries(state.cityFaith ?? {})
      .filter(([, faith]) => faith.religionId === ownReligion.id)
      .map(([cityId]) => cityId);
    const ownFollowers = followerCityIds.filter(id => state.cities[id]?.owner === state.currentPlayer).length;
    const foreignFollowers = followerCityIds.length - ownFollowers;
    const boonLabel = ownReligion.boon
      ? `${ownReligion.boon.charAt(0).toUpperCase()}${ownReligion.boon.slice(1)}`
      : 'Choosing a boon…';
    return {
      nameLine: `🙏 ${ownReligion.name}`,
      statusLine: `Boon: ${boonLabel} · ${ownFollowers} own cit${ownFollowers === 1 ? 'y' : 'ies'}, ${foreignFollowers} foreign cit${foreignFollowers === 1 ? 'y' : 'ies'} following`,
    };
  })() : null;
  // Pre-compute all data to avoid iterating twice
  const civRows: CivRowData[] = [];
  let civIdx = 0;
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    if (civId === state.currentPlayer) continue;
    if (!getCivilizationLiveness(state, civId).living) continue;
    if (!shouldListMajorCivForViewer(state, state.currentPlayer, civId)) continue;

    const civDef = resolveCivDefinition(state, civ.civType);
    const relationship = getRelationship(playerDiplomacy, civId);
    const atWar = isAtWar(playerDiplomacy, civId);
    const warResolutionRequest = getPendingWarResolutionRequestForPair(state, state.currentPlayer, civId);
    const pendingPeaceRequest = warResolutionRequest?.type === 'peace' ? warResolutionRequest : undefined;
    const peaceRequestState = !pendingPeaceRequest ? 'none'
      : pendingPeaceRequest.toCivId === state.currentPlayer ? 'incoming'
      : pendingPeaceRequest.fromCivId === state.currentPlayer ? 'outgoing'
      : 'none';
    // #1221: the executor's own eligibility, so a button is shown exactly when pressing it can do something.
    const actions = getAvailableDiplomaticActions(state, state.currentPlayer, civId);

    let barColor = '#888';
    if (relationship > 30) barColor = '#4a9b4a';
    else if (relationship > 0) barColor = '#8ab84a';
    else if (relationship > -30) barColor = '#d9d94a';
    else if (relationship > -60) barColor = '#d9944a';
    else barColor = '#d94a4a';

    let statusText = atWar ? '⚔️ At War'
      : relationship > 30 ? '😊 Friendly'
      : relationship > 0 ? '🤝 Neutral'
      : relationship > -30 ? '😐 Cautious'
      : '😠 Hostile';

    const rowActions = [...actions];
    let reunificationText: string | null = null;
    let reabsorbLabel: string | undefined;
    if (civ.breakaway) {
      const turnsLeft = Math.max(0, civ.breakaway.establishesOnTurn - state.turn);
      statusText = civ.breakaway.status === 'secession'
        ? `Breakaway · ${turnsLeft} turns to establishment`
        : 'Established breakaway civ';

      if (civ.breakaway.originOwnerId === state.currentPlayer) {
        const rate = civ.breakaway.status === 'secession' ? getReunificationRate(state, civId) : null;
        if (rate) {
          const meter = Math.floor(civ.breakaway.reunification ?? 0);
          const trend = rate.atWar
            ? `falling ${-rate.perTurn} a turn while you are at war`
            : `+${rate.perTurn} a turn (peace${rate.nearbyCities > 0 ? `, ${rate.nearbyCities} of your cities nearby` : ''})`;
          reunificationText = `Reunification ${meter}%: ${trend}. At 100% it votes to rejoin you; from ${REUNIFICATION_OFFER_THRESHOLD}% you can offer to bring it home. Your cities within ${REUNIFICATION_NEIGHBOUR_RADIUS} tiles speed it up, war sets it back, and after ${turnsLeft} turns it stays independent.`;
        }
        const quote = getReabsorbQuote(state, state.currentPlayer, civId);
        if (quote.ok && !rowActions.includes('reabsorb_breakaway')) {
          rowActions.push('reabsorb_breakaway');
          reabsorbLabel = `offer reunification (${quote.cost} gold)`;
        }
      }
    }

    const treaties = playerDiplomacy.treaties
      // Vassalage and tribute have their own controls; neither can be broken like an ordinary treaty (#1334).
      .filter(t => t.type !== 'vassalage' && t.type !== 'tribute' && (t.civB === civId || t.civA === civId))
      .map(t => ({
        label: t.type === 'arms_control_pact'
          ? `Arms Control Pact (cap: ${t.arsenalCap})`
          : t.type.replace(/_/g, ' '),
        turns: t.turnsRemaining,
        type: t.type,
      }));

    // #554: incoming treaty proposals FROM this civ TO the viewer only --
    // never surface the viewer's own outgoing proposals or third-party ones.
    const incomingTreatyProposals = getPendingTreatyProposalsFor(state, state.currentPlayer)
      .filter(request => request.fromCivId === civId && request.treatyType !== 'vassalage')
      .map(request => ({
        id: request.id,
        label: TREATY_LABELS[request.treatyType!],
        expiresInTurns: Math.max(
          0,
          PENDING_DIPLOMATIC_REQUEST_TTL_TURNS - (state.turn - request.turnIssued),
        ),
      }));

    // #554: "at war since turn N -- reason" derived from the same
    // war_declared event + relationship-based reason the notification uses
    // (describeWarReason), so the two surfaces never disagree.
    let warSinceText: string | null = null;
    if (atWar) {
      const warEvent = [...playerDiplomacy.events]
        .filter(e => e.type === 'war_declared' && e.otherCiv === civId)
        .sort((a, b) => b.turn - a.turn)[0];
      warSinceText = warEvent
        ? `⚔ At war since turn ${warEvent.turn} — ${describeWarReason(relationship)}`
        : '⚔ At war';
    }

    let borderTensionText: string | null = null;
    if (!atWar) {
      const viewer = state.currentPlayer;
      const viewerVisibility = state.civilizations[viewer]?.visibility;
      const ourTroopsNearThem = hasBorderTension(state, civId, viewer, {
        cityKnown: city => hasExploredCoord(state, viewer, city.position),
      });
      const theirTroopsNearUs = !!viewerVisibility && hasBorderTension(state, viewer, civId, {
        unitKnown: unit => isVisible(viewerVisibility, unit.position),
      });
      const notes: string[] = [];
      if (ourTroopsNearThem) notes.push('Your troops near their cities are souring their opinion of you.');
      if (theirTroopsNearUs) notes.push('Their troops near your cities are souring your opinion of them.');
      borderTensionText = notes.length > 0 ? `⚠ ${notes.join(' ')}` : null;
    }

    // #554: don't offer the generic treaty action again while a proposal for
    // that exact type already sits pending between the viewer and this civ
    // (either direction) -- mirrors the existing request_peace suppression
    // just below. Without this, the player could instant-sign their own copy
    // via onAction while an unrelated incoming proposal of the same type is
    // still awaiting a decision, leaving a stale, already-fulfilled proposal
    // row behind.
    const pendingTreatyTypes = new Set(
      (state.pendingDiplomacyRequests ?? [])
        .filter(request => request.type === 'treaty'
          && ((request.fromCivId === state.currentPlayer && request.toCivId === civId)
            || (request.fromCivId === civId && request.toCivId === state.currentPlayer)))
        .map(request => request.treatyType),
    );

    // Send Aid (#526 MR6 Task 6.3) -- the crisis status line's anchor button. Only
    // outbreak/catastrophe/famine (#590 MR3) archetypes are send-aid hooks (hunt uses
    // hunt-their-foe instead), so a hunt-archetype crisis never gets a button at all rather than a
    // permanently-disabled one with a misleading "requires tech" message.
    const worldPressureLine = worldPressurePresentation.statusLinesByCivId[civId];
    let sendAidCrisisId: string | null = null;
    let sendAidLabel: string | null = null;
    let sendAidHelpText: string | null = null;
    let sendAidDisabled = false;
    let sendAidDisabledReason: string | null = null;
    if (worldPressureLine && worldPressureLine.archetype !== 'hunt') {
      sendAidCrisisId = worldPressureLine.crisisId;
      const check = canSendAid(state, state.currentPlayer, worldPressureLine.crisisId);
      const goldCost = check.goldCost ?? null;
      sendAidLabel = goldCost !== null ? `Send Aid (${goldCost} Gold)` : 'Send Aid';
      sendAidDisabled = !check.ok;
      if (!check.ok && check.reason === 'already-aided') {
        sendAidHelpText = `You already sent aid to help ${civ.name} with this crisis.`;
      } else {
        // Outbreak and famine (#590 MR3) both resolve via the same remedyCompletionByCity
        // timer (see applySendAid) -- only catastrophe credits the target civ raw relief
        // gold. Never fall through to the catastrophe wording for famine; it would tell
        // the player the target "receives it as relief" when no gold is actually credited.
        sendAidHelpText = worldPressureLine.archetype === 'catastrophe'
          ? `Pay ${goldCost ?? '?'} gold — ${civ.name} receives it as relief. ${civ.name} and onlookers will remember this.`
          : `Pay ${goldCost ?? '?'} gold — ${civ.name}'s crisis is cured in 2 turns. ${civ.name} and onlookers will remember this.`;
      }
      sendAidDisabledReason = check.ok ? null : describeSendAidDisabledReason(check.reason, goldCost, check.techId ?? null);
    }

    // #545 MR5 spec §9: player-readable surfacing of the AI's own
    // deterrence-caution factor -- "no invisible number." Only meaningful
    // pre-war; a civ already at war has already crossed that threshold.
    const strategicCautionNoteText = (!atWar && hasKnownStrategicCapability(state, civId, state.currentPlayer))
      ? `${civ.name} is wary of your strategic capability.`
      : null;

    // #989: not gated on `atWar` -- a rivalry can persist through peace
    // ('cooling'), an alliance ('reconciled-ally'), or the opponent's
    // elimination ('respected-foe').
    const rivalryText = describeRivalry(state, state.currentPlayer, civId);

    // #988
    const isVassal = Boolean(playerDiplomacy.vassalage.overlord);
    const warGoalStatusText = atWar ? describeWarGoal(state, state.currentPlayer, civId) : null;
    const canDeclareWarGoal = atWar && !isVassal && !warGoalStatusText;
    const canProposeSettlement = atWar && !isVassal;
    const activeWarId = atWar ? (findActiveWarBetween(state, state.currentPlayer, civId)?.id ?? null) : null;
    const pendingSettlementOffer = warResolutionRequest?.type === 'settlement' ? warResolutionRequest : undefined;
    const settlementOfferState: 'none' | 'incoming' | 'outgoing' = !pendingSettlementOffer ? 'none'
      : pendingSettlementOffer.toCivId === state.currentPlayer ? 'incoming'
      : pendingSettlementOffer.fromCivId === state.currentPlayer ? 'outgoing'
      : 'none';
    const settlementOfferSummaryText = settlementOfferState === 'incoming'
      ? summarizeSettlementTerms(state, pendingSettlementOffer!.terms ?? [])
      : null;

    civRows.push({
      civId,
      civIdx,
      name: civ.name,
      color: civ.color,
      bonusName: civDef?.bonusName ?? '',
      relationship,
      barWidth: Math.max(2, (relationship + 100) / 2),
      barColor,
      statusText,
      treaties,
      actions: rowActions
        .filter(action => action === 'declare_war' ? !playerDiplomacy.vassalage.vassals.includes(civId) : !isVassalBlocked(action, Boolean(civ.diplomacy.vassalage.overlord)))
        .filter(action => action !== 'offer_vassalage' && action !== 'petition_independence')
        .filter(action => !(action === 'request_peace' && peaceRequestState !== 'none'))
        .filter(action => !pendingTreatyTypes.has(action as TreatyType))
        .map(action => ({
          action,
          isHostile: action === 'declare_war',
          ...(action === 'reabsorb_breakaway' && reabsorbLabel ? { label: reabsorbLabel } : {}),
        })),
      reunificationText,
      peaceRequestState,
      peaceRequestId: pendingPeaceRequest?.id ?? null,
      incomingTreatyProposals,
      atWar,
      warSinceText,
      borderTensionText,
      formerCityStateText: civ.graduatedFrom?.knownBy?.includes(state.currentPlayer)
        ? `Formerly a city-state, independent since turn ${civ.graduatedFrom.turn}.`
        : null,
      worldPressureStatusText: worldPressureLine?.text ?? null,
      worldPressureDetailText: worldPressureLine?.detail ?? null,
      sendAidCrisisId,
      sendAidLabel,
      sendAidHelpText,
      sendAidDisabled,
      sendAidDisabledReason,
      strategicCautionNoteText,
      rivalryText,
      warGoalStatusText,
      canDeclareWarGoal,
      canProposeSettlement,
      activeWarId,
      settlementOfferState,
      settlementOfferId: pendingSettlementOffer?.id ?? null,
      settlementOfferSummaryText,
    });
    civIdx++;
  }

  // Minor civs data
  const mcEntries = Object.entries(state.minorCivs).filter(([, mc]) => !mc.isDestroyed);
  const minorCivRows: MinorCivRowData[] = [];
  mcEntries.forEach(([mcId, mc], mcIdx) => {
    if (!hasDiscoveredMinorCiv(state, state.currentPlayer, mcId)) return;
    const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
    if (!def) return;
    const presentation = getMinorCivPresentationForPlayer(state, state.currentPlayer, mcId, 'City-State');
    const rel = mc.diplomacy.relationships[state.currentPlayer] ?? 0;
    const status = getMinorCivRelationshipStatus(state, state.currentPlayer, mcId);
    const archIcon = def.archetype === 'militaristic' ? '⚔️' : def.archetype === 'mercantile' ? '🪙' : '📜';
    const quest = mc.activeQuests[state.currentPlayer];
    const questPresentation = getMinorCivQuestPresentationForPlayer(state, state.currentPlayer, mcId);
    const chainPresentation = getMinorCivChainPresentationForPlayer(state, state.currentPlayer, mcId);
    const questDescription = questPresentation
      ? [
        questPresentation.chainName,
        questPresentation.stepLabel,
        questPresentation.stepTitle,
        questPresentation.description,
        questPresentation.progressLabel,
        questPresentation.turnsRemaining === undefined ? null : `${questPresentation.turnsRemaining} turns remaining`,
        `Reward: ${formatQuestReward(questPresentation.currentReward)}`,
        questPresentation.finalAllianceLabel,
      ].filter(Boolean).join(' · ')
      : chainPresentation ? `${chainPresentation.label} · ${chainPresentation.detail}` : null;
    const statusColor = status === 'allied' ? '#4a9b4a' : status === 'friendly' ? '#8ab84a' : status === 'hostile' || status === 'at-war' ? '#d94a4a' : '#888';
    const atWar = isMinorCivAtWar(state, state.currentPlayer, mcId);
    const festivalTarget = quest?.target.type === 'sponsor_festival' ? quest.target : null;
    const festivalDisabledReason = !festivalTarget ? null
      : !hasAccessibleLuxury(state, state.currentPlayer) ? 'Requires access to any luxury resource.'
      : playerCiv.gold < festivalTarget.amount ? `Requires ${festivalTarget.amount} gold.`
      : null;
    const grievance = mc.regionalGrievanceByCiv?.[state.currentPlayer];
    const reparationsCost = minorCivReparationsCost(state, state.currentPlayer);
    const grievanceStatusLabel = grievance?.status
      .split('-')
      .map(part => requireIndex(part, 0).toUpperCase() + part.slice(1))
      .join(' ');
    const economyPresentation = getMinorCivEconomyPresentationForPlayer(state, state.currentPlayer, mcId);
    const compactPresentation = getMinorCivLeaguePresentationForPlayer(state, state.currentPlayer, mcId);
    const postureSuffix = economyPresentation.postureLabel && economyPresentation.postureLabel !== grievanceStatusLabel
      ? ` · ${economyPresentation.postureLabel}`
      : '';
    const regionalGrievanceText = grievance && grievanceStatusLabel
      ? `Regional grievance: ${grievanceStatusLabel}${postureSuffix}`
      : economyPresentation.postureLabel ? `City-state posture: ${economyPresentation.postureLabel}` : null;
    const canOfferReparations = Boolean(grievance && grievance.pressure >= 20);
    const reparationsDisabledReason = !canOfferReparations ? null
      : atWar ? 'Unavailable while at war.'
      : playerCiv.gold < reparationsCost ? `Requires ${reparationsCost} gold.`
      : null;

    minorCivRows.push({
      mcId,
      mcIdx,
      defName: presentation.name,
      defColor: presentation.color,
      archIcon,
      statusColor,
      statusText: `${status === 'at-war' ? 'At War' : requireIndex(status, 0).toUpperCase() + status.slice(1)} (${rel})`,
      questDescription,
      giftLabel: quest?.target.type === 'gift_gold' ? `Gift ${quest.target.amount} Gold` : 'Gift 25 Gold',
      festivalLabel: festivalTarget
        ? `Sponsor ${questPresentation?.stepTitle ?? 'Festival'} (${festivalTarget.amount} Gold)`
        : null,
      festivalDisabledReason,
      regionalGrievanceText,
      economyHintText: economyPresentation.hint,
      compactText: compactPresentation
        ? `${compactPresentation.name} · ${compactPresentation.charterLabel} · ${compactPresentation.readinessLabel}`
        : null,
      compactPresentation,
      compactWarHelp: compactPresentation
        ? 'This city-state belongs to a regional compact. Other members may prepare local defenses.'
        : null,
      reparationsLabel: canOfferReparations ? `Pay Reparations (${reparationsCost} Gold)` : null,
      reparationsDisabledReason,
      atWar,
    });
  });

  const header = appendElement(panel, 'div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;');
  appendText(header, 'h2', 'Diplomacy', 'font-size:18px;color:#e8c170;margin:0;');
  const close = document.createElement('button');
  close.style.cssText = 'min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;background:none;cursor:pointer;font-size:24px;';
  close.type = 'button';
  close.id = 'diplo-close';
  close.setAttribute('aria-label', 'Close diplomacy');
  close.textContent = '✕';
  header.appendChild(close);

  appendDiplomacyFilters(panel, {
    total: civRows.length + minorCivRows.length,
    war: civRows.filter(r => r.atWar).length + minorCivRows.filter(r => r.atWar).length,
    pending: civRows.filter(hasPendingDecision).length,
    minor: minorCivRows.length,
  });
  if (religionSummary) appendReligionSummary(panel, religionSummary);
  for (const row of civRows) appendMajorCivCard(panel, row);
  if (minorCivRows.length > 0) {
    appendText(panel, 'h3', 'City-States', 'font-size:15px;color:#e8c170;margin:20px 0 10px;').dataset.diploMinorHeading = 'true';
    for (const row of minorCivRows) {
      appendMinorCivCard(panel, row, {
        focused: row.mcId === callbacks.focusMinorCivId,
        isVassal: Boolean(playerDiplomacy.vassalage.overlord),
      });
    }
  }

  const diploFilterButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-diplo-filter]'));
  const diploCards = Array.from(panel.querySelectorAll<HTMLElement>('[data-diplo-card]'));
  const minorHeading = panel.querySelector<HTMLElement>('[data-diplo-minor-heading="true"]');
  for (const btn of diploFilterButtons) {
    btn.addEventListener('click', () => {
      const selected = btn.dataset.diploFilter ?? 'all';
      for (const other of diploFilterButtons) {
        const pressed = other === btn;
        other.setAttribute('aria-pressed', String(pressed));
        other.style.background = pressed ? 'rgba(232,193,112,0.22)' : 'rgba(255,255,255,0.08)';
        other.style.borderColor = pressed ? 'rgba(232,193,112,0.55)' : 'rgba(255,255,255,0.18)';
        other.style.color = pressed ? '#f6d88b' : '#fff';
      }
      let visibleMinors = 0;
      for (const card of diploCards) {
        const show = selected === 'all'
          || (selected === 'war' && card.dataset.diploWar === 'true')
          || (selected === 'pending' && card.dataset.diploPending === 'true')
          || (selected === 'minor' && card.dataset.diploCard === 'minor');
        card.hidden = !show;
        if (show && card.dataset.diploCard === 'minor') visibleMinors += 1;
      }
      if (minorHeading) minorHeading.hidden = visibleMinors === 0;
    });
  }

  // Two-click in-panel confirm (no window.confirm on mobile, #554): the first
  // click arms the button; a second click within 3s actually breaks it.
  // Declared early so every panel teardown path cancels an armed timer (#1830).
  type BreakTreatyArmState =
    | { readonly kind: 'idle' }
    | {
        readonly kind: 'armed';
        readonly button: HTMLButtonElement;
        readonly timer: ReturnType<typeof setTimeout>;
        readonly wasConnected: boolean;
      };
  let breakTreatyArm: BreakTreatyArmState = { kind: 'idle' };
  const disarmBreakTreaty = (): void => {
    if (breakTreatyArm.kind !== 'armed') return;
    clearTimeout(breakTreatyArm.timer);
    const stillMounted = breakTreatyArm.wasConnected
      ? breakTreatyArm.button.isConnected
      : container.contains(breakTreatyArm.button);
    if (stillMounted) {
      breakTreatyArm.button.textContent = 'Break';
    }
    breakTreatyArm = { kind: 'idle' };
  };
  let panelClosed = false;
  const teardownPanel = (): void => {
    panelClosed = true;
    activeDiplomacyPanelCleanup.delete(panel);
    disarmBreakTreaty();
    panel.remove();
  };
  activeDiplomacyPanelCleanup.set(panel, teardownPanel);

  container.appendChild(panel);
  const wasConnectedAtMount = panel.isConnected;
  const isPanelActive = (): boolean =>
    !panelClosed && (wasConnectedAtMount ? panel.isConnected : container.contains(panel));
  const closeAndRun = (action: () => void): void => {
    if (!isPanelActive()) return;
    teardownPanel();
    action();
  };

  for (const row of civRows) {
    panel.querySelector(`[data-role="vassalage-${row.civIdx}"]`)?.append(createVassalageControls(state, row.civId, {
      ...callbacks,
      onAction: (target, action) => { closeAndRun(() => callbacks.onAction(target, action)); },
      onAcceptTreatyProposal: id => { closeAndRun(() => callbacks.onAcceptTreatyProposal?.(id)); },
      onDeclineTreatyProposal: id => { closeAndRun(() => callbacks.onDeclineTreatyProposal?.(id)); },
    }));
    panel.querySelector(`[data-role="tribute-${row.civIdx}"]`)?.append(createTributeControls(state, row.civId, {
      ...callbacks,
      onAction: (target, action) => { closeAndRun(() => callbacks.onAction(target, action)); },
      onAcceptTreatyProposal: id => { closeAndRun(() => callbacks.onAcceptTreatyProposal?.(id)); },
      onDeclineTreatyProposal: id => { closeAndRun(() => callbacks.onDeclineTreatyProposal?.(id)); },
    }));
    panel.querySelector(`[data-role="border-confrontation-${row.civIdx}"]`)?.append(createBorderConfrontationControls(state, row.civId, {
      ...callbacks,
      onDemandWithdrawal: target => { closeAndRun(() => callbacks.onDemandWithdrawal?.(target)); },
      onAcceptWithdrawalDemand: id => { closeAndRun(() => callbacks.onAcceptWithdrawalDemand?.(id)); },
      onRefuseWithdrawalDemand: id => { closeAndRun(() => callbacks.onRefuseWithdrawalDemand?.(id)); },
    }));
  }

  panel.querySelector('#diplo-close')?.addEventListener('click', () => {
    closeAndRun(() => callbacks.onClose());
  });

  panel.querySelectorAll('.diplo-action').forEach(btn => {
    btn.addEventListener('click', () => {
      const civId = (btn as HTMLElement).dataset.civId!;
      const action = (btn as HTMLElement).dataset.action! as DiplomaticAction;
      closeAndRun(() => callbacks.onAction(civId, action));
    });
  });

  panel.querySelectorAll('.diplo-accept-peace').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      closeAndRun(() => callbacks.onAcceptPeaceRequest?.(requestId));
    });
  });

  panel.querySelectorAll('.diplo-reject-peace').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      closeAndRun(() => callbacks.onRejectPeaceRequest?.(requestId));
    });
  });

  // #988
  panel.querySelectorAll('.diplo-open-war-goal').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isPanelActive()) return;
      disarmBreakTreaty();
      const civId = (btn as HTMLElement).dataset.civId!;
      openWarGoalPanel(container, state, civId, (kind, targetCityId) => {
        callbacks.onDeclareWarGoal?.(civId, kind, targetCityId);
      });
    });
  });

  panel.querySelectorAll('.diplo-open-settlement').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isPanelActive()) return;
      disarmBreakTreaty();
      const civId = (btn as HTMLElement).dataset.civId!;
      const warId = (btn as HTMLElement).dataset.warId;
      const onPropose = (terms: SettlementTerm[]) => callbacks.onProposeSettlement?.(civId, terms);
      // #991: the war conference is the real negotiation surface once a war
      // record exists; it embeds the same settlement builder. Falls back to
      // the plain builder directly if no record exists yet (defensive only --
      // every major-vs-major war gets one via addWarPair).
      if (warId) {
        openWarConferencePanel(container, state, civId, warId, onPropose);
        return;
      }
      openSettlementOfferPanel(container, state, civId, onPropose);
    });
  });

  panel.querySelectorAll('.diplo-accept-settlement').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      closeAndRun(() => callbacks.onAcceptSettlementOffer?.(requestId));
    });
  });

  panel.querySelectorAll('.diplo-reject-settlement').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      closeAndRun(() => callbacks.onRejectSettlementOffer?.(requestId));
    });
  });

  panel.querySelectorAll('.diplo-accept-treaty').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      closeAndRun(() => callbacks.onAcceptTreatyProposal?.(requestId));
    });
  });

  panel.querySelectorAll('.diplo-decline-treaty').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      closeAndRun(() => callbacks.onDeclineTreatyProposal?.(requestId));
    });
  });

  panel.querySelectorAll('.diplo-break-treaty').forEach(btn => {
    const button = btn as HTMLButtonElement;
    button.addEventListener('click', () => {
      if (!isPanelActive()) return;
      if (breakTreatyArm.kind === 'armed' && breakTreatyArm.button === button) {
        const civId = button.dataset.civId;
        const treatyType = button.dataset.treatyType as TreatyType | undefined;
        closeAndRun(() => {
          if (civId && treatyType) {
            callbacks.onBreakTreaty?.(civId, treatyType);
          }
        });
        return;
      }
      disarmBreakTreaty();
      button.textContent = 'Confirm?';
      const wasConnected = button.isConnected;
      const timer = setTimeout(() => {
        if (breakTreatyArm.kind !== 'armed' || breakTreatyArm.timer !== timer) return;
        disarmBreakTreaty();
      }, 3000);
      breakTreatyArm = { kind: 'armed', button, timer, wasConnected };
    });
  });

  panel.querySelectorAll('.diplo-send-aid').forEach(btn => {
    btn.addEventListener('click', () => {
      const crisisId = (btn as HTMLElement).dataset.crisisId!;
      closeAndRun(() => callbacks.onSendAid?.(crisisId));
    });
  });

  panel.querySelectorAll('.mc-gift').forEach(btn => {
    btn.addEventListener('click', () => {
      const mcId = (btn as HTMLElement).dataset.mcId!;
      closeAndRun(() => callbacks.onGiftGold?.(mcId));
    });
  });

  panel.querySelectorAll('.mc-war').forEach(btn => {
    btn.addEventListener('click', () => {
      const mcId = (btn as HTMLElement).dataset.mcId!;
      const atWar = (btn as HTMLElement).dataset.atWar === 'true';
      closeAndRun(() => callbacks.onMinorCivWarPeace?.(mcId, atWar));
    });
  });

  panel.querySelectorAll('.mc-festival').forEach(btn => {
    btn.addEventListener('click', () => {
      const mcId = (btn as HTMLElement).dataset.mcId!;
      closeAndRun(() => callbacks.onSponsorFestival?.(mcId));
    });
  });

  panel.querySelectorAll('.mc-reparations').forEach(btn => {
    btn.addEventListener('click', () => {
      const button = btn as HTMLButtonElement;
      if (button.disabled || !isPanelActive()) return;
      button.disabled = true;
      const mcId = button.dataset.mcId!;
      closeAndRun(() => callbacks.onMinorCivReparations?.(mcId));
    });
  });

  if (callbacks.focusMinorCivId) {
    Array.from(panel.querySelectorAll<HTMLElement>('[data-mc-row-id]'))
      .find(el => el.dataset.mcRowId === callbacks.focusMinorCivId)
      ?.scrollIntoView({ block: 'center' });
  }

  return panel;
}
