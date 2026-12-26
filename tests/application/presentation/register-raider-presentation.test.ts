import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { registerRaiderPresentation } from '@/application/presentation/register-raider-presentation';
import { makePresentationContext } from '../../helpers/presentation-context';

function city(overrides: { owner?: string; name?: string } = {}) {
  return { owner: 'p1', name: 'Rome', ...overrides };
}

function humanCiv() {
  return { isHuman: true };
}

describe('raider presentation', () => {
  it('notifies a civ the first time it sees a raider from a given camp, and not again for the same camp', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        units: { 'unit-1': { position: { q: 0, r: 0 }, type: 'mechanized_infantry' } } as never,
        civilizations: { p1: { visibility: { tiles: { '0,0': 'visible' } } } } as never,
      },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('barbarian:spawned', { campId: 'camp-1', unitId: 'unit-1' });
    bus.emit('barbarian:spawned', { campId: 'camp-1', unitId: 'unit-1' });

    expect(ctx.deliver).toHaveBeenCalledTimes(1);
    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('Mechanized Infantry'), 'warning', expect.anything());
  });

  it('warns a civ of ordinary barbarian resurgence', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerRaiderPresentation(bus, ctx);
    bus.emit('threat:barbarian-resurgence', { civId: 'p1', landmassId: 'l1', campId: 'camp-1', position: { q: 0, r: 0 }, isBanditLord: false });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('resurgent'), 'warning');
  });

  it('names the bandit lord when one has united the raiders', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerRaiderPresentation(bus, ctx);
    bus.emit('threat:barbarian-resurgence', {
      civId: 'p1', landmassId: 'l1', campId: 'camp-1', position: { q: 0, r: 0 }, isBanditLord: true, banditLordName: 'Attila',
    });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('Attila'), 'warning');
  });

  it('warns a human city owner of a barbarian attack', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: humanCiv() } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('barbarian:city-attacked', { attackerUnitId: 'unit-1', cityId: 'city-a', hpLost: 10 });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('Rome'), 'warning');
  });

  it('does not notify a non-human city owner of a barbarian attack', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: { isHuman: false } } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('barbarian:city-attacked', { attackerUnitId: 'unit-1', cityId: 'city-a', hpLost: 10 });

    expect(ctx.deliver).not.toHaveBeenCalled();
  });

  it('warns a human civ their city was destroyed by barbarians', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: humanCiv() } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('barbarian:city-destroyed', { attackerUnitId: 'unit-1', cityId: 'city-a', ownerId: 'p1' });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('destroyed'), 'warning');
  });

  it('warns a human civ their city was razed by pirates', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: humanCiv() } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('pirate:city-destroyed', { cityId: 'city-a', ownerId: 'p1', factionId: 'faction-1' });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('razed'), 'warning');
  });

  it('announces successful counter-fire against a barbarian raider', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: humanCiv() } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('city:counter-fire', { cityId: 'city-a', attackerUnitId: 'unit-1', source: 'barbarian', damage: 5, attackerDied: true });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('raider'), 'success');
  });

  it('announces inconclusive counter-fire against a pirate ship', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: humanCiv() } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('city:counter-fire', { cityId: 'city-a', attackerUnitId: 'unit-1', source: 'pirate', damage: 5, attackerDied: false });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('ship'), 'info');
  });

  it('delivers Coastal Battery feedback to its explicit hot-seat owner, not the currently rendered city owner', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        cities: { 'city-a': city({ owner: 'p2', name: 'Other Rome' }) } as never,
        civilizations: { p1: humanCiv(), p2: humanCiv() } as never,
      },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('city:coastal-battery-fired', {
      cityId: 'city-a', attackerUnitId: 'unit-1', recipientCivId: 'p1', source: 'pirate', damage: 5, attackerDied: false,
    });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('Coastal Battery'), 'info');
    expect(ctx.deliver).not.toHaveBeenCalledWith('p2', expect.anything(), expect.anything());
  });

  it('announces a barbarian sacking, distinct from destruction', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': city() } as never, civilizations: { p1: humanCiv() } as never },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('city:sacked', { cityId: 'city-a', source: 'barbarian', goldLost: 30 });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('1 HP'), 'warning');
  });

  it('disposing removes every subscription this registrar added', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        units: { 'unit-1': { position: { q: 0, r: 0 } } } as never,
        cities: { 'city-a': city() } as never,
        civilizations: { p1: { ...humanCiv(), visibility: { tiles: { '0,0': 'visible' } } } } as never,
      },
    });
    const dispose = registerRaiderPresentation(bus, ctx);

    dispose();
    bus.emit('barbarian:spawned', { campId: 'camp-1', unitId: 'unit-1' });
    bus.emit('threat:barbarian-resurgence', { civId: 'p1', landmassId: 'l1', campId: 'camp-1', position: { q: 0, r: 0 }, isBanditLord: false });
    bus.emit('barbarian:city-attacked', { attackerUnitId: 'unit-1', cityId: 'city-a', hpLost: 10 });
    bus.emit('barbarian:city-destroyed', { attackerUnitId: 'unit-1', cityId: 'city-a', ownerId: 'p1' });
    bus.emit('pirate:city-destroyed', { cityId: 'city-a', ownerId: 'p1', factionId: 'faction-1' });
    bus.emit('city:counter-fire', { cityId: 'city-a', attackerUnitId: 'unit-1', source: 'barbarian', damage: 5, attackerDied: true });
    bus.emit('city:sacked', { cityId: 'city-a', source: 'barbarian', goldLost: 30 });

    expect(ctx.deliver).not.toHaveBeenCalled();
  });

  it('resets barbarian camp notification deduplication when switching to a new campaign', () => {
    const bus = new EventBus();
    let currentState = {
      playthroughId: 'campaign-a',
      units: { 'unit-1': { position: { q: 0, r: 0 }, type: 'warrior' } },
      civilizations: { p1: { visibility: { tiles: { '0,0': 'visible' } } } },
    };
    const baseCtx = makePresentationContext({ state: currentState as never });
    const ctx = {
      ...baseCtx,
      session: {
        ...baseCtx.session,
        getState: () => currentState as never,
        getStateIfPresent: () => currentState as never,
      },
    };

    registerRaiderPresentation(bus, ctx);
    bus.emit('barbarian:spawned', { campId: 'camp-1', unitId: 'unit-1' });
    expect(ctx.deliver).toHaveBeenCalledTimes(1);

    // Same campId in a new campaign must notify again rather than inheriting suppression.
    currentState = { ...currentState, playthroughId: 'campaign-b' };
    bus.emit('barbarian:spawned', { campId: 'camp-1', unitId: 'unit-1' });
    expect(ctx.deliver).toHaveBeenCalledTimes(2);
  });

  it('plays barbarianResurgence SFX only when the affected civ is the active viewer', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({ state: { currentPlayer: 'p2' } });

    registerRaiderPresentation(bus, ctx);
    bus.emit('threat:barbarian-resurgence', { civId: 'p1', landmassId: 'l1', campId: 'camp-1', position: { q: 0, r: 0 }, isBanditLord: false });
    expect(ctx.playCue).not.toHaveBeenCalled();

    bus.emit('threat:barbarian-resurgence', { civId: 'p2', landmassId: 'l1', campId: 'camp-2', position: { q: 1, r: 0 }, isBanditLord: false });
    expect(ctx.playCue).toHaveBeenCalledWith('barbarianResurgence');
  });

  it('delivers unit:hold-siege-ended to the besieging unit owner rather than currentPlayer', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        currentPlayer: 'p1',
        units: { 'unit-p2': { owner: 'p2' } } as never,
        civilizations: { p1: humanCiv(), p2: humanCiv() } as never,
      },
    });

    registerRaiderPresentation(bus, ctx);
    bus.emit('unit:hold-siege-ended', { unitId: 'unit-p2', cityId: 'city-a', reason: 'The city is gone.' });

    expect(ctx.deliver).toHaveBeenCalledWith('p2', 'Siege ended: The city is gone.', 'info');
    expect(ctx.deliver).not.toHaveBeenCalledWith('p1', expect.anything(), expect.anything());
  });
});
