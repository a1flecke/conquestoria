/**
 * The civilization picker and the custom-civilization editor are separate screens stacked on a setup screen. They are
 * mounted in the same layer as that screen (not inside it) so the shared focus contract
 * (src/application/panel-focus-manager.ts) manages them: focus enters the top screen, Tab cannot reach the screens beneath,
 * Escape goes back one step. This clears whichever is open before `render` mounts the next.
 */
export function replaceSetupOverlay(container: ParentNode, render: () => void): void {
  container.querySelector('#custom-civ-panel')?.remove();
  container.querySelector('#civ-select')?.remove();
  render();
}
