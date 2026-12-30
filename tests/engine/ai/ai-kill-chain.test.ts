import { describe, expect, it } from 'vitest';
import type { City, GameState, Unit } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import type { Post } from '@/engine/ai/ai-city-watch';
import { BEAM_WIDTH, bestChain, type ChainContext, type ChainTarget, type KillChain } from '@/engine/ai/ai-kill-chain';
import { createKillMatrix, type KillMatrix } from '@/engine/ai/ai-kill-matrix';
import { createOperationalRouting, getKnownMoves } from '@/engine/ai/ai-operational-routing';
import { exposureAt } from '@/engine/ai/ai-tactics-ranking';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { cityWorth } from '@/engine/ai/ai-value-model';
import { hexKey } from '@/kernel/hex-utils';
import { resolveUnitVsUnitAttack } from '@/domain/combat/attack-targeting.queries';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece, type SceneOptions } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(pieces: Piece[], options: Partial<SceneOptions> = {}): WorkingState {
  return scene({ player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [at(9, 9)] }, ...options, pieces });
}

/** Every unit has a safe place to go instead, unless a test says otherwise. */
function contextOf(state: GameState, more: Partial<ChainContext> = {}): ChainContext {
  const routing = createOperationalRouting();
  return {
    state, actorId: ME, routing, threats: createThreatMap(state, ME, routing),
    matrix: createKillMatrix(ME), width: BEAM_WIDTH.standard, delay: () => 0, quiet: () => 0, retreatHealth: 0, postOf: () => undefined,
    stances: unit => [unit.position, ...getKnownMoves(state, unit, routing).actable],
    movementLeftAt: (unit, hex) => getKnownMoves(state, unit, routing).movementLeft.get(hexKey(hex)) ?? 0,
    ...more,
  };
}

const unitsOf = (state: GameState, owner: string): Unit[] => Object.values(state.units).filter(unit => unit.owner === owner);
/** The tile `q,r` with whoever of the enemy stands on it. */
const targetAt = (state: GameState, q: number, r: number, more: Partial<ChainTarget> = {}): ChainTarget => ({
  position: at(q, r), foes: unitsOf(state, 'player').filter(unit => hexKey(unit.position) === `${q},${r}`), opens: 0, ...more,
});
const chainOn = (state: GameState, target: ChainTarget, context = contextOf(state)): KillChain | null =>
  bestChain(context, unitsOf(state, ME), target);
const blows = (chain: KillChain | null): string[] => (chain?.steps ?? []).map(step => `${step.unitId} ${step.action.kind}`);

describe('the best joint attack on a tile (#2308)', () => {
  it('sends several units at one enemy, each once, and is worth more than any of them alone', () => {
    const mine = [piece('a', 'swordsman', ME, at(4, 5)), piece('b', 'swordsman', ME, at(6, 5)), piece('c', 'swordsman', ME, at(5, 6))];
    const foe = piece('foe', 'swordsman', 'player', at(5, 5));
    const together = chainOn(board([...mine, foe]), targetAt(board([...mine, foe]), 5, 5));
    const strikers = (together?.steps ?? []).map(step => step.unitId);
    expect(strikers.length).toBeGreaterThan(1);
    expect(new Set(strikers).size).toBe(strikers.length);
    const alone = board([fixtureValue(mine[0]), foe]);
    expect(fixtureValue(together ?? undefined).worth).toBeGreaterThan(chainOn(alone, targetAt(alone, 5, 5))?.worth ?? 0);
  });

  it('opens with the archers and closes with the line', () => {
    const state = board([
      piece('sword', 'swordsman', ME, at(4, 5)), piece('bow', 'archer', ME, at(5, 7)),
      piece('foe', 'swordsman', 'player', at(5, 5), 70),
    ]);
    expect(blows(chainOn(state, targetAt(state, 5, 5)))).toEqual(['bow attack', 'sword attack']);
  });

  it('walks into the city it opens', () => {
    const state = board([
      piece('a', 'swordsman', ME, at(4, 5)), piece('b', 'swordsman', ME, at(6, 5)), piece('c', 'swordsman', ME, at(5, 6)),
      piece('guard', 'warrior', 'player', at(5, 5), 40),
    ], { player: { cities: [at(5, 5)], atWarWith: [ME] } });
    const city = fixtureValue(Object.values(state.cities).find(candidate => candidate.owner === 'player'));
    const chain = chainOn(state, targetAt(state, 5, 5, { city }));
    expect(blows(chain)[0]).toMatch(/attack$/);
    expect(fixtureValue(chain ?? undefined).worth).toBeGreaterThan(cityWorth(city) / 2);
    // An empty city needs no blow first.
    delete state.units['guard'];
    expect(blows(chainOn(state, targetAt(state, 5, 5, { city })))[0]).toMatch(/capture-city$/);
  });

  // lh-veteran-small round 260: a cannon with half a point left was sent into an open city beside it and refused (#2310).
  it('sends nobody into a city without the movement for the last step', () => {
    const open = (movementPointsLeft: number, from = at(4, 5)) => {
      const state = board([piece('mine', 'swordsman', ME, from)], { player: { cities: [at(5, 5)], atWarWith: [ME] } });
      state.units['mine'] = { ...fixtureValue(state.units['mine']), movementPointsLeft };
      const city = fixtureValue(Object.values(state.cities).find(candidate => candidate.owner === 'player'));
      return blows(chainOn(state, targetAt(state, 5, 5, { city })));
    };
    expect(open(1)).toEqual(['mine capture-city']);
    expect(open(0.5)).toEqual([]);
    // From one tile further out: one point to come beside it, and the rest for the step in.
    expect(open(2, at(3, 5))).toEqual(['mine capture-city']);
    expect(open(1.5, at(3, 5))).toEqual([]);
  });

  /** Bases `id` in the city that stands on its tile. */
  function based(state: WorkingState, id: string): WorkingState {
    const unit = fixtureValue(state.units[id]);
    const city = fixtureValue(Object.values(state.cities).find(({ position }) => hexKey(position) === hexKey(unit.position)));
    state.cities[city.id] = { ...city, buildings: ['airfield'] };
    state.units[id] = { ...unit, airBase: { kind: 'city', cityId: city.id } };
    return state;
  }
  const AIRFIELD: Partial<SceneOptions> = { ai: { cities: [at(8, 5)] } };

  it('opens from the air, where nothing on the ground answers', () => {
    const pieces = [piece('wing', 'bomber', ME, at(8, 5)), piece('foe', 'swordsman', 'player', at(5, 5))];
    const alone = based(board(pieces, AIRFIELD), 'wing');
    const strike = chainOn(alone, targetAt(alone, 5, 5));
    expect(blows(strike)).toEqual(['wing air-strike']);
    // It leaves its base for nobody to strike back at: the blow costs nothing, however strong the enemy is.
    expect(fixtureValue(strike ?? undefined).worth).toBeGreaterThan(0);
    const state = based(board([...pieces, piece('sword', 'swordsman', ME, at(4, 5))], AIRFIELD), 'wing');
    expect(blows(chainOn(state, targetAt(state, 5, 5)))).toEqual(['wing air-strike', 'sword attack']);
  });

  it('bombs the city from the air, and not the guard inside it', () => {
    const state = based(board([
      piece('wing', 'bomber', ME, at(8, 5)), piece('sword', 'swordsman', ME, at(4, 5)), piece('guard', 'warrior', 'player', at(5, 5)),
    ], { ...AIRFIELD, player: { cities: [at(5, 5)], atWarWith: [ME] } }), 'wing');
    const city = fixtureValue(Object.values(state.cities).find(candidate => candidate.owner === 'player'));
    const target = targetAt(state, 5, 5, { city });
    const chain = chainOn(state, target);
    expect(blows(chain)[0]).toBe('wing air-strike');
    // Without anybody on the ground to follow it up, the guard still stands and the city with it.
    const wingOnly = bestChain(contextOf(state), [fixtureValue(state.units['wing'])], target);
    expect(blows(wingOnly)).toEqual(['wing air-strike']);
    expect(fixtureValue(wingOnly ?? undefined).worth).toBeLessThan(fixtureValue(chain ?? undefined).worth);
  });

  it('leaves alone what it would only bleed on, unless staying out of it is as dangerous', () => {
    const state = board([piece('mine', 'warrior', ME, at(4, 5)), piece('foe', 'tank', 'player', at(5, 5))]);
    expect(chainOn(state, targetAt(state, 5, 5))).toBeNull();
    const context = contextOf(state);
    const cornered = contextOf(state, { quiet: unit => exposureAt(context, unit, unit.position) });
    expect(chainOn(state, targetAt(state, 5, 5), cornered)).not.toBeNull();
  });

  it('spends a unit below its retreat line only to finish an enemy off', () => {
    const river = { tiles: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`4,${r}`, { terrain: 'coast' as const }])) };
    const chain = (foe: number, retreatHealth: number) => {
      // Water keeps the enemy off the archer, so a shot costs nothing but the rest it should have.
      const state = board([piece('bow', 'archer', ME, at(3, 5), 30), piece('foe', 'warrior', 'player', at(5, 5), foe)], river);
      return chainOn(state, targetAt(state, 5, 5), contextOf(state, { retreatHealth }));
    };
    expect(chain(100, 0)).not.toBeNull();
    expect(chain(100, 40)).toBeNull();
    expect(chain(10, 40)).not.toBeNull();
  });

  describe('with a guard that has a city to keep (#2308)', () => {
    const HOME = at(2, 5);
    const chainWith = (pieces: Piece[], q: number, postIn: (city: City) => Post | undefined, more: Partial<ChainContext> = {}): KillChain | null => {
      const state = board(pieces, { ai: { cities: [HOME] } });
      const post = postIn(fixtureValue(Object.values(state.cities).find(candidate => candidate.owner === ME)));
      return chainOn(state, targetAt(state, q, 5), contextOf(state, { postOf: () => post, ...more }));
    };
    const guarded = (pieces: Piece[], q: number, raiders: string[], more: Partial<ChainContext> = {}): KillChain | null =>
      chainWith(pieces, q, city => (raiders.length > 0 ? { city, raiders: new Set(raiders), worth: 8, atStake: 8 } : undefined), more);

    it('leaves the city only for a fight that rids it of everybody who could walk in', () => {
      // Three tiles off: the archer has to step out to reach it.
      const pieces = [piece('guard', 'archer', ME, HOME), piece('weak', 'warrior', 'player', at(5, 5), 10), piece('other', 'swordsman', 'player', at(0, 9))];
      expect(blows(guarded(pieces, 5, ['weak']))).toEqual(['guard attack']);
      expect(guarded(pieces, 5, ['weak', 'other'])).toBeNull();
    });

    it('leaves one that no enemy in view could enter for a fight worth more than the risk, and for no other', () => {
      const pieces = [piece('guard', 'archer', ME, HOME), piece('weak', 'warrior', 'player', at(5, 5), 10)];
      const watched = (worth: number) => chainWith(pieces, 5, city => ({ city, raiders: new Set(), worth, atStake: worth }));
      expect(blows(watched(1))).toEqual(['guard attack']);
      expect(watched(20)).toBeNull();
    });

    // #2570: only the two best tiles to strike from were kept, and the city was often not one of them.
    it('may strike from its city, however many better tiles there are', () => {
      const pieces = [piece('guard', 'archer', ME, HOME), piece('raider', 'warrior', 'player', at(3, 5), 40), piece('other', 'swordsman', 'player', at(0, 9))];
      const delay = (_: unknown, hex: { q: number; r: number }) => (hexKey(hex) === hexKey(HOME) ? 3 : 0);
      const from = (chain: KillChain | null) => (chain?.steps ?? []).map(step => hexKey(step.from));
      expect(from(guarded(pieces, 3, ['raider', 'other'], { delay }))).toEqual([hexKey(HOME)]);
      expect(from(guarded(pieces, 3, [], { delay }))).not.toEqual([hexKey(HOME)]);
    });

    it('strikes from inside the city at no cost, but for the chance that it falls there', () => {
      // Staying out of the fight would cost it as much, so it is willing to take a risk.
      const inside = { stances: () => [HOME], quiet: () => 10 };
      const worth = (guard: Piece, foe: Piece, raiders: string[]): number => guarded([guard, foe], foe.at.q, raiders, inside)?.worth ?? 0;
      const [archer, far] = [piece('guard', 'archer', ME, HOME), piece('raider', 'warrior', 'player', at(4, 5))];
      expect(worth(archer, far, [])).toBeGreaterThan(0);
      expect(worth(archer, far, ['raider', 'other'])).toBe(worth(archer, far, []));
      const [hurt, near] = [piece('guard', 'swordsman', ME, HOME, 15), piece('raider', 'swordsman', 'player', at(3, 5))];
      expect(worth(hurt, near, [])).toBeGreaterThan(0);
      expect(worth(hurt, near, ['raider', 'other'])).toBeLessThan(worth(hurt, near, []));
    });

    it('does not spend on a blow the health it needs to hold the city (#2310)', () => {
      const inside = { stances: () => [HOME], quiet: () => 10 };
      const lost = (health: number): number => {
        const pieces = [piece('guard', 'swordsman', ME, HOME, health), piece('raider', 'swordsman', 'player', at(3, 5))];
        const worth = (raiders: string[]) => guarded(pieces, 3, raiders, inside)?.worth ?? 0;
        return worth([]) - worth(['raider']);
      };
      expect(lost(100)).toBeLessThan(0.5);
      expect(lost(45)).toBeGreaterThan(1);
    });
  });

  it('strikes the enemy that answers for the tile, however little separates it from the next', () => {
    // One point of health decides who that is, and any other target is refused.
    for (const [first, second] of [[99, 100], [100, 99]] as const) {
      const state = board([
        piece('mine', 'swordsman', ME, at(4, 5)), piece('foe-1', 'warrior', 'player', at(5, 5), first), piece('foe-2', 'warrior', 'player', at(5, 5), second),
      ]);
      const [step] = fixtureValue(chainOn(state, targetAt(state, 5, 5)) ?? undefined).steps;
      const target = step?.action.kind === 'attack' ? step.action.targetUnitId : undefined;
      expect(target).toBe(first > second ? 'foe-1' : 'foe-2');
      expect(resolveUnitVsUnitAttack(state, state.units['mine'], state.units[target ?? ''], { viewerId: ME, requireVisibility: true }).ok).toBe(true);
    }
  });

  it('counts the way a kill opens, and only when it can kill', () => {
    const worth = (health: number, opens: number): number => {
      const state = board([
        piece('a', 'spearman', ME, at(4, 5)), piece('b', 'spearman', ME, at(5, 6)), piece('foe', 'pikeman', 'player', at(5, 5), health),
      ]);
      return chainOn(state, targetAt(state, 5, 5, { opens }))?.worth ?? 0;
    };
    expect(worth(40, 4) - worth(40, 0)).toBeCloseTo(4, 0);
    expect(worth(100, 4)).toBe(0);
  });

  it('walks into an undefended camp', () => {
    const state = board([piece('mine', 'warrior', ME, at(4, 5))], { camps: [{ id: 'camp', at: at(5, 5) }] });
    const camp = fixtureValue(state.barbarianCamps['camp']);
    expect(blows(chainOn(state, targetAt(state, 5, 5, { camp })))).toEqual(['mine assault-camp']);
  });

  it('follows one chain on Explorer and four above it, and a wider search never finds less', () => {
    expect(BEAM_WIDTH).toEqual({ explorer: 1, standard: 4, veteran: 4 });
    const state = board([
      piece('a', 'swordsman', ME, at(4, 5)), piece('b', 'archer', ME, at(5, 7)), piece('c', 'archer', ME, at(3, 5)),
      piece('d', 'spearman', ME, at(6, 5)), piece('foe', 'swordsman', 'player', at(5, 5)), piece('second', 'archer', 'player', at(5, 5)),
    ]);
    const worth = (width: number) => chainOn(state, targetAt(state, 5, 5), contextOf(state, { width }))?.worth ?? 0;
    expect(worth(BEAM_WIDTH.explorer)).toBeLessThanOrEqual(worth(BEAM_WIDTH.standard));
  });

  it('asks for a bounded number of blows, however many units stand around', () => {
    const count = (size: number): number => {
      const crowd = Array.from({ length: size }, (_, index) => piece(`mine-${index}`, 'archer', ME, at(3 + (index % 5), 3 + Math.floor(index / 5))));
      const state = board([...crowd, piece('foe', 'swordsman', 'player', at(5, 8))]);
      const matrix = createKillMatrix(ME);
      let asked = 0;
      const counted: KillMatrix = { blow: (...args) => { asked += 1; return matrix.blow(...args); } };
      chainOn(state, targetAt(state, 5, 8), contextOf(state, { matrix: counted }));
      return asked;
    };
    // Eight strikers, two tiles each, four chains, eight blows long: the crowd behind them adds nothing.
    expect(count(20)).toBeLessThanOrEqual(8 * 2 * 4 * 8);
    expect(count(25)).toBeLessThanOrEqual(8 * 2 * 4 * 8);
  });
});
