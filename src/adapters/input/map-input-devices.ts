import type { MapInputDevices } from '@/application/ports';
import { installKeyboardMapCursor } from './keyboard-map-cursor';
import { installKeyboardShortcuts } from './keyboard-shortcuts';
import { MouseHandler } from './mouse-handler';
import { TouchHandler } from './touch-handler';

/** #2056 B4: the real map input devices, handed to the application by `main.ts`. */
export const mapInputDevices: MapInputDevices = {
  installPointer(canvas, camera, callbacks, options) {
    const touch = new TouchHandler(canvas, camera, callbacks, { canInteract: options.canInteract });
    new MouseHandler(canvas, camera, callbacks, { canInteract: options.canInteract });
    return touch;
  },
  installKeyboardShortcuts,
  installKeyboardMapCursor,
};
