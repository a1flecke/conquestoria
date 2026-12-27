import type { City, GameState } from '@/core/types';
import { markModal } from '@/adapters/ui/modal-contract';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { getLegalStrategicLaunchTargets, isStrategicStrikeRetaliation } from '@/systems/strategic-launch-system';
import {
  getStrategicStrikePreviewEffect,
  STRATEGIC_STRIKE_GARRISON_MITIGATION,
  STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE,
  STRIKE_BLAST_RADIUS,
} from '@/systems/strategic-strike-system';
import { SACK_GOLD_LOSS_FRACTION } from '@/systems/city-siege-system';
import { getStrategicArsenal, hasKnownStrategicCapability } from '@/systems/strategic-arsenal-system';
import {
  getStrategicLaunchPreviewPresentation,
  type StrategicLaunchPreviewPresentation,
} from '@/systems/strategic-launch-preview-presentation';
import type { StrategicLaunchFlowCallbacks } from '@/application/panel-views-port';
import { requireMajorCiv } from '@/systems/civilization-liveness';

const REPUTATION_DELTAS_BY_KIND = {
  unprovoked: { target: -60, witness: -25 },
  retaliation: { target: -20, witness: -5 },
} as const;

const activeFlowCleanup = new WeakMap<Element, () => void>();

/** #545 MR8: hot-seat handoff must not carry a previous player's in-progress
 * strike-targeting UI onto the next player's screen -- mirrors
 * closePirateWatersPanels's exact shape, while routing through the active flow's
 * teardown so the map blast preview is also cleared. */
export function closeStrategicLaunchFlow(container: ParentNode = document): void {
  const existing = container.querySelector('#strategic-launch-flow');
  if (!existing) return;
  const teardown = activeFlowCleanup.get(existing);
  if (teardown) teardown();
  else existing.remove();
}

export function createStrategicLaunchFlow(
  container: HTMLElement,
  state: GameState,
  actorCivId: string,
  callbacks: StrategicLaunchFlowCallbacks,
): HTMLElement {
  closeStrategicLaunchFlow(container);
  closeStrategicLaunchFlow(document);

  const root = document.createElement('div');
  root.id = 'strategic-launch-flow';
  root.style.cssText = 'position:absolute;inset:0;background:rgba(10,10,20,0.92);z-index:80;display:flex;align-items:center;justify-content:center;padding:24px;';

  const card = document.createElement('div');
  card.style.cssText = 'position:relative;max-width:480px;width:100%;max-height:90vh;overflow-y:auto;background:rgba(30,18,16,0.98);border:1px solid rgba(200,60,40,0.45);border-radius:18px;padding:20px;color:#f5e7c9;';
  root.appendChild(card);

  type StrategicLaunchStage =
    | { readonly kind: 'select-target'; readonly selectedTargetId: string | null }
    | { readonly kind: 'confirm'; readonly targetId: string }
    | { readonly kind: 'closed' };

  let stage: StrategicLaunchStage = { kind: 'select-target', selectedTargetId: null };
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? root.isConnected : container.contains(root));

  function close(): boolean {
    if (stage.kind === 'closed') return false;
    stage = { kind: 'closed' };
    activeFlowCleanup.delete(root);
    callbacks.onSetPreview(null);
    callbacks.onClose();
    root.remove();
    return true;
  }
  activeFlowCleanup.set(root, () => { close(); });

  function render(): void {
    if (stage.kind === 'closed') return;
    card.textContent = '';

    const closeButton = createGameButton('✕', 'close');
    closeButton.setAttribute('aria-label', 'Close');
    closeButton.style.cssText += 'position:absolute;top:12px;right:12px;font-size:20px;';
    closeButton.addEventListener('click', () => {
      close();
    });
    card.appendChild(closeButton);

    if (stage.kind === 'select-target') renderSelectTarget(closeButton, stage.selectedTargetId);
    else renderConfirm(closeButton, stage.targetId);
  }

  function renderSelectTarget(closeButton: HTMLButtonElement, selectedTargetId: string | null): void {
    const title = document.createElement('h2');
    title.id = 'strategic-launch-flow-title';
    title.textContent = 'Select Strategic Launch Target';
    title.style.cssText = 'margin:0 0 8px;font-size:20px;color:#e8917a;';
    root.setAttribute('aria-labelledby', title.id);
    card.appendChild(title);
    markModal(root, { cancel: closeButton, initialFocus: closeButton });

    const targets = getLegalStrategicLaunchTargets(state, actorCivId);
    if (targets.length === 0) {
      const empty = document.createElement('div');
      empty.textContent = 'No legal targets are currently in range.';
      empty.style.cssText = 'opacity:0.75;margin:12px 0;';
      card.appendChild(empty);
      return;
    }

    for (const city of targets) {
      const selected = selectedTargetId === city.id;
      const row = document.createElement('div');
      row.dataset.targetCityId = city.id;
      row.style.cssText = `background:${selected ? 'rgba(200,60,40,0.18)' : 'rgba(255,255,255,0.06)'};border:1px solid ${selected ? '#e8917a' : 'transparent'};border-radius:10px;padding:12px;margin-bottom:10px;min-height:44px;box-sizing:border-box;display:flex;align-items:center;cursor:pointer;`;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-pressed', String(selected));

      const name = document.createElement('div');
      name.textContent = city.name;
      name.style.cssText = 'font-weight:bold;';
      row.appendChild(name);

      row.addEventListener('click', () => selectTarget(city));
      row.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectTarget(city);
        }
      });

      card.appendChild(row);

      if (selected) {
        renderImpactPreview(city, getStrategicLaunchPreviewPresentation(state, city.id));
      }
    }
  }

  function selectTarget(city: City): void {
    if (stage.kind === 'closed' || !isMounted()) return;
    stage = { kind: 'select-target', selectedTargetId: city.id };
    callbacks.onSetPreview(getStrategicLaunchPreviewPresentation(state, city.id));
    render();
  }

  function renderImpactPreview(city: City, presentation: StrategicLaunchPreviewPresentation): void {
    const preview = document.createElement('div');
    preview.style.cssText = 'background:rgba(200,60,40,0.12);border:1px solid rgba(200,60,40,0.4);border-radius:10px;padding:12px;margin:-2px 0 14px;font-size:13px;';

    const devastatedCount = presentation.tiles.length;
    const isRetaliation = isStrategicStrikeRetaliation(state, actorCivId, city.owner);
    const deltas = isRetaliation ? REPUTATION_DELTAS_BY_KIND.retaliation : REPUTATION_DELTAS_BY_KIND.unprovoked;
    const arsenalAfter = Math.max(0, getStrategicArsenal(requireMajorCiv(state.civilizations, actorCivId, 'renderImpactPreview')) - 1);
    const effect = getStrategicStrikePreviewEffect(state, city.id, actorCivId);

    const lines = [
      `${devastatedCount} surrounding tile(s) will be devastated for multiple turns.`,
      effect?.hasGarrison
        ? `${city.name} is garrisoned. It will drop to ${effect.cityHpAfter} HP and lose ${effect.goldLost} gold. The garrison will survive with ${effect.garrisonHpAfter} HP.`
        : `${city.name} will be struck down to 1 HP. It will lose ${effect?.goldLost ?? 0} gold.`,
      isRetaliation
        ? `Relations with this civ will fall by ${deltas.target} (retaliation). Witnesses will react by ${deltas.witness}.`
        : `Relations with this civ will fall sharply by ${deltas.target} (unprovoked first use). Witnesses will react by ${deltas.witness}.`,
      ...(hasKnownStrategicCapability(state, actorCivId, city.owner)
        ? ['This civilization has their own strategic capability -- they may be willing to retaliate.']
        : []),
      `Arsenal after launch: ${arsenalAfter}.`,
    ];
    for (const line of lines) {
      const p = document.createElement('div');
      p.textContent = line;
      p.style.cssText = 'margin-bottom:4px;';
      preview.appendChild(p);
    }

    // Progressive disclosure (spec §14): plain-language sentence + key
    // numbers above are always visible; exact mechanics are opt-in via a
    // native <details> element (keyboard-accessible, no animation, no
    // color-only signal by construction).
    const details = document.createElement('details');
    details.style.cssText = 'margin-top:8px;font-size:12px;opacity:0.85;';
    const summary = document.createElement('summary');
    summary.textContent = 'Exact mechanics';
    summary.style.cssText = 'cursor:pointer;';
    details.appendChild(summary);
    const mechanicsLines = [
      `Blast radius: ${STRIKE_BLAST_RADIUS} tiles from the target city.`,
      `Gold loss (if undefended): ${Math.round(SACK_GOLD_LOSS_FRACTION * 100)}% of the defending civ's treasury.`,
      `A garrisoned city loses ${Math.round(STRATEGIC_STRIKE_GARRISON_MITIGATION * 100)}% of its current HP and of that gold. Its garrison takes ${STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE} damage but cannot be killed.`,
    ];
    for (const line of mechanicsLines) {
      const p = document.createElement('div');
      p.textContent = line;
      p.style.cssText = 'margin-top:4px;';
      details.appendChild(p);
    }
    preview.appendChild(details);

    card.appendChild(preview);

    const advanceButton = createGameButton('Continue', 'danger');
    advanceButton.dataset.action = 'advance-to-confirm';
    advanceButton.addEventListener('click', () => {
      if (stage.kind !== 'select-target' || !isMounted()) return;
      stage = { kind: 'confirm', targetId: city.id };
      callbacks.onSetPreview(null);
      render();
    });
    card.appendChild(advanceButton);
  }

  function renderConfirm(closeButton: HTMLButtonElement, targetId: string): void {
    const title = document.createElement('h2');
    title.id = 'strategic-launch-flow-title';
    title.textContent = 'Confirm Strategic Launch';
    title.style.cssText = 'margin:0 0 8px;font-size:20px;color:#e8917a;';
    root.setAttribute('aria-labelledby', title.id);
    card.appendChild(title);

    const copyLines = ['The city lies in ruins.', 'Fallout has devastated the surrounding region.', 'This cannot be undone.'];
    for (const line of copyLines) {
      const p = document.createElement('div');
      p.textContent = line;
      p.style.cssText = 'margin-bottom:8px;font-size:14px;';
      card.appendChild(p);
    }

    const buttonRow = document.createElement('div');
    buttonRow.style.cssText = 'display:flex;gap:10px;margin-top:16px;';

    const backButton = createGameButton('Back', 'ghost');
    backButton.dataset.action = 'back-to-select';
    backButton.addEventListener('click', () => {
      if (stage.kind !== 'confirm' || !isMounted()) return;
      stage = { kind: 'select-target', selectedTargetId: targetId };
      callbacks.onSetPreview(getStrategicLaunchPreviewPresentation(state, targetId));
      render();
    });

    const confirmButton = createGameButton('Launch', 'danger');
    confirmButton.dataset.action = 'confirm-launch';
    confirmButton.addEventListener('click', () => {
      if (stage.kind !== 'confirm' || !isMounted()) return;
      if (!close()) return;
      callbacks.onConfirmLaunch(targetId);
    });

    buttonRow.appendChild(backButton);
    buttonRow.appendChild(confirmButton);
    card.appendChild(buttonRow);
    markModal(root, { cancel: closeButton, initialFocus: backButton });
  }

  render();
  container.appendChild(root);
  wasConnected = root.isConnected;
  return root;
}
