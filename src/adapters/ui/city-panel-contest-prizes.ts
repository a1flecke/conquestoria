import { describeActiveGrandContestPrizes } from '@/systems/grand-contest-presentation';

/**
 * #2045: fills the city panel's `[data-slot="contest-prizes"]` with the owner's Grand Contest prizes, or removes the
 * slot when the owner holds none. The food and production they name are already in the city's yields above
 * (`calculateProjectedCityYields`).
 */
export function mountCityContestPrizes(
  panel: ParentNode,
  state: Parameters<typeof describeActiveGrandContestPrizes>[0],
  ownerId: string,
): void {
  const slot = panel.querySelector('[data-slot="contest-prizes"]');
  const section = createCityContestPrizesSection(describeActiveGrandContestPrizes(state, ownerId));
  if (section) slot?.replaceWith(section);
  else slot?.remove();
}

/** One line per prize, or nothing when there are none. */
function createCityContestPrizesSection(lines: readonly string[]): HTMLElement | null {
  if (lines.length === 0) return null;
  const section = document.createElement('div');
  section.dataset.section = 'contest-prizes';
  section.style.cssText = 'background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;margin-bottom:16px;';

  const heading = document.createElement('div');
  heading.style.cssText = 'font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;';
  heading.textContent = 'Grand Contest prizes';
  section.appendChild(heading);

  for (const line of lines) {
    const row = document.createElement('div');
    row.dataset.role = 'contest-prize';
    row.style.cssText = 'font-size:12px;opacity:0.85;margin-top:2px;';
    row.textContent = line;
    section.appendChild(row);
  }
  return section;
}
