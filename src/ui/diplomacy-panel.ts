import { requireIndex } from '@/systems/record-entry';
import { createVassalageControls } from '@/ui/vassalage-controls';
import { escapeHtmlAttr, sanitizeHexColor } from '@/kernel/html-safety';
import { createTributeControls } from '@/ui/tribute-controls';
import { createBorderConfrontationControls } from '@/ui/border-confrontation-controls';
import type { DiplomaticAction, SettlementTerm, TreatyType } from '@/core/types/diplomacy';
import { getRelationship, isAtWar } from '@/systems/diplomacy-queries';
import { hasBorderTension } from '@/systems/border-tension';
import { hasExploredCoord } from '@/systems/discovery-system';
import { isVisible } from '@/systems/fog-of-war';
import { getPendingPeaceRequestForPair, getPendingTreatyProposalsFor, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/systems/diplomacy-requests';
import { getAvailableDiplomaticActions } from '@/systems/diplomacy-system';
import { getReabsorbQuote, getReunificationRate, REUNIFICATION_NEIGHBOUR_RADIUS, REUNIFICATION_OFFER_THRESHOLD } from '@/systems/breakaway-system';
import { isVassalBlocked } from '@/systems/diplomacy-vassal-rules';
import { getPendingSettlementOfferForPair } from '@/systems/settlement-system';
import { findActiveWarBetween } from '@/systems/war-history-system';
import { openWarGoalPanel } from '@/ui/war-goal-panel';
import { openSettlementOfferPanel } from '@/ui/settlement-offer-panel';
import { openWarConferencePanel } from '@/ui/war-conference-panel';
import { TREATY_LABELS, describeWarReason } from '@/ui/notification-routes/diplomacy-routes';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { hasDiscoveredMinorCiv } from '@/systems/discovery-system';
import { shouldListMajorCivForViewer } from '@/systems/viewer-intel';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import {
  getMinorCivEconomyPresentationForPlayer,
  getMinorCivPresentationForPlayer,
} from '@/systems/minor-civ-presentation';
import { getMinorCivLeaguePresentationForPlayer } from '@/systems/minor-civ-league-presentation';
import { createMinorCivLeagueDetails } from '@/ui/minor-civ-league-details';
import {
  formatQuestReward,
  getMinorCivChainPresentationForPlayer,
  getMinorCivQuestPresentationForPlayer,
} from '@/systems/quest-presentation';
import { getMinorCivRelationshipStatus } from '@/systems/quest-chain-system';
import { isMinorCivAtWar } from '@/systems/minor-civ-diplomacy';
import { hasAccessibleLuxury } from '@/systems/quest-objective-system';
import { minorCivReparationsCost } from '@/systems/minor-civ-actions';
import { createGameButton } from '@/ui/ui-kit';
import { getWorldPressurePresentationForViewer } from '@/systems/world-pressure-presentation';
import { canSendAid } from '@/systems/crisis-interaction-system';
import { hasKnownStrategicCapability } from '@/systems/strategic-arsenal-system';
import { createSlotIndex } from './dom-slot-index';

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
import { setSlotText } from '@/ui/dom-slot-index';

export type { DiplomacyPanelCallbacks };

export function createDiplomacyPanel(
  container: HTMLElement,
  state: GameState,
  callbacks: DiplomacyPanelCallbacks,
): HTMLElement {
  const panel = document.createElement('div');
  panel.id = 'diplomacy-panel';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(15,15,25,0.95);z-index:30;overflow-y:auto;padding:16px;padding-bottom:80px;';

  const playerCiv = requireIndex(state.civilizations, state.currentPlayer);
  const playerDiplomacy = playerCiv.diplomacy;
  // Anchor surface for the later interaction buttons (spec §Visibility) -- viewer-safe,
  // single read path, never state.activeCrises directly.
  const worldPressurePresentation = getWorldPressurePresentationForViewer(state, state.currentPlayer);

  // Religion summary (#591 MR4): the viewer's OWN religion only -- name, boon (or a
  // pending-choice note), and own/foreign follower counts. Text injected via textContent
  // below (XSS-safe) -- the template only carries the static shell + data-text hooks.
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
  const religionSummaryHtml = religionSummary ? `
    <div style="background:rgba(150,120,217,0.12);border:1px solid rgba(150,120,217,0.35);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:12px;">
      <div style="font-weight:bold;color:#b39ddb;margin-bottom:4px;" data-text="religion-name"></div>
      <div style="opacity:0.85;" data-text="religion-status"></div>
    </div>` : '';

  // Pre-compute all data to avoid iterating twice
  const civRows: CivRowData[] = [];
  let civIdx = 0;
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    if (civId === state.currentPlayer) continue;
    if (!getCivilizationLiveness(state, civId).living) continue;
    if (!shouldListMajorCivForViewer(state, state.currentPlayer, civId)) continue;

    const civDef = resolveCivDefinition(state, civ.civType ?? '');
    const relationship = getRelationship(playerDiplomacy, civId);
    const atWar = isAtWar(playerDiplomacy, civId);
    const pendingPeaceRequest = getPendingPeaceRequestForPair(state, state.currentPlayer, civId);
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
    const pendingSettlementOffer = getPendingSettlementOfferForPair(state, state.currentPlayer, civId);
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
  const mcEntries = Object.entries(state.minorCivs ?? {}).filter(([, mc]) => !mc.isDestroyed);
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

  // Build structural HTML with only hardcoded strings, escaped attributes/colors, and data-text placeholders
  let civRowsHtml = '';
  for (const row of civRows) {
    const safeCivId = escapeHtmlAttr(row.civId);
    const safeCivColor = sanitizeHexColor(row.color);
    let treatiesHtml = '';
    if (row.treaties.length > 0) {
      treatiesHtml = '<div style="margin-bottom:8px;display:flex;flex-wrap:wrap;gap:4px;">';
      row.treaties.forEach((t, tIdx) => {
        const turnsPlaceholder = t.turns > 0
          ? ` (<span data-text="treaty-turns-${row.civIdx}-${tIdx}"></span> turns)`
          : '';
        const safeTreatyType = escapeHtmlAttr(t.type);
        treatiesHtml += `
          <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(232,193,112,0.2);border-radius:4px;padding:2px 4px 2px 8px;font-size:10px;">
            <span><span data-text="treaty-label-${row.civIdx}-${tIdx}"></span>${turnsPlaceholder}</span>
            <button class="diplo-break-treaty" data-civ-id="${safeCivId}" data-treaty-type="${safeTreatyType}" style="padding:2px 6px;background:rgba(217,74,74,0.25);border:1px solid #d94a4a;border-radius:4px;color:white;cursor:pointer;font-size:9px;">Break</button>
          </span>`;
      });
      treatiesHtml += '</div>';
    }

    let treatyProposalsHtml = '';
    row.incomingTreatyProposals.forEach((proposal, pIdx) => {
      const safeProposalId = escapeHtmlAttr(proposal.id);
      treatyProposalsHtml += `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;background:rgba(232,193,112,0.12);border-radius:6px;padding:6px 8px;">
          <span style="font-size:11px;flex:1;">Proposes: <strong data-text="treaty-proposal-label-${row.civIdx}-${pIdx}"></strong> <span data-text="treaty-proposal-expiry-${row.civIdx}-${pIdx}"></span></span>
          <button class="diplo-accept-treaty" data-request-id="${safeProposalId}" data-action="accept-treaty-proposal" style="padding:5px 10px;background:rgba(74,155,74,0.3);border:1px solid #4a9b4a;border-radius:6px;color:white;cursor:pointer;font-size:11px;">Accept</button>
          <button class="diplo-decline-treaty" data-request-id="${safeProposalId}" data-action="decline-treaty-proposal" style="padding:5px 10px;background:rgba(217,148,74,0.25);border:1px solid #d9944a;border-radius:6px;color:white;cursor:pointer;font-size:11px;">Decline</button>
        </div>`;
    });

    const borderTensionHtml = row.borderTensionText
      ? `<div style="font-size:11px;color:#e8c170;margin-bottom:8px;" data-text="border-tension-${row.civIdx}"></div>`
      : '';
    const warSinceHtml = row.warSinceText
      ? `<div style="font-size:11px;color:#d94a4a;margin-bottom:8px;" data-text="war-since-${row.civIdx}"></div>`
      : '';

    const reunificationHtml = row.reunificationText
      ? `<div style="font-size:11px;color:#9ecbff;margin-bottom:8px;" data-text="reunification-${row.civIdx}"></div>`
      : '';

    const formerCityStateHtml = row.formerCityStateText
      ? `<div style="font-size:11px;opacity:0.7;margin-bottom:8px;" data-text="former-city-state-${row.civIdx}"></div>`
      : '';

    const worldPressureHtml = row.worldPressureStatusText
      ? `<div style="font-size:11px;color:#e88;margin-bottom:8px;" data-text="world-pressure-${row.civIdx}"></div>`
      : '';

    // #526 MR7 Task 7.1: exploit_weakness intel detail line, immediately below the base
    // status line -- only present at all when the viewer has diplomatic-networks.
    const worldPressureDetailHtml = row.worldPressureDetailText
      ? `<div style="font-size:10px;opacity:0.75;margin-bottom:8px;" data-text="world-pressure-detail-${row.civIdx}"></div>`
      : '';

    const sendAidHtml = row.sendAidCrisisId
      ? `<div style="margin-bottom:8px;">
          <div style="font-size:10px;opacity:0.75;margin-bottom:4px;" data-text="send-aid-help-${row.civIdx}"></div>
          <div data-role="send-aid-${row.civIdx}"></div>
        </div>`
      : '';

    const strategicCautionNoteHtml = row.strategicCautionNoteText
      ? `<div style="font-size:11px;color:#e8c170;margin-bottom:8px;" data-text="strategic-caution-${row.civIdx}"></div>`
      : '';

    // #989
    const rivalryHtml = row.rivalryText
      ? `<div style="font-size:11px;color:#d97757;margin-bottom:8px;" data-text="rivalry-${row.civIdx}"></div>`
      : '';

    // #988
    const warGoalStatusHtml = row.warGoalStatusText
      ? `<div style="font-size:11px;color:#e8c170;margin-bottom:8px;" data-text="war-goal-status-${row.civIdx}"></div>`
      : '';
    const safeSettlementOfferId = row.settlementOfferId ? escapeHtmlAttr(row.settlementOfferId) : '';
    const settlementOfferHtml = row.settlementOfferState === 'incoming' && row.settlementOfferId
      ? `<div style="margin-bottom:8px;background:rgba(232,193,112,0.12);border-radius:6px;padding:6px 8px;">
          <div style="font-size:11px;margin-bottom:6px;">Settlement proposed: <span data-text="settlement-offer-summary-${row.civIdx}"></span></div>
          <button type="button" class="diplo-accept-settlement" data-request-id="${safeSettlementOfferId}" style="min-height:44px;padding:6px 12px;background:rgba(74,155,74,0.3);border:1px solid #4a9b4a;border-radius:6px;color:white;cursor:pointer;font-size:11px;">Accept</button>
          <button type="button" class="diplo-reject-settlement" data-request-id="${safeSettlementOfferId}" style="min-height:44px;padding:6px 12px;background:rgba(217,148,74,0.25);border:1px solid #d9944a;border-radius:6px;color:white;cursor:pointer;font-size:11px;">Reject</button>
        </div>`
      : row.settlementOfferState === 'outgoing'
        ? '<div style="margin-bottom:8px;"><span style="display:inline-block;padding:6px 12px;background:rgba(232,193,112,0.2);border:1px solid rgba(232,193,112,0.5);border-radius:6px;color:#e8c170;font-size:11px;">Settlement Offered</span></div>'
        : '';

    let actionsHtml = '<div style="display:flex;flex-wrap:wrap;gap:6px;">';
    if (row.peaceRequestState === 'incoming' && row.peaceRequestId) {
      const safePeaceRequestId = escapeHtmlAttr(row.peaceRequestId);
      actionsHtml += `<button type="button" class="diplo-accept-peace" data-request-id="${safePeaceRequestId}" data-action="accept-peace-request" style="min-height:44px;padding:6px 12px;background:rgba(74,155,74,0.3);border:1px solid #4a9b4a;border-radius:6px;color:white;cursor:pointer;font-size:11px;">Accept Peace</button>`;
      actionsHtml += `<button type="button" class="diplo-reject-peace" data-request-id="${safePeaceRequestId}" data-action="reject-peace-request" style="min-height:44px;padding:6px 12px;background:rgba(217,148,74,0.25);border:1px solid #d9944a;border-radius:6px;color:white;cursor:pointer;font-size:11px;">Reject Peace</button>`;
    } else if (row.peaceRequestState === 'outgoing') {
      actionsHtml += '<span data-role="peace-requested-pill" style="display:inline-block;padding:6px 12px;background:rgba(232,193,112,0.2);border:1px solid rgba(232,193,112,0.5);border-radius:6px;color:#e8c170;font-size:11px;">Peace Requested</span>';
    }
    row.actions.forEach((a, aIdx) => {
      const btnColor = a.isHostile ? 'rgba(217,74,74,0.3)' : 'rgba(255,255,255,0.1)';
      const borderColor = a.isHostile ? '#d94a4a' : 'rgba(255,255,255,0.2)';
      const safeAction = escapeHtmlAttr(a.action);
      actionsHtml += `<button type="button" class="diplo-action" data-civ-id="${safeCivId}" data-action="${safeAction}" style="min-height:44px;padding:6px 12px;background:${btnColor};border:1px solid ${borderColor};border-radius:6px;color:white;cursor:pointer;font-size:11px;text-transform:capitalize;" data-text="action-label-${row.civIdx}-${aIdx}"></button>`;
    });
    // #988
    if (row.canDeclareWarGoal) {
      actionsHtml += `<button type="button" class="diplo-open-war-goal" data-civ-id="${safeCivId}" style="min-height:44px;padding:6px 12px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:white;cursor:pointer;font-size:11px;">Declare War Goal</button>`;
    }
    if (row.canProposeSettlement) {
      const label = row.activeWarId ? 'War Conference' : 'Propose Settlement';
      const safeWarId = escapeHtmlAttr(row.activeWarId ?? '');
      actionsHtml += `<button type="button" class="diplo-open-settlement" data-civ-id="${safeCivId}" data-war-id="${safeWarId}" style="min-height:44px;padding:6px 12px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:white;cursor:pointer;font-size:11px;">${label}</button>`;
    }
    actionsHtml += '</div>';

    const hasPending = row.peaceRequestState === 'incoming'
      || row.settlementOfferState === 'incoming'
      || row.incomingTreatyProposals.length > 0;
    civRowsHtml += `
      <div data-diplo-card="major" data-diplo-war="${row.atWar}" data-diplo-pending="${hasPending}" style="background:rgba(255,255,255,0.08);border-radius:10px;padding:14px;margin-bottom:12px;">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;">
          <div style="width:24px;height:24px;border-radius:50%;background:${safeCivColor};"></div>
          <div>
            <div style="font-weight:bold;font-size:14px;" data-text="civ-name-${row.civIdx}"></div>
            <div style="font-size:11px;opacity:0.6;"><span data-text="civ-bonus-${row.civIdx}"></span> · <span data-text="civ-status-${row.civIdx}"></span></div>
            ${warSinceHtml}
            ${borderTensionHtml}
            ${reunificationHtml}
            ${formerCityStateHtml}
            ${worldPressureHtml}
            ${worldPressureDetailHtml}
            ${strategicCautionNoteHtml}
            ${rivalryHtml}
            ${warGoalStatusHtml}
            ${treatyProposalsHtml}
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
          <span style="font-size:11px;opacity:0.5;min-width:30px;" data-text="civ-rel-${row.civIdx}"></span>
          <div style="flex:1;background:rgba(0,0,0,0.3);border-radius:4px;height:8px;">
            <div style="background:${row.barColor};border-radius:4px;height:8px;width:${row.barWidth}%;"></div>
          </div>
        </div>
        ${sendAidHtml}
        ${treatiesHtml}
        <div data-role="vassalage-${row.civIdx}"></div>
        <div data-role="tribute-${row.civIdx}"></div>
        <div data-role="border-confrontation-${row.civIdx}"></div>
        ${settlementOfferHtml}
        ${actionsHtml}
      </div>
    `;
  }

  let minorCivsHtml = '';
  if (minorCivRows.length > 0) {
    minorCivsHtml = `<h3 data-diplo-minor-heading="true" style="font-size:15px;color:#e8c170;margin:20px 0 10px;">City-States</h3>`;
    for (const row of minorCivRows) {
      const isFocused = row.mcId === callbacks.focusMinorCivId;
      const focusStyle = isFocused ? 'outline:2px solid #e8c170;' : '';
      const safeMcId = escapeHtmlAttr(row.mcId);
      const safeDefColor = sanitizeHexColor(row.defColor);
      minorCivsHtml += `<div data-diplo-card="minor" data-diplo-war="${row.atWar}" data-diplo-pending="false" data-mc-row-id="${safeMcId}" style="background:rgba(255,255,255,0.05);border-radius:8px;padding:10px;margin-bottom:8px;${focusStyle}">`;
      minorCivsHtml += `<div style="display:flex;justify-content:space-between;align-items:center;">`;
      minorCivsHtml += `<span style="font-size:13px;">${row.archIcon} <strong style="color:${safeDefColor};" data-text="mc-name-${row.mcIdx}"></strong></span>`;
      minorCivsHtml += `<span style="font-size:12px;color:${row.statusColor};" data-text="mc-status-${row.mcIdx}"></span>`;
      minorCivsHtml += `</div>`;
      if (row.questDescription !== null) {
        minorCivsHtml += `<div style="font-size:11px;opacity:0.7;margin-top:4px;">Quest: <span data-text="mc-quest-${row.mcIdx}"></span></div>`;
      }
      if (row.regionalGrievanceText !== null) {
        minorCivsHtml += `<div style="font-size:11px;color:#e8c170;margin-top:4px;" data-text="mc-grievance-${row.mcIdx}"></div>`;
      }
      if (row.economyHintText !== null) {
        minorCivsHtml += `<div style="font-size:11px;opacity:0.65;margin-top:4px;" data-text="mc-economy-hint-${row.mcIdx}"></div>`;
      }
      if (row.compactText !== null) {
        minorCivsHtml += `<div style="font-size:11px;opacity:0.75;margin-top:4px;" data-text="mc-compact-${row.mcIdx}"></div>`;
        minorCivsHtml += `<div data-role="mc-compact-details-${row.mcIdx}"></div>`;
      }
      if (row.festivalDisabledReason) {
        minorCivsHtml += `<div style="font-size:10px;color:#e8c170;margin-top:5px;" data-text="mc-festival-reason-${row.mcIdx}"></div>`;
      }
      if (row.reparationsDisabledReason) {
        minorCivsHtml += `<div style="font-size:10px;color:#e8c170;margin-top:5px;" data-text="mc-reparations-reason-${row.mcIdx}"></div>`;
      }
      minorCivsHtml += `<div data-role="mc-actions-${row.mcIdx}" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;"></div>`;
      minorCivsHtml += `</div>`;
    }
  }

  const totalVisibleFactions = civRows.length + minorCivRows.length;
  const warCount = civRows.filter(r => r.atWar).length + minorCivRows.filter(r => r.atWar).length;
  const pendingCount = civRows.filter(
    r => r.peaceRequestState === 'incoming' || r.settlementOfferState === 'incoming' || r.incomingTreatyProposals.length > 0,
  ).length;
  const filterBtnBase = 'min-height:44px;padding:6px 12px;border-radius:6px;font:inherit;font-size:12px;cursor:pointer;';
  const filterBtnActive = `${filterBtnBase}border:1px solid rgba(232,193,112,0.55);background:rgba(232,193,112,0.22);color:#f6d88b;`;
  const filterBtnIdle = `${filterBtnBase}border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:#fff;`;
  const filtersHtml = totalVisibleFactions > 1 && (warCount > 0 || pendingCount > 0 || minorCivRows.length > 0)
    ? `<div data-diplo-filters="true" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px;">
        <button type="button" data-diplo-filter="all" aria-pressed="true" style="${filterBtnActive}">All (${totalVisibleFactions})</button>
        ${warCount > 0 ? `<button type="button" data-diplo-filter="war" aria-pressed="false" style="${filterBtnIdle}">At War (${warCount})</button>` : ''}
        ${pendingCount > 0 ? `<button type="button" data-diplo-filter="pending" aria-pressed="false" style="${filterBtnIdle}">Pending (${pendingCount})</button>` : ''}
        ${minorCivRows.length > 0 ? `<button type="button" data-diplo-filter="minor" aria-pressed="false" style="${filterBtnIdle}">City-States (${minorCivRows.length})</button>` : ''}
      </div>`
    : '';

  const html = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
      <h2 style="font-size:18px;color:#e8c170;margin:0;">Diplomacy</h2>
      <button type="button" id="diplo-close" aria-label="Close diplomacy" style="min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;background:none;cursor:pointer;font-size:24px;">✕</button>
    </div>
    ${filtersHtml}
    ${religionSummaryHtml}
    ${civRowsHtml}
    ${minorCivsHtml}
  `;

  panel.innerHTML = html;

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

  // Inject all dynamic text via textContent (XSS-safe), found through one index rather than a DOM walk per row
  const slot = createSlotIndex(panel);

  if (religionSummary) {
    setSlotText(slot, 'religion-name', religionSummary.nameLine);
    setSlotText(slot, 'religion-status', religionSummary.statusLine);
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
  const teardownPanel = (): void => {
    disarmBreakTreaty();
    panel.remove();
  };

  for (const row of civRows) {
    panel.querySelector(`[data-role="vassalage-${row.civIdx}"]`)?.append(createVassalageControls(state, row.civId, {
      ...callbacks,
      onAction: (target, action) => { teardownPanel(); callbacks.onAction(target, action); },
      onAcceptTreatyProposal: id => { teardownPanel(); callbacks.onAcceptTreatyProposal?.(id); },
      onDeclineTreatyProposal: id => { teardownPanel(); callbacks.onDeclineTreatyProposal?.(id); },
    }));
    panel.querySelector(`[data-role="tribute-${row.civIdx}"]`)?.append(createTributeControls(state, row.civId, {
      ...callbacks,
      onAction: (target, action) => { teardownPanel(); callbacks.onAction(target, action); },
      onAcceptTreatyProposal: id => { teardownPanel(); callbacks.onAcceptTreatyProposal?.(id); },
      onDeclineTreatyProposal: id => { teardownPanel(); callbacks.onDeclineTreatyProposal?.(id); },
    }));
    panel.querySelector(`[data-role="border-confrontation-${row.civIdx}"]`)?.append(createBorderConfrontationControls(state, row.civId, {
      ...callbacks,
      onDemandWithdrawal: target => { teardownPanel(); callbacks.onDemandWithdrawal?.(target); },
      onAcceptWithdrawalDemand: id => { teardownPanel(); callbacks.onAcceptWithdrawalDemand?.(id); },
      onRefuseWithdrawalDemand: id => { teardownPanel(); callbacks.onRefuseWithdrawalDemand?.(id); },
    }));
    setSlotText(slot, `civ-name-${row.civIdx}`, row.name);
    setSlotText(slot, `civ-bonus-${row.civIdx}`, row.bonusName);
    setSlotText(slot, `civ-status-${row.civIdx}`, row.statusText);
    setSlotText(slot, `civ-rel-${row.civIdx}`, String(row.relationship));
    row.treaties.forEach((t, tIdx) => {
      setSlotText(slot, `treaty-label-${row.civIdx}-${tIdx}`, t.label);
      if (t.turns > 0) {
        setSlotText(slot, `treaty-turns-${row.civIdx}-${tIdx}`, String(t.turns));
      }
    });
    row.actions.forEach((a, aIdx) => {
      setSlotText(slot, `action-label-${row.civIdx}-${aIdx}`, a.label ?? a.action.replace(/_/g, ' '));
    });
    if (row.warSinceText) {
      setSlotText(slot, `war-since-${row.civIdx}`, row.warSinceText);
    }
    if (row.borderTensionText) {
      setSlotText(slot, `border-tension-${row.civIdx}`, row.borderTensionText);
    }
    if (row.reunificationText) {
      setSlotText(slot, `reunification-${row.civIdx}`, row.reunificationText);
    }
    if (row.formerCityStateText) {
      setSlotText(slot, `former-city-state-${row.civIdx}`, row.formerCityStateText);
    }
    if (row.worldPressureStatusText) {
      setSlotText(slot, `world-pressure-${row.civIdx}`, row.worldPressureStatusText);
    }
    if (row.worldPressureDetailText) {
      setSlotText(slot, `world-pressure-detail-${row.civIdx}`, row.worldPressureDetailText);
    }
    if (row.strategicCautionNoteText) {
      setSlotText(slot, `strategic-caution-${row.civIdx}`, row.strategicCautionNoteText);
    }
    if (row.rivalryText) {
      setSlotText(slot, `rivalry-${row.civIdx}`, row.rivalryText);
    }
    if (row.warGoalStatusText) {
      setSlotText(slot, `war-goal-status-${row.civIdx}`, row.warGoalStatusText);
    }
    if (row.settlementOfferSummaryText) {
      setSlotText(slot, `settlement-offer-summary-${row.civIdx}`, row.settlementOfferSummaryText);
    }
    if (row.sendAidCrisisId) {
      setSlotText(slot, `send-aid-help-${row.civIdx}`, row.sendAidHelpText ?? '');
      const aidSlot = panel.querySelector<HTMLElement>(`[data-role="send-aid-${row.civIdx}"]`);
      if (aidSlot) {
        const button = createGameButton(row.sendAidLabel ?? 'Send Aid', 'secondary', { disabled: row.sendAidDisabled });
        button.className = 'diplo-send-aid';
        button.dataset.crisisId = row.sendAidCrisisId;
        if (row.sendAidDisabledReason) button.title = row.sendAidDisabledReason;
        aidSlot.appendChild(button);
      }
    }
    row.incomingTreatyProposals.forEach((proposal, pIdx) => {
      setSlotText(slot, `treaty-proposal-label-${row.civIdx}-${pIdx}`, proposal.label);
      setSlotText(slot, `treaty-proposal-expiry-${row.civIdx}-${pIdx}`, `(expires in ${proposal.expiresInTurns} turns)`);
    });
  }

  for (const row of minorCivRows) {
    setSlotText(slot, `mc-name-${row.mcIdx}`, row.defName);
    setSlotText(slot, `mc-status-${row.mcIdx}`, row.statusText);
    if (row.questDescription !== null) {
      setSlotText(slot, `mc-quest-${row.mcIdx}`, row.questDescription);
    }
    if (row.regionalGrievanceText !== null) {
      setSlotText(slot, `mc-grievance-${row.mcIdx}`, row.regionalGrievanceText);
    }
    if (row.economyHintText !== null) {
      setSlotText(slot, `mc-economy-hint-${row.mcIdx}`, row.economyHintText);
    }
    if (row.compactText !== null) {
      setSlotText(slot, `mc-compact-${row.mcIdx}`, row.compactText);
      const compactDetails = panel.querySelector<HTMLElement>(`[data-role="mc-compact-details-${row.mcIdx}"]`);
      if (compactDetails && row.compactPresentation) {
        compactDetails.append(createMinorCivLeagueDetails(row.compactPresentation));
      }
    }
    if (row.festivalDisabledReason) setSlotText(slot, `mc-festival-reason-${row.mcIdx}`, row.festivalDisabledReason);
    if (row.reparationsDisabledReason) setSlotText(slot, `mc-reparations-reason-${row.mcIdx}`, row.reparationsDisabledReason);
    const actions = panel.querySelector<HTMLElement>(`[data-role="mc-actions-${row.mcIdx}"]`);
    if (actions) {
      const gift = createGameButton(row.giftLabel, 'secondary', { disabled: row.atWar });
      gift.className = 'mc-gift';
      gift.dataset.mcId = row.mcId;
      actions.appendChild(gift);
      if (row.festivalLabel) {
        const festival = createGameButton(row.festivalLabel, 'primary', { disabled: row.atWar || Boolean(row.festivalDisabledReason) });
        festival.className = 'mc-festival';
        festival.dataset.mcId = row.mcId;
        festival.dataset.action = 'sponsor-festival';
        actions.appendChild(festival);
      }
      if (row.reparationsLabel) {
        const reparations = createGameButton(row.reparationsLabel, 'secondary', { disabled: Boolean(row.reparationsDisabledReason) });
        reparations.className = 'mc-reparations';
        reparations.dataset.mcId = row.mcId;
        reparations.dataset.action = 'pay-reparations';
        actions.appendChild(reparations);
      }
      const war = createGameButton(row.atWar ? 'Make Peace' : 'Declare War', row.atWar ? 'secondary' : 'danger', { disabled: Boolean(playerDiplomacy.vassalage.overlord) });
      war.className = 'mc-war';
      war.dataset.mcId = row.mcId;
      war.dataset.atWar = String(row.atWar);
      actions.appendChild(war);
      if (row.compactWarHelp) {
        const help = document.createElement('p');
        help.textContent = row.compactWarHelp;
        help.style.cssText = 'margin:4px 0 0;font-size:10px;line-height:1.35;opacity:0.78;';
        actions.appendChild(help);
      }
    }
  }

  container.appendChild(panel);

  panel.querySelector('#diplo-close')?.addEventListener('click', () => {
    teardownPanel();
    callbacks.onClose();
  });

  panel.querySelectorAll('.diplo-action').forEach(btn => {
    btn.addEventListener('click', () => {
      const civId = (btn as HTMLElement).dataset.civId!;
      const action = (btn as HTMLElement).dataset.action! as DiplomaticAction;
      teardownPanel();
      callbacks.onAction(civId, action);
    });
  });

  panel.querySelectorAll('.diplo-accept-peace').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      teardownPanel();
      callbacks.onAcceptPeaceRequest?.(requestId);
    });
  });

  panel.querySelectorAll('.diplo-reject-peace').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      teardownPanel();
      callbacks.onRejectPeaceRequest?.(requestId);
    });
  });

  // #988
  panel.querySelectorAll('.diplo-open-war-goal').forEach(btn => {
    btn.addEventListener('click', () => {
      const civId = (btn as HTMLElement).dataset.civId!;
      openWarGoalPanel(container, state, civId, (kind, targetCityId) => {
        callbacks.onDeclareWarGoal?.(civId, kind, targetCityId);
      });
    });
  });

  panel.querySelectorAll('.diplo-open-settlement').forEach(btn => {
    btn.addEventListener('click', () => {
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
      teardownPanel();
      callbacks.onAcceptSettlementOffer?.(requestId);
    });
  });

  panel.querySelectorAll('.diplo-reject-settlement').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      teardownPanel();
      callbacks.onRejectSettlementOffer?.(requestId);
    });
  });

  panel.querySelectorAll('.diplo-accept-treaty').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      teardownPanel();
      callbacks.onAcceptTreatyProposal?.(requestId);
    });
  });

  panel.querySelectorAll('.diplo-decline-treaty').forEach(btn => {
    btn.addEventListener('click', () => {
      const requestId = (btn as HTMLElement).dataset.requestId!;
      teardownPanel();
      callbacks.onDeclineTreatyProposal?.(requestId);
    });
  });

  panel.querySelectorAll('.diplo-break-treaty').forEach(btn => {
    const button = btn as HTMLButtonElement;
    button.addEventListener('click', () => {
      if (breakTreatyArm.kind === 'armed' && breakTreatyArm.button === button) {
        const civId = button.dataset.civId;
        const treatyType = button.dataset.treatyType as TreatyType | undefined;
        teardownPanel();
        if (civId && treatyType) {
          callbacks.onBreakTreaty?.(civId, treatyType);
        }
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
      teardownPanel();
      callbacks.onSendAid?.(crisisId);
    });
  });

  panel.querySelectorAll('.mc-gift').forEach(btn => {
    btn.addEventListener('click', () => {
      const mcId = (btn as HTMLElement).dataset.mcId!;
      teardownPanel();
      callbacks.onGiftGold?.(mcId);
    });
  });

  panel.querySelectorAll('.mc-war').forEach(btn => {
    btn.addEventListener('click', () => {
      const mcId = (btn as HTMLElement).dataset.mcId!;
      const atWar = (btn as HTMLElement).dataset.atWar === 'true';
      teardownPanel();
      callbacks.onMinorCivWarPeace?.(mcId, atWar);
    });
  });

  panel.querySelectorAll('.mc-festival').forEach(btn => {
    btn.addEventListener('click', () => {
      const mcId = (btn as HTMLElement).dataset.mcId!;
      teardownPanel();
      callbacks.onSponsorFestival?.(mcId);
    });
  });

  panel.querySelectorAll('.mc-reparations').forEach(btn => {
    btn.addEventListener('click', () => {
      const button = btn as HTMLButtonElement;
      if (button.disabled) return;
      button.disabled = true;
      const mcId = button.dataset.mcId!;
      teardownPanel();
      callbacks.onMinorCivReparations?.(mcId);
    });
  });

  if (callbacks.focusMinorCivId) {
    Array.from(panel.querySelectorAll<HTMLElement>('[data-mc-row-id]'))
      .find(el => el.dataset.mcRowId === callbacks.focusMinorCivId)
      ?.scrollIntoView({ block: 'center' });
  }

  return panel;
}
