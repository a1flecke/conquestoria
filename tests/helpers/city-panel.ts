import { createCityPanel as createRealCityPanel, createCityPanelView as createRealCityPanelView } from '@/adapters/ui/city-panel';
import type { CityPanelCallbacks, CityPanelView } from '@/adapters/ui/city-panel';
import type { City, GameState } from '@/core/types';
import type { CityPanelTab } from '@/adapters/ui/city-panel-helpers';
import { spriteArt } from './sprite-art';

/**
 * The city panel with the renderer's real sprite art (#2056 B4): `main.ts` hands the panel its art, and a test that is
 * not about the art should not have to. A test that is passes its own `art`, which wins.
 */
type TestCityPanelCallbacks = Omit<CityPanelCallbacks, 'art'> & Partial<Pick<CityPanelCallbacks, 'art'>>;

const withArt = (callbacks: TestCityPanelCallbacks): CityPanelCallbacks => ({ art: spriteArt, ...callbacks });

export function createCityPanel(
  container: HTMLElement, city: City, state: GameState, callbacks: TestCityPanelCallbacks, initialTab?: CityPanelTab,
): HTMLElement {
  return createRealCityPanel(container, city, state, withArt(callbacks), initialTab);
}

export function createCityPanelView(
  container: HTMLElement, city: City, state: GameState, callbacks: TestCityPanelCallbacks,
  initialTab?: CityPanelTab, sharedView?: CityPanelView,
): CityPanelView {
  return createRealCityPanelView(container, city, state, withArt(callbacks), initialTab, sharedView);
}
