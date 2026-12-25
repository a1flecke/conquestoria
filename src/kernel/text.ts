/** Small formatting helpers for player-facing text. */

/** `1 round`, `2 rounds`: the count with a regular plural noun. */
export function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
