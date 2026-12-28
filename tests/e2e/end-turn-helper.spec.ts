import { expect, test } from '@playwright/test';
import { requestEndTurn } from './helpers/primary-action-bar';

/**
 * The game shows a new turn before the End Turn that led to it has finished saving. A request in that gap joins the turn
 * that is finishing and starts nothing. The button is busy in the gap only when the button itself ended the turn, not
 * when the idle-unit warning did.
 */
for (const buttonShowsBusy of [true, false]) {
  test(`requestEndTurn ends each turn once while the last one is saving (button busy: ${buttonShowsBusy})`, async ({ page }) => {
    await page.setContent(`
      <p id="turn">Turn 1</p>
      <button aria-label="End Turn">End Turn</button>
      <script>
        const button = document.querySelector('button');
        let turn = 1;
        let saving = null;
        const setBusy = busy => {
          button.disabled = busy;
          if (busy) button.setAttribute('aria-busy', 'true');
          else button.removeAttribute('aria-busy');
        };
        button.addEventListener('click', () => {
          const joined = saving !== null;
          if (!joined) {
            turn += 1;
            document.querySelector('#turn').textContent = 'Turn ' + turn;
            saving = new Promise(done => setTimeout(done, 1500)).then(() => { saving = null; });
          }
          if (joined || ${buttonShowsBusy}) {
            setBusy(true);
            void saving.then(() => setBusy(false));
          }
        });
      </script>`);

    for (const turn of [2, 3, 4]) {
      const label = page.getByText(`Turn ${turn}`, { exact: true });
      await requestEndTurn(page, label);
      await expect(label).toBeVisible();
    }
  });
}
