import { trustedSpriteMarkup, type SpriteMarkup } from '@/kernel/trusted-markup';

/** Appends an element with its inline style. Buttons are excluded: build one with `createGameButton` or style it where made. */
export function appendElement<Tag extends Exclude<keyof HTMLElementTagNameMap, 'button'>>(
  parent: HTMLElement,
  tag: Tag,
  style?: string,
): HTMLElementTagNameMap[Tag] {
  const element = document.createElement(tag);
  if (style) element.style.cssText = style;
  parent.appendChild(element);
  return element;
}

/** Appends an element whose text is set as text, never as markup. */
export function appendText(parent: HTMLElement, tag: keyof HTMLElementTagNameMap, text: string, style?: string): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = text;
  if (style) element.style.cssText = style;
  parent.appendChild(element);
  return element;
}

/** A button with its own inline style, for the places that style buttons by state. Prefer `createGameButton`. */
export function appendStyledButton(
  parent: HTMLElement,
  label: string,
  style: string,
  attributes: Readonly<Record<string, string>>,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.style.cssText = style;
  button.textContent = label;
  for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value);
  parent.appendChild(button);
  return button;
}

/** Appends sprite markup this repository authored (#2358); text never takes this path. */
export function appendMarkup(parent: HTMLElement, markup: SpriteMarkup): void {
  const template = document.createElement('template');
  template.innerHTML = trustedSpriteMarkup(markup);
  parent.appendChild(template.content);
}

/** Text the tests and browser specs find by its `data-text` key. */
export function appendSlot(parent: HTMLElement, tag: keyof HTMLElementTagNameMap, key: string, text: string, style?: string): HTMLElement {
  const element = appendText(parent, tag, text, style);
  element.dataset.text = key;
  return element;
}
