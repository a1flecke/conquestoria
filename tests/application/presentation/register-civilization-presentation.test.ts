import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { registerCivilizationPresentation } from '@/application/presentation/register-civilization-presentation';
import { makePresentationContext } from '../../helpers/presentation-context';

function defeatContext(hasContact: boolean) {
  const state = createNewGame('rome', 'defeat-presentation', 'small');
  const defeated = fixtureValue(state.civilizations['ai-1']);
  const victor = fixtureValue(state.civilizations.player);
  state.civilizations = {
    p1: { ...defeated, id: 'p1', isHuman: true, knownCivilizations: hasContact ? ['victor'] : [], visibility: { tiles: {} } },
    victor: { ...victor, id: 'victor', knownCivilizations: hasContact ? ['p1'] : [], visibility: { tiles: {} } },
  };
  return makePresentationContext({ state });
}

describe('civilization presentation', () => {
  it('delivers lifecycle messages to the affected owner', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();

    registerCivilizationPresentation(bus, ctx);
    bus.emit('civ:resettlement-needed', { civId: 'p1' });
    bus.emit('civ:resettled', { civId: 'p1' });
    bus.emit('civ:eliminated', { civId: 'p1', eliminatedBy: null });

    expect(ctx.deliver).toHaveBeenNthCalledWith(
      1,
      'p1',
      'Your civilization is still in play. Found a city with a settler to rebuild.',
      'warning',
    );
    expect(ctx.deliver).toHaveBeenNthCalledWith(2, 'p1', 'Your civilization has a city to call home.', 'success');
    expect(ctx.deliver).toHaveBeenNthCalledWith(3, 'p1', 'Your civilization has been defeated.', 'warning');
  });

  it('gives a responsible human victor generic rival-defeat text only', () => {
    const bus = new EventBus();
    const ctx = defeatContext(true);

    registerCivilizationPresentation(bus, ctx);
    bus.emit('civ:eliminated', { civId: 'p1', eliminatedBy: 'victor' });

    expect(ctx.deliver).toHaveBeenNthCalledWith(1, 'p1', 'Your civilization has been defeated.', 'warning');
    expect(ctx.deliver).toHaveBeenNthCalledWith(2, 'victor', 'A rival civilization has been defeated.', 'success');
  });

  it('does not disclose an unknown defeated civilization to a human victor', () => {
    const bus = new EventBus();
    const ctx = defeatContext(false);

    registerCivilizationPresentation(bus, ctx);
    bus.emit('civ:eliminated', { civId: 'p1', eliminatedBy: 'victor' });

    expect(ctx.deliver).toHaveBeenCalledTimes(1);
    expect(ctx.deliver).toHaveBeenCalledWith('p1', 'Your civilization has been defeated.', 'warning');
  });

  it('disposes every lifecycle subscription', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext();
    const dispose = registerCivilizationPresentation(bus, ctx);

    dispose();
    bus.emit('civ:resettlement-needed', { civId: 'p1' });
    bus.emit('civ:resettled', { civId: 'p1' });
    bus.emit('civ:eliminated', { civId: 'p1', eliminatedBy: null });

    expect(ctx.deliver).not.toHaveBeenCalled();
  });
});
