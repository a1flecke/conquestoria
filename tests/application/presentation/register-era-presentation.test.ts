import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { registerEraPresentation } from '@/application/presentation/register-era-presentation';
import { civilizationEraFromNumber, worldAgeFromNumber } from '@/domain/civs/era.queries';
import { makePresentationContext, timesCuePlayed } from '../../helpers/presentation-context';

function civ(overrides: { isHuman?: boolean; name?: string } = {}) {
  return { isHuman: true, name: 'Civ', ...overrides };
}

describe('era presentation', () => {
  it('delivers a world-era announcement to every human civ only', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        civilizations: {
          p1: civ({ name: 'Rome' }),
          ai1: civ({ isHuman: false, name: 'Carthage' }),
        } as never,
      },
    });

    registerEraPresentation(bus, ctx);
    bus.emit('era:advanced', { era: worldAgeFromNumber(3) });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.any(String), expect.any(String));
    expect(ctx.deliver).not.toHaveBeenCalledWith('ai1', expect.anything(), expect.anything());
  });

  it('announces a civ entering a new personal era, only for human civs', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        civilizations: {
          p1: civ({ name: 'Rome' }),
          ai1: civ({ isHuman: false, name: 'Carthage' }),
        } as never,
      },
    });

    registerEraPresentation(bus, ctx);
    bus.emit('civilization:era-advanced', { civId: 'ai1', previousEra: civilizationEraFromNumber(2), era: civilizationEraFromNumber(3) });
    expect(ctx.deliver).not.toHaveBeenCalled();

    bus.emit('civilization:era-advanced', { civId: 'p1', previousEra: civilizationEraFromNumber(2), era: civilizationEraFromNumber(3) });
    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('Era 3'), 'success');
  });

  it('plays the era-advanced notification cue only for the active viewer', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: {
        currentPlayer: 'p1',
        civilizations: { p1: civ({ name: 'Rome' }), p2: civ({ name: 'Egypt' }) } as never,
      },
    });

    registerEraPresentation(bus, ctx);
    bus.emit('civilization:era-advanced', { civId: 'p2', previousEra: civilizationEraFromNumber(2), era: civilizationEraFromNumber(3) });
    expect(timesCuePlayed(ctx, 'notification')).toBe(0);

    bus.emit('civilization:era-advanced', { civId: 'p1', previousEra: civilizationEraFromNumber(2), era: civilizationEraFromNumber(3) });
    expect(timesCuePlayed(ctx, 'notification')).toBe(1);
  });

  it('suppresses the era-advanced notification cue while presentation is suppressed', () => {
    const bus = new EventBus();
    const ctx = {
      ...makePresentationContext({
        state: {
          currentPlayer: 'p1',
          civilizations: { p1: civ({ name: 'Rome' }) } as never,
        },
      }),
      isPresentationSuppressed: () => true,
    };

    registerEraPresentation(bus, ctx);
    bus.emit('civilization:era-advanced', { civId: 'p1', previousEra: civilizationEraFromNumber(2), era: civilizationEraFromNumber(3) });

    expect(ctx.deliver).toHaveBeenCalledWith('p1', expect.stringContaining('Era 3'), 'success');
    expect(timesCuePlayed(ctx, 'notification')).toBe(0);
  });

  it('disposing removes every subscription this registrar added', () => {
    const bus = new EventBus();
    const ctx = makePresentationContext({
      state: { civilizations: { p1: civ() } as never },
    });
    const dispose = registerEraPresentation(bus, ctx);

    dispose();
    bus.emit('era:advanced', { era: worldAgeFromNumber(3) });
    bus.emit('civilization:era-advanced', { civId: 'p1', previousEra: civilizationEraFromNumber(2), era: civilizationEraFromNumber(3) });

    expect(ctx.deliver).not.toHaveBeenCalled();
  });
});
