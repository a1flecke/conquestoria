import type { DevPanelKit } from '@/application/dev-panel-kit';
import { markModal } from '@/adapters/ui/modal-contract';
import { createFloatingButton, createGameButton, setButtonDisabled, VARIANT_STYLES } from '@/adapters/ui/ui-kit';

/** The UI side of the developer panels' kit (#2056 B4). Loaded only with the dev harness. */
export const devPanelKit: DevPanelKit = {
  button: (label, variant) => createGameButton(label, variant),
  toolbarButton: (id, icon, title, onClick) => {
    const button = createFloatingButton(id, icon, title, onClick);
    Object.assign(button.style, VARIANT_STYLES.secondary, { minWidth: '44px' });
    return button;
  },
  setButtonDisabled,
  markModal,
};
