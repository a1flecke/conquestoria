/**
 * #2056 B4: the buttons and modal contract a developer panel draws with. The UI implements it
 * (`src/adapters/ui/dev-panel-kit.ts`) and `src/main.ts` hands it to the dev harness, so `src/adapters/devtools` never imports `src/adapters/ui`.
 */
export interface DevPanelKit {
  button(label: string, variant: 'primary' | 'secondary' | 'ghost'): HTMLButtonElement;
  /** An icon button for the utility toolbar, in the secondary style. */
  toolbarButton(id: string, icon: string, title: string, onClick: () => void): HTMLButtonElement;
  setButtonDisabled(button: HTMLButtonElement, disabled: boolean): void;
  markModal(root: HTMLElement, marking: { readonly cancel: HTMLElement; readonly initialFocus: HTMLElement }): void;
}
