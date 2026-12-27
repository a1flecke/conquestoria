/** The veteran-promotion block of the selected-unit panel (#2346). Shown only to the unit's owner. */
import type { PromotionId } from '@/core/types/combat';
import {
  getAvailablePromotions, getPendingPromotionCount, getPromotionDefinition, type PromotionState,
} from '@/systems/unit-promotions';
import { createGameButton } from '@/adapters/ui/ui-kit';

export function renderUnitPromotionSection(
  state: PromotionState,
  unitId: string,
  onChoose: ((unitId: string, promotionId: PromotionId) => void) | undefined,
): HTMLElement | null {
  const unit = state.units[unitId];
  if (!unit || unit.owner !== state.currentPlayer) return null;
  const waiting = onChoose ? getPendingPromotionCount(state, unit) : 0;
  const held = unit.promotions ?? [];
  if (held.length === 0 && waiting === 0) return null;

  const section = document.createElement('div');
  section.dataset.unitPromotions = 'true';
  section.style.cssText = 'margin-top:6px;display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:1.4;';
  for (const id of held) {
    const definition = getPromotionDefinition(id);
    if (!definition) continue;
    const line = document.createElement('div');
    line.textContent = `★ ${definition.name}: ${definition.effect}`;
    section.appendChild(line);
  }
  if (waiting === 0 || !onChoose) return section;

  const open = createGameButton(waiting > 1 ? `Choose promotion (${waiting})` : 'Choose promotion', 'primary');
  open.dataset.action = 'choose-promotion';
  open.addEventListener('click', () => {
    open.remove();
    for (const definition of getAvailablePromotions(unit)) {
      const choice = createGameButton(`${definition.name}: ${definition.effect}`, 'secondary');
      choice.dataset.promotion = definition.id;
      choice.addEventListener('click', () => onChoose(unitId, definition.id));
      section.appendChild(choice);
    }
  });
  section.appendChild(open);
  return section;
}
