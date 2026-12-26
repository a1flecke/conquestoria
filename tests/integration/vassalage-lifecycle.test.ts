import { workingStateOf } from '@/core/working-state';
import { owned, ownedAll } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import { applyDiplomaticAction, acceptDiplomaticRequest, rejectDiplomaticRequest } from '@/systems/diplomacy-system';
import { serializeSaveFile, parseSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { getEconomyStatusForCiv } from '@/systems/economy-system';
import { makeVassalageFixture } from '../systems/helpers/vassalage-fixture';
import type { GameState } from '@/core/types';

function reload(state: GameState): GameState {
  const parsed = parseSaveFile(serializeSaveFile(state));
  expect(parsed.status).toBe('success');
  if (parsed.status !== 'success') throw new Error(parsed.message);
  return normalizeLoadedState(parsed.state);
}
function accept(state: GameState) {
  return acceptDiplomaticRequest(state, 'overlord', fixtureValue(state.pendingDiplomacyRequests![0]).id, new EventBus()).state;
}

describe('#910 real turns and save boundaries', () => {
  it('preserves pending consent across export/import, then accepts identically and continues the same economy', () => {
    const state = normalizeLoadedState(makeVassalageFixture());
    const pending = applyDiplomaticAction(state, 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state;
    const restored = reload(pending);
    expect(restored.pendingDiplomacyRequests).toEqual(pending.pendingDiplomacyRequests);
    expect(restored.defensiveLeagues).toEqual(pending.defensiveLeagues);
    expect(fixtureValue(restored.civilizations.vassal).gold).toBe(fixtureValue(pending.civilizations.vassal).gold);
    const uninterrupted = accept(pending), loaded = accept(restored);
    expect(fixtureValue(loaded.civilizations.vassal).diplomacy).toEqual(fixtureValue(uninterrupted.civilizations.vassal).diplomacy);
    const next = processTurn(loaded, new EventBus()), expected = processTurn(uninterrupted, new EventBus());
    expect(fixtureValue(next.civilizations.vassal).gold).toBe(fixtureValue(expected.civilizations.vassal).gold);
    expect(fixtureValue(next.civilizations.overlord).gold).toBe(fixtureValue(expected.civilizations.overlord).gold);
  });
  it.each([false, true])('transfers rounded positive tribute exactly once regardless of civ iteration order: reverse=%s', reverse => {
    const state = workingStateOf(normalizeLoadedState(makeVassalageFixture())); state.defensiveLeagues = [];
    for (const civ of ownedAll(state.civilizations)) civ.gold = 1000;
    if (reverse) state.civilizations = Object.fromEntries(Object.entries(state.civilizations).reverse());
    const pending = applyDiplomaticAction(state, 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state;
    const declined = rejectDiplomaticRequest(pending, 'overlord', fixtureValue(pending.pendingDiplomacyRequests![0]).id, new EventBus());
    const active = accept(pending);
    const baseline = processTurn(declined, new EventBus());
    const tribute = Math.floor(getEconomyStatusForCiv(baseline, 'vassal').grossGoldIncome * 0.25);
    expect(tribute).toBeGreaterThan(0);
    const paid = processTurn(active, new EventBus());
    expect(fixtureValue(paid.civilizations.vassal).gold).toBe(fixtureValue(baseline.civilizations.vassal).gold - tribute);
    expect(fixtureValue(paid.civilizations.overlord).gold).toBe(fixtureValue(baseline.civilizations.overlord).gold + tribute);
    const waiting = processTurn(pending, new EventBus());
    expect(fixtureValue(waiting.civilizations.vassal).gold).toBe(fixtureValue(baseline.civilizations.vassal).gold);
    const released = applyDiplomaticAction(active, 'overlord', 'vassal', 'release_vassal', new EventBus()).state;
    const ended = processTurn(reload(released), new EventBus());
    expect(fixtureValue(ended.civilizations.vassal).diplomacy.vassalage.overlord).toBeNull();
    expect(fixtureValue(ended.civilizations.overlord).gold).toBe(fixtureValue(baseline.civilizations.overlord).gold);
  });
  it('never reverses tribute when outpost costs make income negative', () => {
    const state = workingStateOf(normalizeLoadedState(makeVassalageFixture())); state.defensiveLeagues = [];
    for (const civ of ownedAll(state.civilizations)) civ.gold = 1000;
    for (const tile of Object.values(owned(state, 'map').tiles).slice(0, 20)) {
      tile.owner = 'vassal'; tile.improvement = 'resource_outpost'; tile.improvementTurnsLeft = 0;
    }
    const pending = applyDiplomaticAction(state, 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state;
    const before = processTurn(pending, new EventBus());
    const after = processTurn(accept(pending), new EventBus());
    expect(getEconomyStatusForCiv(before, 'vassal').grossGoldIncome).toBeLessThan(0);
    expect(fixtureValue(after.civilizations.vassal).gold).toBe(fixtureValue(before.civilizations.vassal).gold);
    expect(fixtureValue(after.civilizations.overlord).gold).toBe(fixtureValue(before.civilizations.overlord).gold);
  });
  it('round-trips protection and an independence petition without making the decision on load', () => {
    let state = accept(applyDiplomaticAction(makeVassalageFixture(), 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state);
    state = applyDiplomaticAction(state, 'third', 'vassal', 'declare_war', new EventBus()).state;
    owned(state.civilizations, 'overlord').units = [];
    state = applyDiplomaticAction(state, 'vassal', 'overlord', 'petition_independence', new EventBus()).state;
    const restored = reload(state);
    expect(fixtureValue(restored.civilizations.vassal).diplomacy.vassalage).toEqual(fixtureValue(state.civilizations.vassal).diplomacy.vassalage);
    expect(restored.pendingDiplomacyRequests).toEqual(state.pendingDiplomacyRequests);
    expect(fixtureValue(restored.civilizations.vassal).diplomacy.atWarWith).not.toContain('overlord');
  });
});


it('charges no tribute at exactly zero income after outpost upkeep', () => {
  const state = workingStateOf(normalizeLoadedState(makeVassalageFixture())); state.defensiveLeagues = [];
  for (const civ of ownedAll(state.civilizations)) civ.gold = 1000;
  const baseline = processTurn(state, new EventBus());
  const income = getEconomyStatusForCiv(baseline, 'vassal').grossGoldIncome;
  expect(income % 2).toBe(0);
  const sites = Object.values(owned(state, 'map').tiles).filter(tile => tile.owner === null).slice(0, income / 2);
  expect(sites.length * 2).toBe(income);
  for (const tile of sites) { tile.owner = 'vassal'; tile.improvement = 'resource_outpost'; tile.improvementTurnsLeft = 0; }
  const pending = applyDiplomaticAction(state, 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state;
  const waiting = processTurn(pending, new EventBus());
  const paid = processTurn(accept(pending), new EventBus());
  expect(getEconomyStatusForCiv(waiting, 'vassal').grossGoldIncome).toBe(0);
  expect(fixtureValue(paid.civilizations.vassal).gold).toBe(fixtureValue(waiting.civilizations.vassal).gold);
  expect(fixtureValue(paid.civilizations.overlord).gold).toBe(fixtureValue(waiting.civilizations.overlord).gold);
});
