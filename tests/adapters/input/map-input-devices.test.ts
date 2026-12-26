import { describe, expect, it, vi } from 'vitest';

// #2056 B4: the real devices `main.ts` hands the application. The pointer installs touch AND mouse on the canvas with
// the same callbacks, the mouse honours `canInteract`, and the touch handler (its pinch state) is what comes back.
const devices = vi.hoisted(() => ({ touch: vi.fn(), mouse: vi.fn() }));
vi.mock('@/adapters/input/touch-handler', () => ({
  TouchHandler: class { isPinching = false; constructor(...args: unknown[]) { devices.touch(this, ...args); } },
}));
vi.mock('@/adapters/input/mouse-handler', () => ({
  MouseHandler: class { constructor(...args: unknown[]) { devices.mouse(...args); } },
}));

const { mapInputDevices } = await import('@/adapters/input/map-input-devices');
const { installKeyboardShortcuts } = await import('@/adapters/input/keyboard-shortcuts');
const { installKeyboardMapCursor } = await import('@/adapters/input/keyboard-map-cursor');

describe('mapInputDevices', () => {
  it('installs touch and mouse on the canvas with the same callbacks and returns the touch pinch state', () => {
    const canvas = {} as HTMLCanvasElement;
    const camera = {} as Parameters<typeof mapInputDevices.installPointer>[1];
    const callbacks = { onHexTap: vi.fn(), onHexLongPress: vi.fn() };
    const canInteract = () => true;

    const pinch = mapInputDevices.installPointer(canvas, camera, callbacks, { canInteract });

    expect(devices.touch).toHaveBeenCalledTimes(1);
    const [touchInstance, ...touchArgs] = devices.touch.mock.calls[0] ?? [];
    expect(touchArgs).toEqual([canvas, camera, callbacks, { canInteract }]);
    expect(pinch).toBe(touchInstance);
    expect(devices.mouse).toHaveBeenCalledWith(canvas, camera, callbacks, { canInteract });
  });

  it('installs the real keyboard shortcuts and map cursor', () => {
    expect(mapInputDevices.installKeyboardShortcuts).toBe(installKeyboardShortcuts);
    expect(mapInputDevices.installKeyboardMapCursor).toBe(installKeyboardMapCursor);
  });
});
