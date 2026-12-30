import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameState, Unit } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import { buildBattleForecastView, type BattleForecastView } from '@/application/view-models/battle-forecast-projection';
import { expectHotSeatDifferential, expectViewerSafety, type ViewerSurface } from '../../helpers/viewer-safety';
import { calculateCombatStrengths } from '@/domain/combat/combat.queries';
import { buildCombatContextForDefender } from '@/domain/combat/combat-context.queries';
import { forecastCombat } from '@/domain/combat/battle-forecast.queries';
import { resolveCombatEra } from '@/domain/research/era-resolution.queries';
import { getEraAdvancementTechs, resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };

function world(): WorkingState {
  const state = createNewGame(undefined, 'battle-forecast', 'small');
  const [a, b] = Object.keys(state.civilizations);
  for (const q of [4, 5, 6, 7, 8]) {
    const tile = owned(state, 'map').tiles[hexKey({ q, r: 5 })]!;
    tile.terrain = 'grassland'; tile.owner = null; tile.hasRiver = false;
  }
  owned(state, 'map').rivers = [];
  const attacker = { ...createUnit('warrior', a!, { q: 5, r: 5 }, counters), id: 'atk' };
  const defender = { ...createUnit('swordsman', b!, { q: 6, r: 5 }, counters), id: 'def' };
  state.units = { atk: attacker, def: defender };
  owned(state.civilizations, a!).units = ['atk'];
  owned(state.civilizations, b!).units = ['def'];
  state.currentPlayer = a!;
  ownedDiplomacy(owned(state.civilizations, a!)).atWarWith = [b!];
  ownedDiplomacy(owned(state.civilizations, b!)).atWarWith = [a!];
  return state;
}

const [A, B] = Object.keys(createNewGame(undefined, 'battle-forecast', 'small').civilizations) as [string, string];

function viewOf(state: GameState, viewerId: string): BattleForecastView {
  const attackerOf = (id: string) => Object.values(state.units).find(u => u.owner === id)!;
  const defenderOf = (id: string) => Object.values(state.units).find(u => u.owner !== id)!;
  return buildBattleForecastView({
    state, viewerId, attacker: attackerOf(viewerId), defender: defenderOf(viewerId), ownerName: 'Rival',
  });
}

const surface: ViewerSurface<WorkingState, BattleForecastView> = { name: 'battle forecast', project: viewOf };

const eraTwoTechs = getEraAdvancementTechs(2).map(tech => tech.id);

function advanceRivalEra(state: GameState, rival: string): void {
  expect(resolveCivilizationEra(fixtureValue(state.civilizations[rival]).techState.completed)).toBe(1);
  owned(owned(state.civilizations, rival), 'techState').completed = [...eraTwoTechs];
  expect(resolveCivilizationEra(fixtureValue(state.civilizations[rival]).techState.completed)).toBe(2);
}

describe('battle forecast projection (#1135) is viewer-safe', () => {
  it('cannot infer the enemy research threshold from forecast HP', () => {
    const state = world();
    owned(owned(state.civilizations, A), 'techState').completed = [...eraTwoTechs];
    expectViewerSafety(surface, {
      world: state, viewerId: A,
      hidden: [{ label: 'the enemy privately reaches era two', apply: s => advanceRivalEra(s, B) }],
      earned: [{ label: 'the defender is visibly hurt', apply: s => { owned(s.units, 'def').health = 50; } }],
    });
  });
  it('hidden enemy facts never move the projection; earned facts do', () => {
    expectViewerSafety(surface, {
      world: world(),
      viewerId: A,
      hidden: [
        { label: 'the enemy researches a defending tech (steel-plate-armor)', apply: w => { owned(owned(w.civilizations, B), 'techState').completed.push('steel-plate-armor'); } },
        { label: 'the enemy unit is overextended / has hidden supply state', apply: w => { owned(w.units, 'def').landSupply = { state: 'severe', hostileUnsupportedTurns: 6, suppliedTurnsSinceRecovery: 0 }; } },
        { label: 'the enemy unit carries a depleted-fleet or worn-aircraft record', apply: w => { owned(w.units, 'def').navalOps = { awayTurns: 14 }; owned(w.units, 'def').airStrain = 7; } },
      ],
      earned: [
        { label: 'your own tech helps your attack (stone-weapons)', apply: w => { owned(owned(w.civilizations, A), 'techState').completed.push('stone-weapons'); } },
        { label: 'the defender stands on visible hills', apply: w => { owned(w, 'map').tiles[hexKey({ q: 6, r: 5 })]!.terrain = 'hills'; } },
        { label: 'the defender is visibly wounded', apply: w => { owned(w.units, 'def').health = 40; } },
      ],
    });
  });

  it('a concealed supporter does not leak; a visible one is shown', () => {
    const base = world();
    owned(owned(base.civilizations, A), 'visibility').tiles['6,4'] = 'visible';
    owned(owned(base.civilizations, A), 'visibility').tiles['7,5'] = 'visible';
    owned(base.civilizations, B).civType = 'lothlorien';
    owned(base, 'map').tiles[hexKey({ q: 7, r: 5 })]!.terrain = 'forest';
    const supporter = { ...createUnit('swordsman', B, { q: 7, r: 5 }, counters), id: 'sup' };
    expectViewerSafety(surface, {
      world: base,
      viewerId: A,
      hidden: [{ label: 'a forest-concealed enemy supporter appears behind the defender', apply: w => { w.units.sup = supporter; owned(w.civilizations, B).units.push('sup'); } }],
      earned: [{ label: 'a visible supporter stands where your own unit can see it', apply: w => {
        owned(w, 'map').tiles[hexKey({ q: 6, r: 4 })]!.terrain = 'grassland';
        w.units.sup2 = { ...createUnit('swordsman', B, { q: 6, r: 4 }, counters), id: 'sup2' }; owned(w.civilizations, B).units.push('sup2');
      } }],
    });
  });

  it.each(['fog', 'unexplored'] as const)('a supporter on a %s tile cannot change the damage forecast', visibility => {
    const base = world();
    owned(owned(base.civilizations, A), 'visibility').tiles['6,5'] = 'visible';
    owned(owned(base.civilizations, A), 'visibility').tiles['7,5'] = visibility;
    const addSupport = (state: WorkingState) => {
      state.units.sup = { ...fixtureValue(state.units.def), id: 'sup', position: { q: 7, r: 5 } };
      owned(state.civilizations, B).units.push('sup');
    };
    expectViewerSafety(surface, {
      world: base, viewerId: A,
      hidden: [{ label: 'reinforcement outside sight', apply: addSupport }],
      earned: [{ label: 'reconnaissance reveals the reinforcement', apply: state => {
        addSupport(state);
        owned(owned(state.civilizations, A), 'visibility').tiles['7,5'] = 'visible';
      } }],
    });
  });

  it('hot seat: a tech only civ B has earned reaches B and not A', () => {
    expectHotSeatDifferential(surface, {
      world: world(),
      viewers: [A, B],
      knownOnlyTo: B,
      mutation: { label: 'B researches steel-plate-armor', apply: w => { owned(owned(w.civilizations, B), 'techState').completed.push('steel-plate-armor'); } },
    });
  });

  it('explains only what the viewer may know, in plain words', () => {
    const state = world();
    owned(owned(state.civilizations, A), 'techState').completed.push('stone-weapons');
    owned(owned(state.civilizations, B), 'techState').completed.push('steel-plate-armor');
    const view = viewOf(state, A);
    const all = [view.headline, view.why, ...view.workingForYou, ...view.workingAgainstYou, ...view.notActive, ...view.tips].join(' | ');
    expect(all).toContain('Stone Weapons');
    expect(all).not.toContain('Steel Plate Armor');
    expect(view.headline).toMatch(/Strong advantage|Advantage|Even fight|Risky|Severe risk/);
    expect(view.ariaLabel).toContain(view.headline);
  });

  it('lists inactive own bonuses as a teaching note and teaches the river mechanic', () => {
    const state = world();
    owned(owned(state.civilizations, A), 'techState').completed.push('steel-plate-armor'); // defending-only: inactive when attacking
    const view = viewOf(state, A);
    expect(view.notActive.join(' ')).toContain('Steel Plate Armor');
    owned(state, 'map').rivers = [{ from: { q: 5, r: 5 }, to: { q: 6, r: 5 } }] as never;
    const riverView = viewOf(state, A);
    if (riverView.workingAgainstYou.some(f => f.startsWith('River crossing'))) {
      expect(riverView.tips.join(' ')).toMatch(/river/i);
    }
  });

  it('own-side owner facts are shown to their owner: extended fleet and worn aircraft use the same combat fact', () => {
    const state = world();
    state.units.atk = { ...createUnit('frigate', A, { q: 5, r: 5 }, counters), id: 'atk', navalOps: { awayTurns: 12 } };
    const view = viewOf(state, A);
    expect(view.workingAgainstYou.join(' ')).toContain('Depleted fleet -20%');
    expect(view.tips.join(' ')).toMatch(/port/i);
  });

  it('a spent own aircraft shows the same readiness fact combat applies, with a recovery tip', () => {
    const state = world();
    state.units.atk = { ...createUnit('bomber', A, { q: 5, r: 5 }, counters), id: 'atk', airStrain: 6 } as Unit;
    const view = viewOf(state, A);
    expect(view.workingAgainstYou.join(' ')).toContain('Aircraft readiness -20%');
    expect(view.tips.join(' ')).toMatch(/rest/i);
  });

  it('forecast numbers use the actual combat strengths for the known world (parity)', () => {
    const state = world();
    owned(owned(state.civilizations, A), 'techState').completed.push('stone-weapons');
    const attacker = state.units.atk!; const defender = state.units.def!;
    const context = buildCombatContextForDefender(state, attacker, defender);
    const direct = calculateCombatStrengths(attacker, defender, state.map, context);
    const forecast = forecastCombat(attacker, defender, state.map, context, resolveCombatEra(state, attacker, defender), state);
    expect(forecast.strengths.attackerStrength).toBeCloseTo(direct.attackerStrength, 6);
  });

  it('building a view mutates nothing and is repeatable', () => {
    const state = world();
    const before = JSON.stringify(state);
    expect(viewOf(state, A)).toEqual(viewOf(state, A));
    expect(JSON.stringify(state)).toBe(before);
  });
});

// ───────────────────────── #1213 — air-strike forecast ─────────────────────────
import { buildAirStrikeForecastView, airForecastSignature } from '@/application/view-models/air-strike-forecast-projection';
import { resolveAirStrike } from '@/systems/air-operations-system';
import { completeCivs } from '../../helpers/complete-civs';

function airWorld(opts: { target?: 'unit' | 'city'; visibleInterceptor?: boolean; garrison?: boolean; fighter?: boolean } = {}): WorkingState {
  const { target = 'unit', visibleInterceptor = false, garrison = false, fighter = true } = opts;
  const air = (id: string, type: Unit['type'], owner: string, pos: { q: number; r: number }, extra: Partial<Unit> = {}): Unit => ({
    id, type, owner, position: pos, movementPointsLeft: 4, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false, ...extra,
  });
  const units: Record<string, Unit> = {
    striker: air('striker', 'bomber', 'player', { q: 2, r: 2 }, { airBase: { kind: 'city', cityId: 'city-1' } }),
  };
  if (target === 'unit') units.target = air('target', 'warrior', 'enemy', { q: 5, r: 2 });
  if (garrison) units.garrison = air('garrison', 'warrior', 'enemy', { q: 5, r: 2 });
  // an enemy fighter on an intercept stance, based at an enemy airfield within range of the target
  if (fighter) units.fighter = air('fighter', 'jet_fighter', 'enemy', { q: 4, r: 2 }, { airBase: { kind: 'city', cityId: 'enemy-base' }, airMission: 'intercept' });
  const tiles: Record<string, 'visible'> = { '5,2': 'visible', '2,2': 'visible' };
  if (visibleInterceptor) tiles['4,2'] = 'visible';
  return completeCivs({
    gameId: 'air-forecast', turn: 9, currentPlayer: 'player',
    map: { width: 10, height: 10, wrapsHorizontally: false, tiles: {}, rivers: [] },
    units,
    cities: {
      'city-1': { id: 'city-1', name: 'Home', owner: 'player', position: { q: 2, r: 2 }, buildings: ['airfield'], hp: 100 },
      'enemy-base': { id: 'enemy-base', name: 'Base', owner: 'enemy', position: { q: 4, r: 2 }, buildings: ['airfield'], hp: 100 },
      ...(target === 'city' ? { 'enemy-city': { id: 'enemy-city', name: 'Rome', owner: 'enemy', position: { q: 5, r: 2 }, buildings: [], hp: 100 } } : {}),
    },
    civilizations: {
      player: { id: 'player', name: 'Player', units: ['striker'], cities: ['city-1'], techState: { completed: [] }, visibility: { tiles, lastSeen: {} }, diplomacy: { atWarWith: ['enemy'], events: [] } },
      enemy: { id: 'enemy', name: 'Enemy', units: Object.keys(units).filter(id => id !== 'striker'), cities: ['enemy-base', ...(target === 'city' ? ['enemy-city'] : [])], techState: { completed: [] }, diplomacy: { atWarWith: ['player'], events: [] } },
    },
    minorCivs: {},
  } as unknown as WorkingState);
}

function airView(state: GameState, viewerId = 'player'): BattleForecastView {
  const result = buildAirStrikeForecastView({ state, viewerId, unitId: 'striker', target: { q: 5, r: 2 }, ownerName: 'Enemy' });
  if (!result.ok) throw new Error(result.message);
  return result.view;
}

const airSurface: ViewerSurface<WorkingState, BattleForecastView> = { name: 'air strike forecast', project: airView };

describe('air-strike forecast (#1213)', () => {
  it('forecasts the apparent defender until a detector unmasks the spy', () => {
    const state = airWorld({ fighter: false });
    const target = owned(state.units, 'target');
    target.type = 'spy_scout';
    const spy = createSpyFromUnit({ ...createEspionageCivState(), maxSpies: 1 }, target.id, target.owner, 'spy_scout', 'air');
    state.espionage = { [target.owner]: setDisguise(spy.state, target.id, 'archer') };
    expect(airView(state).them.name).toBe('Archer');
    state.units.detector = { ...target, id: 'detector', position: { q: 4, r: 2 }, owner: 'player' };
    expect(airView(state).them.name).toBe('Scout Agent');
  });
  it.each(['unit', 'city'] as const)('keeps hidden research out of the %s strike and conditional interception', target => {
    const state = airWorld({ target, visibleInterceptor: true });
    owned(owned(state.civilizations, 'player'), 'techState').completed = [...eraTwoTechs];
    expect(airView(state).interception).toBeDefined();
    expectViewerSafety(airSurface, {
      world: state, viewerId: 'player',
      hidden: [{ label: 'the defender privately advances an era', apply: s => advanceRivalEra(s, 'enemy') }],
      earned: [{ label: 'the visible interceptor loses health', apply: s => { owned(s.units, 'fighter').health = 30; } }],
    });
  });

  it('an undetected submarine cannot be forecast or struck on a visible hex', () => {
    const state = airWorld({ fighter: false });
    owned(state.units, 'target').type = 'submarine';
    const target = fixtureValue(state.units.target).position;
    const forecast = () => buildAirStrikeForecastView({ state, viewerId: 'player', unitId: 'striker', target, ownerName: 'Enemy' });
    expect(isUnitConcealedFrom(state, fixtureValue(state.units.target), 'player')).toBe(true);
    expect(forecast()).toMatchObject({ ok: false, reason: 'invalid-strike-target' });
    expect(resolveAirStrike(state, 'striker', target)).toMatchObject({ ok: false, reason: 'invalid-strike-target', state });
    owned(state.units, 'target').revealedThisTurn = true;
    expect(forecast().ok).toBe(true);
    expect(resolveAirStrike(state, 'striker', target).ok).toBe(true);
  });

  it('conditional interception cannot count a flanker outside sight of the striker', () => {
    const state = airWorld({ visibleInterceptor: true });
    const position = { q: 2, r: 3 };
    const add = (s: WorkingState) => { s.units.flanker = { ...fixtureValue(s.units.target), id: 'flanker', position }; };
    expect(airView(state).interception).toBeDefined();
    expectViewerSafety(airSurface, {
      world: state, viewerId: 'player',
      hidden: [{ label: 'unseen flanker beside the airfield', apply: add }],
      earned: [{ label: 'scouted flanker beside the airfield', apply: s => {
        add(s);
        owned(owned(s.civilizations, 'player'), 'visibility').tiles[hexKey(position)] = 'visible';
      } }],
    });
  });

  it.each(['cargo', 'neutral', 'concealed'] as const)('a %s unit stacked before a valid target is never selected for the strike', kind => {
    const state = airWorld({ fighter: false });
    const first = draftOf<Unit>({ ...fixtureValue(state.units.target), id: 'first', type: kind === 'concealed' ? 'submarine' : 'archer' });
    if (kind === 'cargo') {
      owned(state.units, 'target').type = 'transport';
      owned(state.units, 'target').cargoUnitIds = [first.id];
      first.transportId = fixtureValue(state.units.target).id;
    }
    if (kind === 'neutral') first.owner = 'neutral';
    state.units = { first, ...state.units };
    const result = resolveAirStrike(state, 'striker', first.position);
    expect(result.ok).toBe(true);
    expect(result.ok && result.targetResult?.defenderId).toBe(fixtureValue(state.units.target).id);
    if (kind === 'cargo' && !result.state.units.target) {
      expect(result.state.units.first).toBeUndefined(); // Cargo sinks with its transport.
    } else {
      expect(fixtureValue(result.state.units.first).health).toBe(100);
    }
    expect(result.state.units.target?.health ?? 0).toBeLessThan(100);
  });

  it('a based aircraft does not make the city forecast claim a garrison', () => {
    const state = airWorld({ target: 'city', fighter: false });
    state.units.based = { ...fixtureValue(state.units.striker), id: 'based', owner: 'enemy', position: { q: 5, r: 2 },
      airBase: { kind: 'city', cityId: 'enemy-city' } };
    const result = resolveAirStrike(state, 'striker', { q: 5, r: 2 });
    expect(result.ok).toBe(true);
    const loss = 100 - fixtureValue(result.state.cities['enemy-city']).hp!;
    expect(loss).toBeGreaterThan(0);
    expect(airView(state).them.damage.expected).toBe(loss);
  });
  it('forecasts a unit-target strike with no interception block when no capable aircraft is visible', () => {
    const view = airView(airWorld());
    expect(view.ariaLabel).toContain('Air strike preview');
    expect(view.interception).toBeUndefined();
    expect(view.them.name).toBe('Warrior');
  });

  it('shows a truthful two-stage conditional when a capable hostile fighter is visible in range', () => {
    const view = airView(airWorld({ visibleInterceptor: true }));
    expect(view.interception).toBeDefined();
    expect(view.interception!.headline).toContain('Jet Fighter');
    const text = view.interception!.lines.join(' ');
    expect(text).toMatch(/shot down before it reaches the target: \d+%/);
    expect(text).toMatch(/after interception, against \d+ HP if nothing intercepts/);
  });

  it('a hidden fighter, hidden base, hidden stance/readiness/tech or hidden air defence never moves the forecast', () => {
    for (const visibleInterceptor of [false, true]) {
      expectViewerSafety(airSurface, {
        world: airWorld({ visibleInterceptor }),
        viewerId: 'player',
        hidden: [
          { label: 'the enemy researches a tech', apply: w => { owned(owned(w.civilizations, 'enemy'), 'techState').completed.push('radar'); } },
          { label: 'an unseen enemy SAM-style building appears at the enemy base', apply: w => { owned(w.cities, 'enemy-base').buildings.push('sam_site'); } },
          { label: 'the enemy fighter\'s intercept stance, strain and spent-this-turn marker change', apply: w => {
            const f = owned(w.units, 'fighter'); f.airStrain = 7; f.interceptedTurn = w.turn; f.airMission = undefined;
          } },
          { label: 'a second unseen enemy fighter on stance at another unseen base', apply: w => {
            w.units.fighter2 = { ...(w.units.fighter as Unit), id: 'fighter2', position: { q: 5, r: 3 } };
            owned(w.civilizations, 'enemy').units.push('fighter2');
          } },
        ],
        earned: visibleInterceptor
          ? [{ label: 'the visible fighter is visibly wounded', apply: w => { owned(w.units, 'fighter').health = 30; } }]
          : [{ label: 'the enemy fighter comes into view', apply: w => { (w.civilizations.player!.visibility!.tiles as Record<string, string>)['4,2'] = 'visible'; } }],
      });
    }
  });

  it('own readiness is shown to its owner, and a spent aircraft gets the typed denial instead of a forecast', () => {
    const worn = airWorld(); owned(worn.units, 'striker').airStrain = 4;
    const wornView = airView(worn);
    expect([...wornView.workingAgainstYou, ...wornView.workingForYou].join(' ')).toMatch(/[Rr]eadiness|[Ww]orn/);
    const spent = airWorld(); owned(spent.units, 'striker').airStrain = 7;
    const denied = buildAirStrikeForecastView({ state: spent, viewerId: 'player', unitId: 'striker', target: { q: 5, r: 2 }, ownerName: 'Enemy' });
    expect(denied.ok).toBe(false);
    expect(!denied.ok && denied.message.length).toBeGreaterThan(5);
  });

  it('is pure: nothing mutates, repeated builds agree, no interceptor/readiness marker moves', () => {
    const state = airWorld({ visibleInterceptor: true });
    const before = JSON.stringify(state);
    const first = airView(state);
    const second = airView(state);
    expect(JSON.stringify(state)).toBe(before);
    expect(second).toEqual(first);
    expect(owned(state.units, 'fighter').interceptedTurn).toBeUndefined();
    expect(owned(state.units, 'striker').airStrain).toBeUndefined();
    expect(state.units.striker!.hasActed).toBe(false);
  });

  it('refuses a target that is not a legal strike target, and a foreign viewer', () => {
    const state = airWorld();
    expect(buildAirStrikeForecastView({ state, viewerId: 'player', unitId: 'striker', target: { q: 9, r: 9 }, ownerName: 'x' }).ok).toBe(false);
    expect(buildAirStrikeForecastView({ state, viewerId: 'enemy', unitId: 'striker', target: { q: 5, r: 2 }, ownerName: 'x' }).ok).toBe(false);
  });

  it('city target: the forecast loss matches the real strike (parity) and is hedged about destruction', () => {
    const state = airWorld({ target: 'city', fighter: false });
    const view = airView(state);
    const real = resolveAirStrike(state, 'striker', { q: 5, r: 2 });
    expect(real.ok).toBe(true);
    const realLoss = 100 - real.state.cities['enemy-city']!.hp!;
    expect(view.them.damage.expected).toBe(realLoss);
    expect(view.them.name).toBe('Rome');
    expect(view.headline).toContain('never captures');
  });

  it('city target: a visible garrison halves the strike and the card says so; an unseen owner tech changes nothing', () => {
    const world = airWorld({ target: 'city', garrison: true, fighter: false });
    const view = airView(world);
    expect(view.them.damage.expected).toBeGreaterThan(0);
    // Both may reach the shared per-turn cap.
    expect(view.them.damage.expected).toBeLessThanOrEqual(airView(airWorld({ target: 'city' })).them.damage.expected);
    expect(view.why).toContain('halves');
    const real = resolveAirStrike(world, 'striker', { q: 5, r: 2 });
    expect(100 - real.state.cities['enemy-city']!.hp!).toBe(view.them.damage.expected);
    // A badly wounded bomber stays under the cap, so the halving itself shows.
    const wounded = (garrison: boolean) => {
      const hurt = airWorld({ target: 'city', garrison, fighter: false });
      hurt.units.striker = { ...hurt.units.striker!, health: 20 };
      return airView(hurt).them.damage.expected;
    };
    expect(wounded(false)).toBeLessThan(20);
    expect(wounded(true)).toBe(Math.floor(wounded(false) / 2));
    expectViewerSafety(airSurface, {
      world: airWorld({ target: 'city' }),
      viewerId: 'player',
      hidden: [{ label: 'the city owner researches a defensive tech', apply: w => { owned(owned(w.civilizations, 'enemy'), 'techState').completed.push('steel-plate-armor'); owned(owned(w.civilizations, 'enemy'), 'techState').completed.push('gunpowder'); } }],
      earned: [{ label: 'the city is visibly wounded', apply: w => { owned(w.cities, 'enemy-city').hp = 40; } }],
    });
  });

  it('hot seat: each seat forecasts its own strike; a fact only one seat has earned reaches that seat alone', () => {
    const shared = airWorld({ fighter: false });
    shared.units.estriker = {
      id: 'estriker', type: 'bomber', owner: 'enemy', position: { q: 4, r: 2 }, movementPointsLeft: 4, health: 100, experience: 0,
      hasMoved: false, hasActed: false, isResting: false, airBase: { kind: 'city', cityId: 'enemy-base' },
    } as Unit;
    shared.units.ptarget = { ...(shared.units.target as Unit), id: 'ptarget', owner: 'player', position: { q: 1, r: 2 } };
    owned(shared.civilizations, 'enemy').units.push('estriker');
    owned(shared.civilizations, 'player').units.push('ptarget');
    (shared.civilizations.player!.visibility!.tiles as Record<string, string>)['1,2'] = 'visible';
    owned(shared.civilizations, 'enemy').visibility = { tiles: { '1,2': 'visible', '4,2': 'visible' }, lastSeen: {} } as never;
    const seatSurface: ViewerSurface<WorkingState, BattleForecastView> = {
      name: 'air strike forecast (seat)',
      project: (state, viewer) => {
        const mine = viewer === 'player'
          ? { unitId: 'striker', target: { q: 5, r: 2 } }
          : { unitId: 'estriker', target: { q: 1, r: 2 } };
        const result = buildAirStrikeForecastView({ state, viewerId: viewer, ...mine, ownerName: 'Rival' });
        if (!result.ok) throw new Error(result.message);
        return result.view;
      },
    };
    expectHotSeatDifferential(seatSurface, {
      world: shared,
      viewers: ['enemy', 'player'] as const,
      knownOnlyTo: 'player',
      mutation: { label: 'the player\'s own striker is worn (only its owner reads its readiness)', apply: w => { owned(w.units, 'striker').airStrain = 4; } },
    });
  });

  it('the signature changes when the live forecast changes (stale-confirm guard) and not otherwise', () => {
    const a = airWorld({ visibleInterceptor: true });
    const b = airWorld({ visibleInterceptor: true });
    expect(airForecastSignature(airView(a))).toBe(airForecastSignature(airView(b)));
    owned(b.units, 'fighter').health = 20;
    expect(airForecastSignature(airView(b))).not.toBe(airForecastSignature(airView(a)));
  });

  it('#1830: city target forecasts and executes with parity against a hostile city-state (minor civ)', () => {
    const state = airWorld({ target: 'city', fighter: false });
    owned(state.cities, 'enemy-city').owner = 'mc-sparta';
    owned(state.cities, 'enemy-city').name = 'Sparta';
    delete state.civilizations.enemy;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['mc-sparta'];
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'enemy-city',
        units: [],
        diplomacy: { atWarWith: ['player'], relationships: {}, treaties: [], events: [] } as never,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 0,
      },
    };

    const result = buildAirStrikeForecastView({
      state,
      viewerId: 'player',
      unitId: 'striker',
      target: { q: 5, r: 2 },
      ownerName: 'Sparta',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);

    const real = resolveAirStrike(state, 'striker', { q: 5, r: 2 });
    expect(real.ok).toBe(true);
    const realLoss = 100 - real.state.cities['enemy-city']!.hp!;
    expect(result.view.them.damage.expected).toBe(realLoss);
    expect(result.view.them.name).toBe('Sparta');
  });
});

describe('#2337 a defensive counter is named on the forecast', () => {
  it('hot seat: whichever side charges a Pikeman is told about Anti-cavalry', () => {
    const state = world();
    for (const [charger, holder] of [[A, B], [B, A]] as const) {
      const units = owned(state, 'units');
      units.atk = { ...units.atk!, type: 'knight', owner: charger };
      units.def = { ...units.def!, type: 'pikeman', owner: holder };
      state.currentPlayer = charger;
      expect(viewOf(state, charger).workingAgainstYou.join(' | ')).toContain('Anti-cavalry');
    }
  });
});
