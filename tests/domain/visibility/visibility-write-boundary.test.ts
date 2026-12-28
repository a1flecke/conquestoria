import { describe, expect, it } from 'vitest';
import { globSync, readFileSync } from 'node:fs';

/**
 * #1985: a tile a civ sees must be remembered when it is seen, or it fades to fog with no memory and every load fills
 * one in, so a reloaded game diverges from a live one. Four spy paths wrote `'visible'` straight into a civ's map and
 * skipped the memory. Only the visibility owners may write it: `updateVisibility` (`sight.commands.ts`, whose
 * callers refresh memory), the vision grants (`vision-grants.commands.ts`) and `seeTilesWithOtherEyes` (`last-seen.commands.ts`), the path for every other pair of eyes.
 */
const OWNERS = new Set(['sight', 'vision-grants', 'last-seen'].map(name => `src/domain/visibility/${name}.commands.ts`));
const VISIBLE_WRITE = /\]\s*=\s*'visible'|\]\s*:\s*'visible'/;

describe('only the visibility owners mark a tile visible (#1985)', () => {
  it('finds no other source writing a visible tile', () => {
    const offenders = globSync('src/**/*.ts')
      .filter(file => !OWNERS.has(file))
      .flatMap(file => readFileSync(file, 'utf8').split('\n')
        .map((line, index) => ({ file, line: index + 1, text: line.trim() }))
        .filter(entry => VISIBLE_WRITE.test(entry.text) && !entry.text.startsWith('//') && !entry.text.startsWith('*')));
    expect(offenders).toEqual([]);
  });

  it('flags the shapes the spy paths used', () => {
    expect(VISIBLE_WRITE.test("state.civilizations[civId].visibility.tiles[key] = 'visible';")).toBe(true);
    expect(VISIBLE_WRITE.test("tiles: { ...updatedVisibility.tiles, [`${q},${r}`]: 'visible' },")).toBe(true);
    expect(VISIBLE_WRITE.test("if (getVisibility(v, c) === 'visible') return;")).toBe(false);
  });
});
