import type { GameState } from '@/core/types';
import { isOpponentChallenge } from '@/systems/opponent-challenge';
import type { CampaignEntryCandidate, CampaignEntryHandlers } from '@/app/campaign-entry-panel-views';
import { initializeLegacyOpponentChallenge, normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import {
  showLegacyOpponentChallengePrompt,
} from '@/ui/legacy-opponent-challenge-prompt';


export type { CampaignEntryCandidate, CampaignEntryHandlers } from '@/app/campaign-entry-panel-views';

export interface CampaignEntryDependencies extends CampaignEntryHandlers {
  showChallengePrompt: typeof showLegacyOpponentChallengePrompt;
}

export function beginCampaignEntry(
  candidate: CampaignEntryCandidate,
  invoker: HTMLButtonElement,
  dependencies: CampaignEntryDependencies,
): Promise<'entered' | 'cancelled'> {
  const rawState = candidate.kind === 'stored' ? candidate.loaded.state : candidate.state;
  const normalized = normalizeLoadedState(structuredClone(rawState));

  const enter = async (state: GameState): Promise<'entered'> => {
    if (candidate.kind === 'import') {
      await dependencies.persistImport(state);
    }
    dependencies.onReady(state);
    return 'entered';
  };

  if (isOpponentChallenge(normalized.opponentChallenge)) {
    return enter(normalized);
  }

  type EntryFlowState = 'pending' | 'continuing' | 'settled';

  return new Promise<'entered' | 'cancelled'>((resolve, reject) => {
    let entryState: EntryFlowState = 'pending';
    const currentState = (): EntryFlowState => entryState;
    const settle = (outcome: 'entered' | 'cancelled'): void => {
      if (entryState === 'settled') return;
      entryState = 'settled';
      resolve(outcome);
    };

    const savePanel = invoker.closest<HTMLElement>('#save-panel');
    const promptContainer = savePanel?.parentElement ?? document.body;
    try {
      dependencies.showChallengePrompt(promptContainer, {
        hotSeat: Boolean(normalized.hotSeat),
        returnFocusTo: invoker,
        onCancel: () => {
          if (currentState() !== 'pending') return;
          settle('cancelled');
        },
        onContinue: async challenge => {
          if (currentState() !== 'pending') return;
          entryState = 'continuing';
          try {
            const migrated = initializeLegacyOpponentChallenge(normalized, challenge);
            if (candidate.kind === 'stored') {
              await dependencies.persistStoredChoice(candidate.loaded.source, migrated);
            } else {
              await dependencies.persistImport(migrated);
            }
            if (currentState() !== 'continuing') return;
            dependencies.onReady(migrated);
            settle('entered');
          } catch (error) {
            if (currentState() === 'continuing') {
              entryState = 'pending';
            }
            throw error;
          }
        },
      });
    } catch (error) {
      if (currentState() !== 'settled') {
        entryState = 'settled';
        reject(error);
      }
    }
  });
}
