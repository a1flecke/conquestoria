import { createGameButton } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';
import type { EspionageTargetPickerConfig } from '@/application/panel-views-port';

const ESPIONAGE_TARGET_PICKER_ID = 'espionage-target-picker';

export function createEspionageTargetPicker(
  container: HTMLElement,
  config: EspionageTargetPickerConfig,
): HTMLElement {
  container.querySelector(`#${ESPIONAGE_TARGET_PICKER_ID}`)?.remove();
  document.getElementById(ESPIONAGE_TARGET_PICKER_ID)?.remove();

  const modal = document.createElement('div');
  modal.id = ESPIONAGE_TARGET_PICKER_ID;
  modal.style.cssText = 'position:absolute;inset:0;background:rgba(12,12,24,0.96);z-index:45;padding:16px;overflow:auto;';

  const title = document.createElement('h2');
  title.textContent = `${config.missionLabel}: choose a target`;
  title.style.cssText = 'font-size:20px;color:#e8c170;margin:0 0 8px;';
  modal.appendChild(title);

  const intro = document.createElement('p');
  intro.textContent = config.mode === 'empire'
    ? 'This mission works on a whole empire. You can only aim it at empires you have met and whose cities you have found.'
    : 'This mission strikes one city. You can only aim it at cities you have found, belonging to empires you have met.';
  intro.style.cssText = 'font-size:13px;opacity:0.8;margin:0 0 16px;';
  modal.appendChild(intro);

  if (config.targets.length === 0) {
    const empty = document.createElement('p');
    empty.dataset.targetPickerEmpty = 'true';
    empty.textContent = "You haven't found any rivals to target yet. Explore and meet other empires first.";
    empty.style.cssText = 'font-size:14px;margin:0 0 16px;';
    modal.appendChild(empty);
  }

  type PickerState = 'active' | 'resolved';
  let pickerState: PickerState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? modal.isConnected : container.contains(modal));
  const resolve = (action: () => void): void => {
    if (pickerState !== 'active' || !isMounted()) return;
    pickerState = 'resolved';
    modal.remove();
    action();
  };

  for (const target of config.targets) {
    const label = config.mode === 'empire' ? target.civName : `${target.cityName} (${target.civName})`;
    const button = createGameButton(label, 'primary');
    button.style.cssText += 'width:100%;margin-bottom:8px;';
    button.dataset.targetCivId = target.civId;
    button.dataset.targetCityId = target.cityId;
    button.addEventListener('click', () => {
      resolve(() => config.onChoose(target));
    });
    modal.appendChild(button);
  }

  const cancel = createGameButton('Cancel', 'secondary');
  cancel.style.width = '100%';
  cancel.dataset.targetPickerCancel = 'true';
  cancel.addEventListener('click', () => {
    resolve(config.onCancel);
  });
  modal.appendChild(cancel);

  markModal(modal, { cancel, initialFocus: cancel });
  container.appendChild(modal);
  wasConnected = modal.isConnected;
  return modal;
}
