import { describe, it } from 'vitest';
import type { GameState } from '@/core/types';
import { buildGrandContestPanelView } from '@/systems/grand-contest-presentation';
import { expectHotSeatDifferential, expectViewerSafety, type ViewerSurface } from '../helpers/viewer-safety';
import { ERA_8_TECHS, createContestGame, entrant, majorIds, setActiveContest } from '../helpers/grand-contest-fixture';

/**
 * #1693: the contest panel shows a seat its own live gift and everyone else's published standing. A rival's gift this
 * round is not the seat's to see until round end publishes it.
 */

const surface: ViewerSurface<GameState, ReturnType<typeof buildGrandContestPanelView>> = {
  name: 'grand contest panel',
  project: (state, viewerId) => buildGrandContestPanelView(state, viewerId),
};

function world(): { state: GameState; a: string; b: string; c: string } {
  const state = createContestGame('grand-contest-viewer-safety');
  const [a, b, c] = majorIds(state) as [string, string, string];
  for (const id of [a, b, c]) {
    setTechs(state, id);
    state.civilizations[id] = { ...state.civilizations[id]!, knownCivilizations: [a, b, c].filter(other => other !== id) };
  }
  setActiveContest(state, 'grand-exhibition', {
    closesAfterTurn: state.turn + 6,
    entrants: [entrant(a, 1000, 0, state.turn), entrant(b, 1000, 0, state.turn), entrant(c, 1000, 0, state.turn)],
  });
  const contest = Object.values(state.grandContests!.active)[0]!;
  contest.published = { [a]: { share: 0, medal: null }, [b]: { share: 0, medal: null }, [c]: { share: 0, medal: null } };
  return { state, a, b, c };
}

function setTechs(state: GameState, civId: string): void {
  const civ = state.civilizations[civId]!;
  state.civilizations[civId] = { ...civ, techState: { ...civ.techState, completed: [...ERA_8_TECHS] } };
}

const contestOf = (state: GameState) => Object.values(state.grandContests!.active)[0]!;

describe('Grand Contest panel viewer safety (#1693)', () => {
  it("a rival's live gift is hidden until round end publishes it", () => {
    const { state, a, b } = world();
    expectViewerSafety(surface, {
      world: state,
      viewerId: a,
      hidden: [{
        label: `${b} donates 400 this round (not yet published)`,
        apply: w => { const c = contestOf(w); c.entrants[b] = { ...c.entrants[b]!, donated: 400, lastDonationTurn: w.turn }; },
      }],
      earned: [{
        label: `round end publishes ${b}'s 40% share`,
        apply: w => { contestOf(w).published[b] = { share: 0.4, medal: 'silver' }; },
      }],
    });
  });

  it("an unmet civ's entry and standing never reach the panel; meeting it does", () => {
    const { state, a, b, c } = world();
    state.civilizations[a] = { ...state.civilizations[a]!, knownCivilizations: [b] };
    state.civilizations[c] = { ...state.civilizations[c]!, knownCivilizations: [b] };
    expectViewerSafety(surface, {
      world: state,
      viewerId: a,
      hidden: [
        { label: `unmet ${c}'s published standing rises to gold`, apply: w => { contestOf(w).published[c] = { share: 0.6, medal: 'gold' }; } },
        {
          label: `unmet ${c} leaves the contest`,
          apply: w => {
            const contest = contestOf(w);
            delete contest.entrants[c];
            delete contest.published[c];
          },
        },
      ],
      earned: [{
        label: `${a} meets ${c}`,
        apply: w => { w.civilizations[a] = { ...w.civilizations[a]!, knownCivilizations: [b, c] }; },
      }],
    });
  });

  it("hot seat: a seat's own gift reaches that seat and not the other", () => {
    const { state, a, b } = world();
    expectHotSeatDifferential(surface, {
      world: state,
      viewers: [a, b],
      knownOnlyTo: b,
      mutation: {
        label: `${b} donates 300 on its own turn`,
        apply: w => {
          const c = contestOf(w);
          c.entrants[b] = { ...c.entrants[b]!, donated: 300, lastDonationTurn: w.turn };
          w.civilizations[b] = { ...w.civilizations[b]!, gold: w.civilizations[b]!.gold - 300 };
        },
      },
    });
  });
});
