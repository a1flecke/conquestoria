/**
 * #988: build and send a negotiated peace settlement. Sending an empty term
 * list is a legal, unconditional white-peace offer (the plain "Make Peace"
 * button on the main diplomacy panel still exists for that immediate case;
 * this panel is for a negotiated settlement with terms). Only ever lists
 * cities the viewer has actually discovered (`hasDiscoveredCity`) -- the set
 * of offerable terms is itself information, per #988's viewer-safety rule.
 */
import type { GameState } from '@/core/types';
import type { SettlementTerm } from '@/core/types/diplomacy';
import { getPendingWarResolutionRequestForPair } from '@/systems/diplomacy-requests';
import { hasDiscoveredCity } from '@/domain/visibility';
import { markModal } from '@/adapters/ui/modal-contract';
import { createGameButton } from '@/adapters/ui/ui-kit';

const REPARATIONS_STEP = 25;
const REPARATIONS_MAX = 500;

export function openSettlementOfferPanel(
  container: HTMLElement,
  state: GameState,
  opponentCivId: string,
  onPropose: (terms: SettlementTerm[]) => void,
): void {
  container.querySelector('#settlement-offer-panel')?.remove();
  document.getElementById('settlement-offer-panel')?.remove();

  const viewerId = state.currentPlayer;
  const opponent = state.civilizations[opponentCivId];
  if (!opponent) return;
  const waitingForAnswer = opponent.isHuman
    && Boolean(getPendingWarResolutionRequestForPair(state, viewerId, opponentCivId));

  const panel = document.createElement('div');
  panel.id = 'settlement-offer-panel';
  panel.style.cssText = 'position:absolute;bottom:0;left:0;right:0;z-index:50;background:#171923;border-top:1px solid rgba(255,255,255,0.15);padding:16px;max-height:70vh;overflow-y:auto;';

  type PanelDecisionState = 'active' | 'resolved';
  let decisionState: PanelDecisionState = 'active';
  let wasConnectedAtMount = false;
  const isPanelActive = (): boolean =>
    decisionState === 'active' && (wasConnectedAtMount ? panel.isConnected : container.contains(panel));
  const dismiss = (): boolean => {
    if (!isPanelActive()) return false;
    decisionState = 'resolved';
    panel.remove();
    return true;
  };

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;';
  const title = document.createElement('h3');
  title.id = 'settlement-offer-panel-title';
  title.style.cssText = 'font-size:15px;color:#e8c170;margin:0;';
  title.textContent = `Negotiate Peace with ${opponent.name}`;
  panel.setAttribute('aria-labelledby', title.id);
  const closeBtn = createGameButton('✕', 'ghost');
  closeBtn.setAttribute('aria-label', 'Close settlement offer');
  header.appendChild(title);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:11px;opacity:0.65;margin-bottom:12px;';
  hint.textContent = waitingForAnswer
    ? 'A peace request or settlement offer is already awaiting an answer.'
    : 'Check the terms you want to demand, then send. Sending with nothing checked offers unconditional (white) peace.';
  panel.appendChild(hint);

  const pendingTerms: SettlementTerm[] = [];
  const summaryLine = document.createElement('div');
  summaryLine.dataset.settlementSummary = 'true';
  summaryLine.setAttribute('aria-live', 'polite');
  summaryLine.style.cssText = 'font-size:12px;color:#e8c170;margin-top:12px;';

  function updateSummary(): void {
    if (pendingTerms.length === 0) {
      summaryLine.textContent = 'Offer summary: Unconditional white peace';
    } else {
      summaryLine.textContent = `Offer summary: ${pendingTerms.length} ${pendingTerms.length === 1 ? 'term' : 'terms'} selected`;
    }
  }
  updateSummary();

  function addCheckbox(label: string, onToggle: (checked: boolean) => void): void {
    const row = document.createElement('label');
    row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 4px;min-height:44px;cursor:pointer;';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.style.cssText = 'width:20px;height:20px;accent-color:#e8c170;flex-shrink:0;';
    checkbox.addEventListener('change', () => {
      if (!isPanelActive()) return;
      onToggle(checkbox.checked);
      updateSummary();
    });
    const text = document.createElement('span');
    text.style.cssText = 'font-size:13px;';
    text.textContent = label;
    row.appendChild(checkbox);
    row.appendChild(text);
    panel.appendChild(row);
  }

  // Demand city cession -- only cities the viewer has actually discovered.
  const demandableCities = Object.values(state.cities)
    .filter(city => city.owner === opponentCivId && hasDiscoveredCity(state, viewerId, city.id));
  if (demandableCities.length > 0) {
    const sectionHeader = document.createElement('div');
    sectionHeader.textContent = 'Demand City Cession';
    sectionHeader.style.cssText = 'font-size:11px;text-transform:uppercase;opacity:0.5;padding:8px 0 4px;letter-spacing:0.05em;';
    panel.appendChild(sectionHeader);
    for (const city of demandableCities) {
      addCheckbox(city.name, checked => {
        const idx = pendingTerms.findIndex(t => t.kind === 'transfer_city' && t.cityId === city.id);
        if (checked) {
          if (idx < 0) {
            pendingTerms.push({ kind: 'transfer_city', cityId: city.id, fromCivId: opponentCivId, toCivId: viewerId });
          }
        } else if (idx >= 0) {
          pendingTerms.splice(idx, 1);
        }
      });
    }
  }

  // Demand reparations -- an amount the viewer picks; if the opponent
  // cannot actually afford it, the whole offer is legally rejected at
  // acceptance time like any other illegal term (no gold-visibility leak).
  const reparationsSection = document.createElement('div');
  reparationsSection.style.cssText = 'font-size:11px;text-transform:uppercase;opacity:0.5;padding:8px 0 4px;letter-spacing:0.05em;';
  reparationsSection.textContent = 'Demand Reparations';
  panel.appendChild(reparationsSection);
  const reparationsAmount = document.createElement('input');
  reparationsAmount.type = 'range';
  reparationsAmount.min = String(REPARATIONS_STEP);
  reparationsAmount.max = String(REPARATIONS_MAX);
  reparationsAmount.step = String(REPARATIONS_STEP);
  reparationsAmount.value = String(REPARATIONS_STEP);
  reparationsAmount.setAttribute('aria-label', 'Gold reparations amount');
  reparationsAmount.style.cssText = 'width:160px;min-height:44px;vertical-align:middle;accent-color:#e8c170;';
  const reparationsLabel = document.createElement('span');
  reparationsLabel.style.cssText = 'font-size:12px;margin-left:8px;';
  reparationsLabel.textContent = `${REPARATIONS_STEP} gold`;
  reparationsAmount.addEventListener('input', () => {
    if (!isPanelActive()) return;
    reparationsLabel.textContent = `${reparationsAmount.value} gold`;
    const idx = pendingTerms.findIndex(t => t.kind === 'reparations');
    if (idx >= 0) {
      pendingTerms[idx] = { kind: 'reparations', fromCivId: opponentCivId, toCivId: viewerId, goldAmount: Number(reparationsAmount.value) };
    }
  });
  addCheckbox('Demand gold reparations', checked => {
    const idx = pendingTerms.findIndex(t => t.kind === 'reparations');
    if (checked) {
      const term: SettlementTerm = { kind: 'reparations', fromCivId: opponentCivId, toCivId: viewerId, goldAmount: Number(reparationsAmount.value) };
      if (idx >= 0) pendingTerms[idx] = term;
      else pendingTerms.push(term);
    } else if (idx >= 0) {
      pendingTerms.splice(idx, 1);
    }
  });
  const reparationsRow = document.createElement('div');
  reparationsRow.style.cssText = 'padding:0 4px 8px 32px;';
  reparationsRow.appendChild(reparationsAmount);
  reparationsRow.appendChild(reparationsLabel);
  panel.appendChild(reparationsRow);

  // Force vassalage -- only offered when the opponent is not already anyone's
  // vassal (public diplomatic knowledge); final eligibility is still
  // re-validated for real at acceptance time.
  if (!opponent.diplomacy.vassalage.overlord) {
    const vassalageSection = document.createElement('div');
    vassalageSection.style.cssText = 'font-size:11px;text-transform:uppercase;opacity:0.5;padding:8px 0 4px;letter-spacing:0.05em;';
    vassalageSection.textContent = 'Force Vassalage';
    panel.appendChild(vassalageSection);
    addCheckbox(`Demand ${opponent.name} become your vassal`, checked => {
      const idx = pendingTerms.findIndex(t => t.kind === 'vassalize');
      if (checked) {
        if (idx < 0) {
          pendingTerms.push({ kind: 'vassalize', vassalId: opponentCivId, overlordId: viewerId });
        }
      } else if (idx >= 0) {
        pendingTerms.splice(idx, 1);
      }
    });
  }

  panel.appendChild(summaryLine);

  closeBtn.addEventListener('click', () => {
    dismiss();
  });
  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:12px;';
  const sendBtn = createGameButton('Send Offer', 'primary', { disabled: waitingForAnswer });
  sendBtn.addEventListener('click', () => {
    if (waitingForAnswer || !dismiss()) return;
    onPropose([...pendingTerms]);
  });
  const cancelBtn = createGameButton('Cancel', 'secondary');
  cancelBtn.addEventListener('click', () => {
    dismiss();
  });
  btnRow.appendChild(sendBtn);
  btnRow.appendChild(cancelBtn);
  panel.appendChild(btnRow);

  markModal(panel, { cancel: cancelBtn, initialFocus: cancelBtn });
  container.appendChild(panel);
  wasConnectedAtMount = panel.isConnected;
}
