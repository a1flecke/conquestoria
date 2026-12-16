/**
 * Where a city's badges sit on screen (#2056 B4): the slot names and the laid-out bounds the renderer computes. The
 * application reads them through `MapRenderer.cityBadgeSlots` (the e2e harness clicks on them), so they live below both.
 */
export type CityBadgeSlot =
  | 'status'
  | 'production'
  | 'idle'
  | 'leftIntel'
  | 'rightIntel'
  | 'worldPressure'
  | 'loyaltyPressure'
  | 'religion';

export interface BadgeBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CityBadgeSlotLayout {
  center: { x: number; y: number };
  bounds: BadgeBounds;
}
