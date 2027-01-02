import { published, announced } from '@/kernel/event-bus';
import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { isAtWar } from '@/domain/civs/diplomacy.queries';
import { enqueuePeaceRequest } from '@/domain/diplomacy/diplomacy-requests.commands';
import { declareMajorWar, makeMajorPeace, applyVassalageWarConsequences, proposeTreatyAgreement, acceptDiplomaticRequest } from '@/domain/diplomacy/diplomacy.commands';
import { acceptVassalage } from '@/domain/diplomacy/diplomacy-vassal.rules';
import { releaseVassal } from '@/domain/diplomacy/diplomacy-vassalage.commands';
import { setMinorCivWarState } from '@/domain/minor-civs/minor-civ-actions.commands';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { assertBilateralWar } from '../helpers/save-state-invariants';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

// #1054 — an overlord controls its vassal's war and peace (a vassal is blocked
// from both `declare_war` and `request_peace`). Under that model, a war a vassal
// is in must not outlive its overlord's participation: when an overlord makes
// peace with an enemy, every one of its vassals at war with that enemy makes
// peace too (bilaterally). Design decision: bloc-wide peace, no persisted
// provenance (Option A).

function newGame(seed: string): GameState {
  return createNewGame({
    civType: 'generic', seed, mapSize: 'large', opponentCount: 3, gameTitle: 'vassal-war-exit',
  });
}

function majorIds(state: GameState, n: number): string[] {
  const ids = Object.keys(state.civilizations);
  if (ids.length < n) throw new Error(`need >=${n} major civs, got ${ids.length}`);
  return ids.slice(0, n);
}

/** Splice a vassalage link in and run the war-consequence propagation, the way
 *  commitVassalageAgreement does, without the eligibility gate. */
function vassalize(state: GameState, vassalId: string, overlordId: string, bus = new EventBus()): GameState {
  const { vassalState, overlordState } = acceptVassalage(
    fixtureValue(state.civilizations[vassalId]).diplomacy,
    fixtureValue(state.civilizations[overlordId]).diplomacy,
    vassalId, overlordId, state.turn,
  );
  const after: GameState = {
    ...state,
    civilizations: {
      ...state.civilizations,
      [vassalId]: { ...fixtureValue(state.civilizations[vassalId]), diplomacy: vassalState },
      [overlordId]: { ...fixtureValue(state.civilizations[overlordId]), diplomacy: overlordState },
    },
  };
  return published(bus, applyVassalageWarConsequences(state, after));
}

function atWar(state: GameState, a: string, b: string): boolean {
  return isAtWar(fixtureValue(state.civilizations[a]).diplomacy, b);
}

describe('#1054 vassal leaves a war when its overlord makes peace', () => {
  it('O declares on E, V vassalizes and is auto-joined, then O/E peace removes V from the war', () => {
    let state = newGame('1054-basic');
    const [O, V, E] = majorIds(state, 3);

    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    expect(atWar(state, fixtureValue(O), fixtureValue(E))).toBe(true);

    state = vassalize(state, fixtureValue(V), fixtureValue(O));
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(true); // auto-joined
    expect(atWar(state, fixtureValue(E), fixtureValue(V))).toBe(true);

    state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state;

    expect(atWar(state, fixtureValue(O), fixtureValue(E))).toBe(false);
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(false); // #1054: vassal follows the overlord out
    expect(atWar(state, fixtureValue(E), fixtureValue(V))).toBe(false); // bilateral
    assertBilateralWar(state);
  });

  it('works when the vassal belongs to the OTHER peace party', () => {
    let state = newGame('1054-other-side');
    const [O, V, E] = majorIds(state, 3);

    state = declareMajorWar(state, fixtureValue(E), fixtureValue(O)).state; // E at war with O
    state = vassalize(state, fixtureValue(V), fixtureValue(O));
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(true);

    // peace initiated naming E first — reconciliation must still find O's vassal
    state = makeMajorPeace(state, fixtureValue(E), fixtureValue(O)).state;

    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(false);
    expect(atWar(state, fixtureValue(E), fixtureValue(V))).toBe(false);
    assertBilateralWar(state);
  });

  it('the AI-consent peace path (proposeTreatyAgreement) also frees the vassal', () => {
    let state = newGame('1054-ai-consent');
    const [O, V, E] = majorIds(state, 3);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V), fixtureValue(O));

    // make E an AI that will consent to peace (relationship high enough)
    owned(state.civilizations, fixtureValue(E)).isHuman = false;
    ownedDiplomacy(owned(state.civilizations, fixtureValue(E))).relationships[fixtureValue(O)] = 60;
    state = proposeTreatyAgreement(state, fixtureValue(O), fixtureValue(E), 'peace').state;

    expect(atWar(state, fixtureValue(O), fixtureValue(E))).toBe(false); // consent granted
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(false);
    assertBilateralWar(state);
  });

  it('the human-accepted peace-request path (acceptDiplomaticRequest) also frees the vassal', () => {
    let state = newGame('1054-human-accept');
    const [O, V, E] = majorIds(state, 3);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V), fixtureValue(O));

    owned(state.civilizations, fixtureValue(O)).isHuman = true; // O queues the request, E's human accepts
    const bus = new EventBus();
    state = published(bus, enqueuePeaceRequest(state, fixtureValue(E), fixtureValue(O)));
    const req = state.pendingDiplomacyRequests!.find(r => r.type === 'peace');
    state = announced(bus, acceptDiplomaticRequest(state, fixtureValue(O), req!.id)).state;

    expect(atWar(state, fixtureValue(O), fixtureValue(E))).toBe(false);
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(false);
    assertBilateralWar(state);
  });

  it('emits diplomacy:vassal-auto-peace for each freed vassal', () => {
    let state = newGame('1054-event');
    const [O, V, E] = majorIds(state, 3);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V), fixtureValue(O));

    const bus = new EventBus();
    const spy = vi.fn();
    bus.on('diplomacy:vassal-auto-peace', spy);
    state = published(bus, makeMajorPeace(state, fixtureValue(O), fixtureValue(E)));

    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ vassalId: V, overlordId: O, targetCivId: E }));
  });

  describe('negative cases — reconciliation is scoped to the peace pair only', () => {
    it('a vassal war with a THIRD party the overlord is not making peace with is untouched', () => {
      let state = newGame('1054-third-party');
      const [O, V, E, F] = majorIds(state, 4);
      state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
      state = declareMajorWar(state, fixtureValue(O), fixtureValue(F)).state;
      state = vassalize(state, fixtureValue(V), fixtureValue(O)); // V auto-joins both O↔E and O↔F

      state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state;

      expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(false); // freed
      expect(atWar(state, fixtureValue(V), fixtureValue(F))).toBe(true);  // O still at war with F — untouched
      expect(atWar(state, fixtureValue(O), fixtureValue(F))).toBe(true);
      assertBilateralWar(state);
    });

    it('an unrelated overlord war (no vassal involved) is untouched', () => {
      let state = newGame('1054-unrelated-overlord');
      const [O, V, E, F] = majorIds(state, 4);
      state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
      state = declareMajorWar(state, fixtureValue(O), fixtureValue(F)).state;
      state = vassalize(state, fixtureValue(V), fixtureValue(O));

      state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state;

      expect(atWar(state, fixtureValue(O), fixtureValue(F))).toBe(true);
      expect(atWar(state, fixtureValue(V), fixtureValue(F))).toBe(true);
    });

    it('a war between two civs where neither is an overlord of the other reconciles nothing extra', () => {
      let state = newGame('1054-plain');
      const [A, B] = majorIds(state, 2);
      state = declareMajorWar(state, fixtureValue(A), fixtureValue(B)).state;
      const before = JSON.parse(JSON.stringify(state)) as GameState;
      state = makeMajorPeace(state, fixtureValue(A), fixtureValue(B)).state;
      // only the A/B pair changed
      expect(atWar(state, fixtureValue(A), fixtureValue(B))).toBe(false);
      for (const id of Object.keys(state.civilizations)) {
        if (id === A || id === B) continue;
        expect(fixtureValue(state.civilizations[id]).diplomacy.atWarWith)
          .toEqual(fixtureValue(before.civilizations[id]).diplomacy.atWarWith);
      }
    });
  });

  it('repeated peace / reconciliation is idempotent', () => {
    let state = newGame('1054-idempotent');
    const [O, V, E] = majorIds(state, 3);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V), fixtureValue(O));

    state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state;
    const once = JSON.parse(JSON.stringify(state)) as GameState;
    state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state; // no-op — already at peace
    expect(JSON.parse(JSON.stringify(state))).toEqual(once);
  });

  it('survives a real save/reload boundary', () => {
    let state = newGame('1054-save-load');
    const [O, V, E] = majorIds(state, 3);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V), fixtureValue(O));
    state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state;

    const reloaded = normalizeLoadedState(JSON.parse(JSON.stringify(state)) as GameState);
    expect(atWar(reloaded, fixtureValue(V), fixtureValue(E))).toBe(false);
    expect(atWar(reloaded, fixtureValue(E), fixtureValue(V))).toBe(false);
    assertBilateralWar(reloaded);
  });

  it('hot seat: reconciliation is simulation-authoritative and the notice reaches only the vassal seat', () => {
    let state = createHotSeatGame({
      playerCount: 3,
      mapSize: 'large',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
        { name: 'Carol', slotId: 'player-3', civType: 'greece', isHuman: true },
      ],
    }, '1054-hotseat');
    const O = 'player-1', V = 'player-2', enemyId = 'player-3';

    state = workingStateOf(declareMajorWar(state, O, enemyId).state);
    state = workingStateOf(vassalize(state, V, O));
    expect(atWar(state, V, enemyId)).toBe(true);

    const bus = new EventBus();
    const notices: Array<{ civId: string }> = [];
    bus.on('diplomacy:vassal-auto-peace', e => notices.push({ civId: e.vassalId }));

    // current viewer is player-1; reconciliation must not depend on that
    state.currentPlayer = 'player-1';
    state = workingStateOf(published(bus, makeMajorPeace(state, O, enemyId)));

    expect(atWar(state, V, enemyId)).toBe(false);
    expect(atWar(state, enemyId, V)).toBe(false);
    expect(notices).toEqual([{ civId: V }]); // only the vassal seat
    assertBilateralWar(state);
  });

  // Sol review finding A: `applyVassalageWarConsequences` builds the full
  // bloc x bloc cross product on the way in (O-E, O-V2, V1-E, AND V1-V2).
  // Clearing only each principal's own vassals left the two sides' vassals
  // permanently at war with each other — neither can sue for peace and both
  // overlords are at peace. The exit must clear the same cross product.
  describe('both peace parties hold vassals (bloc x bloc)', () => {
    function twoBlocsAtWar(seed: string) {
      let state = createNewGame({
        civType: 'generic', seed, mapSize: 'large', opponentCount: 4, gameTitle: 'vassal-war-exit',
      });
      const [O, V1, E, V2] = majorIds(state, 4);
      state = workingStateOf(vassalize(state, fixtureValue(V1), fixtureValue(O)));
      state = workingStateOf(vassalize(state, fixtureValue(V2), fixtureValue(E)));
      state = workingStateOf(declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state);
      return { state, O, V1, E, V2 };
    }

    it('the join really does create the vassal-vs-vassal war pair', () => {
      const { state, V1, V2 } = twoBlocsAtWar('1054-bloc-join');
      expect(atWar(state, fixtureValue(V1), fixtureValue(V2))).toBe(true);
      expect(atWar(state, fixtureValue(V2), fixtureValue(V1))).toBe(true);
    });

    it('peace between the overlords clears every cross-bloc pair, including vassal-vs-vassal', () => {
      let { state, O, V1, E, V2 } = twoBlocsAtWar('1054-bloc-peace');
      state = workingStateOf(makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state);

      for (const [x, y] of [[O, E], [O, V2], [V1, E], [V1, V2]] as const) {
        expect(atWar(state, fixtureValue(x), fixtureValue(y)), `${x} should not be at war with ${y}`).toBe(false);
        expect(atWar(state, fixtureValue(y), fixtureValue(x)), `${y} should not be at war with ${x}`).toBe(false);
      }
      assertBilateralWar(state);
    });

    it('notifies each freed vassal naming its OWN overlord', () => {
      let { state, O, V1, E, V2 } = twoBlocsAtWar('1054-bloc-events');
      const bus = new EventBus();
      const seen: Array<{ vassalId: string; overlordId: string; targetCivId: string }> = [];
      bus.on('diplomacy:vassal-auto-peace', e => seen.push(e));
      state = workingStateOf(published(bus, makeMajorPeace(state, fixtureValue(O), fixtureValue(E))));

      // V1 hears about its overlord O; V2 hears about its overlord E — never swapped.
      expect(seen.filter(e => e.vassalId === V1).every(e => e.overlordId === O)).toBe(true);
      expect(seen.filter(e => e.vassalId === V2).every(e => e.overlordId === E)).toBe(true);
      // the vassal-vs-vassal pair notifies both sides
      expect(seen).toEqual(expect.arrayContaining([
        { vassalId: V1, overlordId: O, targetCivId: V2 },
        { vassalId: V2, overlordId: E, targetCivId: V1 },
      ]));
      // the principals are not reported as vassals of anyone
      expect(seen.some(e => e.vassalId === O || e.vassalId === E)).toBe(false);
    });
  });

  // Sol review finding B: the same stranding with a city-state counterparty.
  // setMinorCivWarState's war branch runs applyVassalageWarConsequences (so the
  // vassal is dragged in) but its peace branch did not undo it.
  describe('city-state wars inherited from the overlord', () => {
    function overlordAtWarWithCityState(seed: string) {
      let state = createNewGame({
        civType: 'generic', seed, mapSize: 'large', opponentCount: 3, gameTitle: 'vassal-war-exit',
      });
      const [O, V] = majorIds(state, 2);
      const mcId = Object.keys(state.minorCivs)[0]!;
      state = workingStateOf(setMinorCivWarState(state, fixtureValue(O), mcId, true).state);
      state = workingStateOf(vassalize(state, fixtureValue(V), fixtureValue(O)));
      return { state, O, V, mcId };
    }

    it('a vassal cannot sue a city-state for peace itself — which is what makes stranding possible', () => {
      const { state, V, mcId } = overlordAtWarWithCityState('1054-mc-blocked');
      const attempt = setMinorCivWarState(state, fixtureValue(V), mcId, false);
      expect(attempt.ok).toBe(false);
      expect(attempt.reason).toMatch(/overlord controls war and peace/i);
    });

    it("the overlord's peace with a city-state frees its vassals from that war too", () => {
      let { state, O, V, mcId } = overlordAtWarWithCityState('1054-mc-peace');
      expect(fixtureValue(state.civilizations[fixtureValue(V)]).diplomacy.atWarWith).toContain(mcId); // dragged in

      const bus = new EventBus();
      const seen: string[] = [];
      bus.on('diplomacy:vassal-auto-peace', e => seen.push(e.vassalId));
      state = workingStateOf(announced(bus, setMinorCivWarState(state, fixtureValue(O), mcId, false)).state);

      expect(fixtureValue(state.civilizations[fixtureValue(O)]).diplomacy.atWarWith).not.toContain(mcId);
      expect(fixtureValue(state.civilizations[fixtureValue(V)]).diplomacy.atWarWith).not.toContain(mcId);
      // bilateral on the city-state's side as well
      expect(fixtureValue(state.minorCivs[mcId]).diplomacy.atWarWith).not.toContain(O);
      expect(fixtureValue(state.minorCivs[mcId]).diplomacy.atWarWith).not.toContain(V);
      expect(seen).toEqual([V]);
      assertBilateralWar(state);
    });
  });

  // Sol review finding C (verified NOT a defect, pinned so it stays that way):
  // a released vassal keeps the inherited war, but regains the agency to end it.
  it('a released vassal keeps its inherited war but can immediately make its own peace', () => {
    let state = newGame('1054-release');
    const [O, V, E] = majorIds(state, 3);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V), fixtureValue(O));
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(true);

    state = releaseVassal(state, fixtureValue(O), fixtureValue(V)).state;
    expect(fixtureValue(state.civilizations[fixtureValue(V)]).diplomacy.vassalage.overlord).toBeNull();
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(true); // still its war — not stranded, just owned

    state = makeMajorPeace(state, fixtureValue(V), fixtureValue(E)).state; // agency restored
    expect(atWar(state, fixtureValue(V), fixtureValue(E))).toBe(false);
    assertBilateralWar(state);
  });

  it('a two-vassal overlord frees both vassals', () => {
    let state = newGame('1054-two-vassals');
    const [O, V1, V2, E] = majorIds(state, 4);
    state = declareMajorWar(state, fixtureValue(O), fixtureValue(E)).state;
    state = vassalize(state, fixtureValue(V1), fixtureValue(O));
    state = vassalize(state, fixtureValue(V2), fixtureValue(O));
    expect(atWar(state, fixtureValue(V1), fixtureValue(E))).toBe(true);
    expect(atWar(state, fixtureValue(V2), fixtureValue(E))).toBe(true);

    state = makeMajorPeace(state, fixtureValue(O), fixtureValue(E)).state;

    expect(atWar(state, fixtureValue(V1), fixtureValue(E))).toBe(false);
    expect(atWar(state, fixtureValue(V2), fixtureValue(E))).toBe(false);
    assertBilateralWar(state);
  });

  it('war and peace transitions return vassal auto-war and auto-peace events directly without a bus', () => {
    let state = newGame('2358-war-peace-events');
    const [O, V, E] = majorIds(state, 3);
    state = vassalize(state, fixtureValue(V), fixtureValue(O));

    const warOutcome = declareMajorWar(state, fixtureValue(O), fixtureValue(E));
    expect(warOutcome.events).toEqual([
      { type: 'diplomacy:vassal-auto-war', data: { vassalId: V, overlordId: O, targetCivId: E } },
    ]);

    const peaceOutcome = makeMajorPeace(warOutcome.state, fixtureValue(O), fixtureValue(E));
    expect(peaceOutcome.events).toContainEqual({
      type: 'diplomacy:vassal-auto-peace',
      data: { vassalId: V, overlordId: O, targetCivId: E },
    });

    const mcId = fixtureValue(Object.keys(peaceOutcome.state.minorCivs)[0]);
    const mcWar = setMinorCivWarState(peaceOutcome.state, fixtureValue(O), mcId, true);
    expect(mcWar.events).toContainEqual({
      type: 'diplomacy:vassal-auto-war',
      data: { vassalId: V, overlordId: O, targetCivId: mcId },
    });

    const mcPeace = setMinorCivWarState(mcWar.state, fixtureValue(O), mcId, false);
    expect(mcPeace.events).toEqual([
      { type: 'diplomacy:vassal-auto-peace', data: { vassalId: V, overlordId: O, targetCivId: mcId } },
    ]);
  });
});
