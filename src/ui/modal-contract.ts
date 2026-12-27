import { MODAL_ATTR, MODAL_CANCEL_ATTR, MODAL_INITIAL_FOCUS_ATTR } from '@/application/modal-attributes';

export { MODAL_ATTR, MODAL_CANCEL_ATTR, MODAL_INITIAL_FOCUS_ATTR };

export interface ModalMarking {
  readonly cancel?: HTMLElement | null;
  readonly initialFocus?: HTMLElement | null;
}

/** Declares `root` a modal decision for the shared focus contract; see `@/application/modal-attributes`. */
export function markModal(root: HTMLElement, marking: ModalMarking = {}): void {
  root.setAttribute(MODAL_ATTR, 'true');
  marking.cancel?.setAttribute(MODAL_CANCEL_ATTR, 'true');
  marking.initialFocus?.setAttribute(MODAL_INITIAL_FOCUS_ATTR, 'true');
}
