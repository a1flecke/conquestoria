/**
 * Markup this repository authored: sprite SVG built by our own modules. It is the only string that may reach
 * `innerHTML`, and the brand keeps player-entered and game-generated text out of that path (#2358).
 */
export type SpriteMarkup = string & { readonly __spriteMarkup: true };

/** Only for a module that builds the markup itself. Never pass player input or a game-generated name. */
export function asSpriteMarkup(authored: string): SpriteMarkup {
  return authored as SpriteMarkup;
}

/** The one call `no-unsanitized` accepts on the way into `innerHTML` (see `eslint.config.mjs`). */
export function trustedSpriteMarkup(markup: SpriteMarkup | ''): string {
  return markup;
}
