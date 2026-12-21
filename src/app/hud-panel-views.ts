/**
 * #2056 B4: the HUD group of the panel port (`PanelViews.hud`): the treasury drawer, the research breakdown, and the
 * HUD's anti-aircraft and research controls. Split from `panel-views-port.ts`, which imports the group from here, to
 * keep that file under the 1,000-line ceiling; this module imports nothing from it.
 */
import type { EconomyProjection } from '@/systems/economy-system';
import type { ResearchOutputBreakdown } from '@/systems/research-output-system';

export interface TreasuryDrawer {
  element: HTMLElement;
  isOpen(): boolean;
  update(economy: EconomyProjection, currentGold: number): void;
  toggle(): void;
  close(): void;
}

export interface ResearchBreakdownOptions {
  researchName: string;
  onClose: () => void;
  returnFocusTo?: HTMLElement;
}

/** The anti-aircraft overlay's toggle button and its map legend. Both start hidden; the caller places them. */
export interface AirDefenseControl {
  readonly button: HTMLButtonElement;
  readonly legend: HTMLElement;
  update(enabled: boolean, available: boolean): void;
}

export interface HudPanelViews {
  treasuryDrawer(): TreasuryDrawer;
  researchBreakdown(breakdown: ResearchOutputBreakdown, options: ResearchBreakdownOptions): HTMLElement;
  /** `onToggle` flips the overlay and returns whether it is now on. */
  airDefenseControl(onToggle: () => boolean): AirDefenseControl;
  /** `onOpen` receives the button, so the breakdown can return focus to it. */
  researchButton(researchName: string, science: number, onOpen: (button: HTMLButtonElement) => void): HTMLButtonElement;
}
