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
