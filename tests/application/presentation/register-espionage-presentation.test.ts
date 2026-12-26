import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { registerEspionagePresentation } from '@/application/presentation/register-espionage-presentation';
import { makePresentationContext } from '../../helpers/presentation-context';

function spy(overrides: { name?: string; unitType?: string; cooldownTurns?: number } = {}) {
  return { name: 'Agent X', unitType: 'spy', ...overrides };
}

describe('espionage presentation', () => {
  it('notifies the target civ (and witnesses) when a sabotage-relief attempt is discovered', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:sabotage-relief-discovered', { crisisId: 'crisis-1', actorCivId: 'rome', targetCivId: 'carthage' });

    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.any(String), 'warning');
  });

  it('logs a traced incident without interrupting and never instructs a Go public click (#419)', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { civilizations: { rome: { name: 'Rome' } } as never, cities: {} as never },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:incident-traced', {
      civId: 'rome',
      incidentId: 'i-1',
      actorCivId: 'carthage',
      missionType: 'cyber_attack',
      cityId: 'city-a',
    });

    expect(ctx.log).toHaveBeenCalledWith('rome', expect.not.stringContaining('Go public'), 'warning');
    expect(ctx.deliver).not.toHaveBeenCalled();
  });

  it('notifies the detecting civ of a spotted traveling spy', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-detected-traveling', {
      detectingCivId: 'rome', spyOwner: 'carthage', spyUnitId: 'unit-1', position: { q: 1, r: 2 }, wasDisguised: false,
    });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.stringContaining('enemy spy'), 'warning');
  });

  it('notifies the spy owner and shows the capture choice to the active human captor', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({ state: { currentPlayer: 'rome' } });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-caught-infiltrating', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a' });

    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.stringContaining('caught'), 'warning');
    expect(ctx.showEspionageCaptureChoice).toHaveBeenCalledWith('spy-1', 'carthage');
  });

  it('does not show the capture choice when the captor is not the active viewer', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({ state: { currentPlayer: 'egypt' } });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-caught-infiltrating', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a' });

    expect(ctx.showEspionageCaptureChoice).not.toHaveBeenCalled();
  });

  it('notifies the spy owner and shows the capture choice for an in-mission capture', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        currentPlayer: 'rome',
        espionage: { carthage: { spies: { 'spy-1': spy() } } } as never,
      },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-captured', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1' });

    expect(ctx.showEspionageCaptureChoice).toHaveBeenCalledWith('spy-1', 'carthage');
    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.stringContaining('Agent X'), 'warning');
  });

  it('notifies the spy owner of an execution', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-executed', { executingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', spyName: 'Agent X' });

    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.stringContaining('Agent X'), 'warning');
  });

  it('notifies the spy owner when their agent earns a promotion', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        espionage: { carthage: { spies: { 'spy-1': spy() } } } as never,
      },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-promoted', { civId: 'carthage', spyId: 'spy-1', promotion: 'infiltrator' });

    expect(ctx.deliver).toHaveBeenCalledWith(
      'carthage',
      'Agent X earned the Infiltrator promotion.',
      'success',
    );
  });

  it('celebrates a counterintelligence win when an enemy spy is turned into a double agent', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        cities: { 'city-a': { name: 'Thebes' } } as never,
        espionage: { carthage: { spies: { 'spy-1': spy() } } } as never,
      },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-detected', {
      detectingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a',
    });

    expect(ctx.deliver).toHaveBeenCalledWith(
      'rome',
      'Your counterintelligence turned Agent X into a double agent in Thebes. The intelligence reports it sends home will be false until its masters debrief it.',
      'success',
    );
    expect(ctx.deliver).not.toHaveBeenCalledWith('carthage', expect.anything(), expect.anything());
  });

  it('notifies the spy owner when their agent is expelled and names the return time', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        civilizations: { rome: { name: 'Rome' } } as never,
        espionage: { carthage: { spies: { 'spy-1': spy({ cooldownTurns: 15 }) } } } as never,
      },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-expelled', {
      civId: 'carthage', spyId: 'spy-1', spyName: 'Agent X', fromCivId: 'rome', cooldownTurns: 15,
    });

    expect(ctx.deliver).toHaveBeenCalledWith(
      'carthage',
      'Agent X was expelled by Rome and will return in 15 turns.',
      'warning',
    );
  });

  it('notifies a civ their spy expired with no diplomatic penalty', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-expired', { civId: 'rome', spyId: 'spy-1', spyName: 'Agent X', unitType: 'spy' as never });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.stringContaining('Agent X'), 'info');
  });

  it('notifies a civ their spy was auto-exfiltrated', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({ state: { cities: { 'city-a': { name: 'Utica' } } as never } });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-auto-exfiltrated', { civId: 'rome', spyId: 'spy-1', cityId: 'city-a' });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.stringContaining('Utica'), 'info');
  });

  it('notifies both civs when a city flips via propaganda', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({ state: { cities: { 'city-a': { name: 'Utica' } } as never } });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:city-flipped', { civId: 'rome', victimCivId: 'carthage', cityId: 'city-a' });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.any(String), 'success');
    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.any(String), 'warning');
  });

  it('notifies both civs when a courier is intercepted (#442 MR1)', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { cities: { 'city-a': { name: 'Utica' }, 'city-b': { name: 'Carthago Nova' } } as never },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:courier-intercepted', {
      civId: 'rome', targetCivId: 'carthage', routeId: 'route-1', fromCityId: 'city-a', toCityId: 'city-b',
    });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.any(String), 'success');
    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.any(String), 'warning');
  });

  it('notifies both civs of the exact amount when an official is bribed (#442 MR1)', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:official-bribed', { civId: 'rome', targetCivId: 'carthage', amount: 42 });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.stringContaining('42'), 'success');
    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.stringContaining('42'), 'warning');
  });

  it('notifies target, partners, and acting civ when a scandal is exposed (#442 MR2)', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:scandal-exposed', { civId: 'rome', targetCivId: 'carthage', partnerCivIds: ['egypt'] });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', expect.any(String), 'success');
    expect(ctx.deliver).toHaveBeenCalledWith('carthage', expect.any(String), 'warning');
    expect(ctx.deliver).toHaveBeenCalledWith('egypt', expect.any(String), 'warning');
  });

  it('notifies only the attacker when an intel report is acquired (post-#442 audit fix)', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:intel-report-acquired', { civId: 'rome', spyId: 'spy-1', missionType: 'monitor_troops', targetCivId: 'carthage' });

    expect(ctx.log).toHaveBeenCalledWith('rome', expect.any(String), 'success');
    expect(ctx.log).not.toHaveBeenCalledWith('carthage', expect.anything(), expect.anything());
    // Routine intel acknowledgements must not interrupt play (#419 notification fatigue).
    expect(ctx.deliver).not.toHaveBeenCalled();
  });

  it('disposing removes every subscription this registrar added', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        currentPlayer: 'rome',
        cities: { 'city-a': { name: 'Utica' } } as never,
        civilizations: { rome: { name: 'Rome' } } as never,
        espionage: { carthage: { spies: { 'spy-1': spy({ cooldownTurns: 15 }) } } } as never,
      },
    });
    const dispose = registerEspionagePresentation(bus, ctx);

    dispose();
    bus.emit('espionage:sabotage-relief-discovered', { crisisId: 'crisis-1', actorCivId: 'rome', targetCivId: 'carthage' });
    bus.emit('espionage:spy-detected-traveling', { detectingCivId: 'rome', spyOwner: 'carthage', spyUnitId: 'unit-1', position: { q: 1, r: 2 }, wasDisguised: false });
    bus.emit('espionage:spy-caught-infiltrating', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a' });
    bus.emit('espionage:spy-captured', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1' });
    bus.emit('espionage:spy-executed', { executingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', spyName: 'Agent X' });
    bus.emit('espionage:spy-detected', { detectingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a' });
    bus.emit('espionage:spy-promoted', { civId: 'carthage', spyId: 'spy-1', promotion: 'infiltrator' });
    bus.emit('espionage:spy-expelled', {
      civId: 'carthage', spyId: 'spy-1', spyName: 'Agent X', fromCivId: 'rome', cooldownTurns: 15,
    });
    bus.emit('espionage:spy-expired', { civId: 'rome', spyId: 'spy-1', spyName: 'Agent X', unitType: 'spy' as never });
    bus.emit('espionage:spy-auto-exfiltrated', { civId: 'rome', spyId: 'spy-1', cityId: 'city-a' });
    bus.emit('espionage:city-flipped', { civId: 'rome', victimCivId: 'carthage', cityId: 'city-a' });
    bus.emit('espionage:courier-intercepted', { civId: 'rome', targetCivId: 'carthage', routeId: 'route-1', fromCityId: 'city-a', toCityId: 'city-a' });
    bus.emit('espionage:official-bribed', { civId: 'rome', targetCivId: 'carthage', amount: 42 });
    bus.emit('espionage:scandal-exposed', { civId: 'rome', targetCivId: 'carthage', partnerCivIds: ['egypt'] });
    bus.emit('espionage:intel-report-acquired', { civId: 'rome', spyId: 'spy-1', missionType: 'monitor_troops', targetCivId: 'carthage' });

    expect(ctx.deliver).not.toHaveBeenCalled();
    expect(ctx.log).not.toHaveBeenCalled();
    expect(ctx.showEspionageCaptureChoice).not.toHaveBeenCalled();
  });

  it('uses display name for met traveling spy owners and omits unmet or raw civ IDs', () => {
    const bus = new EventBus();
    const baseCiv = {
      diplomacy: { atWarWith: [], treaties: [] },
      visibility: { tiles: {} },
      units: [],
      cities: [],
    };
    const ctx = makePresentationContext({
      state: {
        map: { tiles: {} } as never,
        civilizations: {
          rome: { ...baseCiv, name: 'Rome', knownCivilizations: ['ai-1'] },
          'ai-1': { ...baseCiv, name: 'Carthage', knownCivilizations: ['rome'] },
          'ai-2': { ...baseCiv, name: 'Egypt', knownCivilizations: [] },
        } as never,
      },
    });

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-detected-traveling', {
      detectingCivId: 'rome', spyOwner: 'ai-1', spyUnitId: 'u1', position: { q: 1, r: 2 }, wasDisguised: false,
    });
    bus.emit('espionage:spy-detected-traveling', {
      detectingCivId: 'rome', spyOwner: 'ai-2', spyUnitId: 'u2', position: { q: 3, r: 4 }, wasDisguised: true,
    });

    expect(ctx.deliver).toHaveBeenCalledWith('rome', 'An enemy spy from Carthage was spotted near (1, 2).', 'warning');
    expect(ctx.deliver).toHaveBeenCalledWith('rome', 'A disguised unit was spotted near (3, 4).', 'warning');
  });

  it('does not open the capture verdict dialog while presentation is suppressed', () => {
    const bus = new EventBus();
    const ctx = {
      ...makePresentationContext({ state: { currentPlayer: 'rome' } }),
      isPresentationSuppressed: () => true,
    };

    registerEspionagePresentation(bus, ctx);
    bus.emit('espionage:spy-caught-infiltrating', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-1', cityId: 'city-a' });
    bus.emit('espionage:spy-captured', { capturingCivId: 'rome', spyOwner: 'carthage', spyId: 'spy-2' });

    expect(ctx.showEspionageCaptureChoice).not.toHaveBeenCalled();
  });
});
