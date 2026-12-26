import { expect, type Page } from '@playwright/test';

interface HexCoordLike {
  q: number;
  r: number;
}

interface HitTarget {
  canvas: boolean;
  notification: boolean;
  description: string;
}

async function resolveVisiblePoint(
  page: Page,
  coord: HexCoordLike,
): Promise<{ x: number; y: number }> {
  const point = await page.evaluate((target) => (
    window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(target)[0]
  ), coord);
  expect(point, `Expected ${coord.q},${coord.r} to be visible in the live camera`).toBeDefined();
  return point!;
}

async function inspectHitTarget(
  page: Page,
  point: { x: number; y: number },
): Promise<HitTarget> {
  return page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y);
    const id = target?.id ? `#${target.id}` : '';
    const classes = target instanceof HTMLElement
      ? [...target.classList].map(name => `.${name}`).join('')
      : '';
    return {
      canvas: target?.id === 'game-canvas',
      notification: Boolean(target?.closest('#notifications')),
      description: target ? `${target.tagName.toLowerCase()}${id}${classes}` : 'no element',
    };
  }, point);
}

async function dismissCurrentNotification(page: Page): Promise<void> {
  const toast = page.locator('#notifications > *').first();
  const handle = await toast.elementHandle();
  if (!handle) return;

  await toast.click();
  await expect.poll(async () => handle.evaluate(node => node.isConnected), {
    message: 'expected the blocking notification node to be dismissed',
  }).toBe(false);
}

/**
 * Resolve the hex, hit-test it and, when the live canvas owns the point, deliver the whole touch tap, all in one
 * page task. Playwright's touchscreen tap is two CDP messages, and Chromium stamps each touch event when it handles
 * the message, so on a loaded host the page can see a tap held for hundreds of milliseconds. Past
 * `LONG_PRESS_MS` (`src/adapters/input/touch-handler.ts`) that is a long press, and the tap the test meant never happens
 * (the #1932 short-phone flake). Inside one task the gesture's stamps are taken together, no timer can run between
 * its events, and no layout or camera change can land between hit-testing the point and touching it. The pointer
 * events a real touch fires go first, because `pointerdown` listeners (menu and drawer dismissal) rely on them.
 */
async function tapLiveCanvasInOneTask(page: Page, coord: HexCoordLike): Promise<HitTarget> {
  const result = await page.evaluate((target) => {
    const point = window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(target)[0];
    if (!point) return undefined;
    const element = document.elementFromPoint(point.x, point.y);
    const id = element?.id ? `#${element.id}` : '';
    const classes = element instanceof HTMLElement ? [...element.classList].map(name => `.${name}`).join('') : '';
    const hit = {
      canvas: element?.id === 'game-canvas',
      notification: Boolean(element?.closest('#notifications')),
      description: element ? `${element.tagName.toLowerCase()}${id}${classes}` : 'no element',
    };
    if (!hit.canvas || !element) return hit;

    const at = { clientX: point.x, clientY: point.y, bubbles: true, cancelable: true, composed: true };
    const pointer = { ...at, pointerId: 1, pointerType: 'touch', isPrimary: true };
    const touch = new Touch({ identifier: 1, target: element, clientX: point.x, clientY: point.y });
    element.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
    element.dispatchEvent(new TouchEvent('touchstart', {
      ...at, touches: [touch], targetTouches: [touch], changedTouches: [touch],
    }));
    element.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0 }));
    element.dispatchEvent(new TouchEvent('touchend', {
      ...at, touches: [], targetTouches: [], changedTouches: [touch],
    }));
    return hit;
  }, coord);
  expect(result, `Expected ${coord.q},${coord.r} to be visible in the live camera`).toBeDefined();
  return result!;
}

/**
 * Clicks (or taps) the currently visible copy of a hex. A notification is a real,
 * clickable overlay, so dismiss it through the UI and re-resolve the point;
 * fail on any unknown interceptor instead of silently clicking the wrong UI.
 * This is the only way an e2e test touches the map canvas
 * (`tests/scripts/e2e-canvas-touch-discipline.test.ts`).
 */
export async function clickVisibleHex(page: Page, coord: HexCoordLike, input: 'click' | 'tap' = 'click'): Promise<void> {
  for (let dismissedNotifications = 0; dismissedNotifications < 25; dismissedNotifications++) {
    let target: HitTarget;
    if (input === 'tap') {
      target = await tapLiveCanvasInOneTask(page, coord);
      if (target.canvas) return;
    } else {
      const point = await resolveVisiblePoint(page, coord);
      target = await inspectHitTarget(page, point);
      if (target.canvas) {
        // A mouse click has no timed classification: `MouseHandler` taps on any un-dragged mouseup.
        await page.mouse.click(point.x, point.y);
        return;
      }
    }
    if (target.notification) {
      await dismissCurrentNotification(page);
      continue;
    }
    throw new Error(
      `Expected the live canvas at ${coord.q},${coord.r}, but ${target.description} intercepted the click`,
    );
  }

  throw new Error(`Too many queued notifications blocked hex ${coord.q},${coord.r}`);
}
