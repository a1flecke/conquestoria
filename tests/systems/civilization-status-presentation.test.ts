import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { getCivilizationStatusForViewer } from '@/systems/civilization-status-presentation';

describe('civilization status presentation', () => {
  it('shows rebuilding guidance only to a cityless owner with a settler', () => {
    const state = createNewGame(undefined, 'status-rebuild', 'small');

    expect(getCivilizationStatusForViewer(state, 'ai-1')).toEqual({
      kind: 'rebuild',
      message: 'You have no city. Select a Settler and choose Found City to settle one.',
    });
    expect(getCivilizationStatusForViewer(state, 'player')).toEqual({
      kind: 'rebuild',
      message: 'You have no city. Select a Settler and choose Found City to settle one.',
    });
  });
});
