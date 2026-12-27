import type { GameSession, SaveRepository } from '@/application/ports';
import { applyCapitalOffer, type CapitalOffer } from '@/engine/setup/scenario-steps/freight-capital';
import { matchesLegacyFreightReplay, restoreFreightReplay } from '@/engine/setup/scenario-steps/freight-saved-replay';
import type { FreightStudySite } from '@/engine/setup/scenario-steps/freight-study-sites';
import type { ScenarioState } from '@/engine/setup/scenario-types';
import type { EventBus } from '@/kernel/event-bus';

/** The freight replay's state changes. Its panel draws the offers and asks for these. */

export type FreightReplaySaves = Pick<SaveRepository, 'autoSave' | 'listSaves' | 'loadSaveEntry'>;

export async function resumeFreightReplay(
  saves: FreightReplaySaves, scenarioName: string, baseline: ScenarioState,
): Promise<ScenarioState> {
  const loadAutosave = async (id: string) => (await saves.loadSaveEntry({ id, kind: 'autosave' }))?.state;
  // Both maps share a seed. Give each map a stable autosave group so the latest
  // save for a different map or campaign cannot hide its progress.
  const prefix = 'dev-freight-replay-';
  const playthroughId = `${prefix}${scenarioName}`;
  const autosaves = (await saves.listSaves({ includeAutoSave: true })).filter(save => save.kind === 'autosave');
  const ownSave = autosaves.find(save => save.gameId === playthroughId);
  const resumed = ownSave && await loadAutosave(ownSave.id);
  if (resumed) return restoreFreightReplay(resumed, baseline, playthroughId);

  // Preserve progress from before these replays had dedicated autosave groups.
  for (const save of autosaves) {
    if (save.gameTitle !== baseline.gameTitle || save.gameId?.startsWith(prefix)) continue;
    const candidate = await loadAutosave(save.id);
    if (candidate && matchesLegacyFreightReplay(candidate, baseline)) return restoreFreightReplay(candidate, baseline, playthroughId);
  }
  return { ...baseline, playthroughId };
}

/**
 * Buys a reviewed offer and publishes it. `saved` settles when the autosave does; a refused offer changes nothing and
 * carries the reason to show.
 */
export function confirmFreightInvestment(
  { saves, session, bus }: { saves: FreightReplaySaves; session: GameSession; bus: EventBus },
  viewer: string, offer: CapitalOffer, site: FreightStudySite,
): { ok: true; saved: Promise<unknown> } | { ok: false; message: string } {
  const result = applyCapitalOffer(session.getState(), viewer, offer, bus, site);
  if (!result.ok) return { ok: false, message: result.message };
  session.commit(result.state);
  return { ok: true, saved: saves.autoSave(result.state) };
}
