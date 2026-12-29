// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { CityInteraction } from '@/systems/city-interaction';
import { formatCityDefenseText, renderCityActionPreview } from '@/adapters/ui/city-action-preview';

function captureInteraction(overrides: Partial<Extract<CityInteraction['available'][number], { kind: 'capture' }>> = {}): CityInteraction {
  return {
    available: [{
      kind: 'capture',
      winProbability: 0.65,
      attackerStrength: 15,
      defenseBefore: 54,
      defenseAfter: 54,
      label: 'Capture the city — 65%',
      ...overrides,
    }],
    denied: [],
  };
}

function makeCallbacks() {
  return { onCapture: vi.fn(), onBombard: vi.fn(), onHoldSiege: vi.fn(), onAttackDefender: vi.fn(), onCancel: vi.fn() };
}

function render(interaction: CityInteraction, callbacks = makeCallbacks()) {
  const container = document.createElement('div');
  renderCityActionPreview(container, {
    attackerName: 'Archer',
    attackerStrength: 15,
    cityName: 'Athens',
    cityHp: 100,
    interaction,
    infoText: 'A walled city fights back if it has no garrison.',
  }, callbacks);
  return { container, callbacks };
}

describe('#966 city action preview', () => {
  // The HP-scales-defense mechanic is invisible unless the preview shows the payoff.
  it('shows the damaged defense alongside the undamaged one for a bombarded city', () => {
    const { container } = render(captureInteraction({ defenseBefore: 54, defenseAfter: 32 }));

    expect(container.textContent).toContain('Athens defenses (54 → 32 damaged)');
  });

  it('shows a single defense number for an undamaged city, with no arrow', () => {
    const { container } = render(captureInteraction({ defenseBefore: 54, defenseAfter: 54 }));

    expect(container.textContent).toContain('Athens defenses (54)');
    expect(container.textContent).not.toContain('→');
  });

  it('labels the confirm button with the resolver’s outcome-first copy, not a bare verb', () => {
    const { container } = render(captureInteraction());
    const button = container.querySelector('#btn-assault-confirm');

    expect(button?.textContent).toBe('Capture the city — 65%');
  });

  it('renders truthful denial copy instead of silently omitting the action', () => {
    const { container } = render({
      available: [],
      denied: [{ kind: 'capture', reason: 'Defeat the defenders first.' }],
    });

    expect(container.textContent).toContain('Defeat the defenders first.');
    expect(container.querySelector('#btn-assault-confirm')).toBeNull();
    // Cancel is always available so the panel is never a dead end.
    expect(container.querySelector('#btn-cancel-assault')).not.toBeNull();
  });

  it('wires the confirm and cancel callbacks', () => {
    const first = render(captureInteraction());
    (first.container.querySelector('#btn-assault-confirm') as HTMLButtonElement).click();
    expect(first.callbacks.onCapture).toHaveBeenCalledTimes(1);

    const second = render(captureInteraction());
    (second.container.querySelector('#btn-cancel-assault') as HTMLButtonElement).click();
    expect(second.callbacks.onCancel).toHaveBeenCalledTimes(1);
  });

  // #974 phase 2: the three city actions render together, so a player facing a defended city
  // can choose between fighting the garrison and shelling the walls.
  it('renders attack-defender, bombard and capture together, in siege order', () => {
    const { container } = render({
      available: [
        { kind: 'attack-defender', defenderId: 'd1', label: 'Attack the Spearman' },
        { kind: 'bombard', hpLoss: 12, counterFire: 0, label: 'Attack the city — −12 HP' },
        { kind: 'capture', winProbability: 0.6, attackerStrength: 15, defenseBefore: 20, defenseAfter: 20, label: 'Capture the city — 60%' },
      ],
      denied: [],
    });

    const ids = [...container.querySelectorAll('button')].map(b => b.id);
    expect(ids).toEqual([
      'btn-attack-defender', 'btn-bombard-city', 'btn-hold-siege', 'btn-assault-confirm', 'btn-cancel-assault',
    ]);
  });

  it('warns on the bombard button when the city will shoot back', () => {
    const { container } = render({
      available: [{ kind: 'bombard', hpLoss: 12, counterFire: 7, label: 'Attack the city — −12 HP' }],
      denied: [],
    });

    expect(container.querySelector('#btn-bombard-city')?.textContent).toBe('Attack the city — −12 HP (−7 to you)');
  });

  it('states the health a failed assault would cost (#2341)', () => {
    const { container } = render(captureInteraction({ failureHpLoss: { min: 20, max: 35 } }));

    expect(container.querySelector('#city-assault-risk')?.textContent).toBe('If it fails: lose about 20–35 HP');
  });

  it('states the siege role beside the bombard button (#2339)', () => {
    const { container } = render({
      available: [{ kind: 'bombard', hpLoss: 12, counterFire: 0, siegeRole: 'Siege unit: ×2.25 damage to cities.', label: 'Attack the city — −12 HP' }],
      denied: [],
    });

    expect(container.querySelector('#city-siege-role')?.textContent).toBe('Siege unit: ×2.25 damage to cities.');
  });

  it('shows the city HP so a damage figure means something', () => {
    const container = document.createElement('div');
    renderCityActionPreview(container, {
      attackerName: 'Catapult', attackerStrength: 20, cityName: 'Athens', cityHp: 64,
      interaction: { available: [], denied: [] }, infoText: 'info',
    }, makeCallbacks());

    expect(container.textContent).toContain('City strength: 64/100');
  });

  it('wires the bombard and attack-defender callbacks', () => {
    const interaction = {
      available: [
        { kind: 'attack-defender' as const, defenderId: 'd1', label: 'Attack the Spearman' },
        { kind: 'bombard' as const, hpLoss: 12, counterFire: 0, label: 'Attack the city — −12 HP' },
      ],
      denied: [],
    };

    const bombardView = render(interaction);
    (bombardView.container.querySelector('#btn-bombard-city') as HTMLButtonElement).click();
    expect(bombardView.callbacks.onBombard).toHaveBeenCalledTimes(1);

    const defenderView = render(interaction);
    (defenderView.container.querySelector('#btn-attack-defender') as HTMLButtonElement).click();
    expect(defenderView.callbacks.onAttackDefender).toHaveBeenCalledTimes(1);

    const holdView = render(interaction);
    (holdView.container.querySelector('#btn-hold-siege') as HTMLButtonElement).click();
    expect(holdView.callbacks.onHoldSiege).toHaveBeenCalledTimes(1);
  });

  // A siege runs at least 5 turns by design, so the standing order sits beside the single
  // shot -- but only when bombarding is actually on offer.
  it('offers Hold siege only alongside a live bombard action', () => {
    const withBombard = render({
      available: [{ kind: 'bombard', hpLoss: 9, counterFire: 0, label: 'Attack the city — −9 HP' }],
      denied: [],
    });
    expect(withBombard.container.querySelector('#btn-hold-siege')).not.toBeNull();

    const captureOnly = render(captureInteraction());
    expect(captureOnly.container.querySelector('#btn-hold-siege')).toBeNull();
  });

  it('uses textContent for game-generated names (XSS-safe)', () => {
    const container = document.createElement('div');
    renderCityActionPreview(container, {
      attackerName: '<img src=x onerror=alert(1)>',
      attackerStrength: 15,
      cityName: '<script>bad()</script>',
      cityHp: 100,
      interaction: captureInteraction(),
      infoText: 'info',
    }, makeCallbacks());

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('formatCityDefenseText rounds both sides', () => {
    expect(formatCityDefenseText('Athens', 54.4, 32.6)).toBe('Athens defenses (54 → 33 damaged)');
    expect(formatCityDefenseText('Athens', 54.4, 54.4)).toBe('Athens defenses (54)');
  });

  it('#1932: renders action and cancel buttons with type="button" and 44px touch targets', () => {
    const { container } = render({
      available: [{ kind: 'bombard', hpLoss: 10, counterFire: 0, label: 'Attack the city — −10 HP' }],
      denied: [],
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.length).toBeGreaterThanOrEqual(3);
    for (const btn of buttons) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }
  });

  it('enforces single-shot action decisions and ignores retained clicks after replacement or detachment', () => {
    const { container, callbacks } = render({
      available: [
        { kind: 'attack-defender', defenderId: 'd1', label: 'Attack the Spearman' },
        { kind: 'bombard', hpLoss: 12, counterFire: 0, label: 'Attack the city — −12 HP' },
      ],
      denied: [],
    });
    const bombardBtn = container.querySelector<HTMLButtonElement>('#btn-bombard-city')!;
    const defenderBtn = container.querySelector<HTMLButtonElement>('#btn-attack-defender')!;
    const cancelBtn = container.querySelector<HTMLButtonElement>('#btn-cancel-assault')!;

    bombardBtn.click();
    bombardBtn.click();
    defenderBtn.click();
    cancelBtn.click();
    expect(callbacks.onBombard).toHaveBeenCalledTimes(1);
    expect(callbacks.onAttackDefender).not.toHaveBeenCalled();
    expect(callbacks.onCancel).not.toHaveBeenCalled();

    const freshCallbacks = makeCallbacks();
    renderCityActionPreview(container, {
      attackerName: 'Warrior',
      attackerStrength: 10,
      cityName: 'Athens',
      cityHp: 80,
      interaction: captureInteraction(),
      infoText: 'info',
    }, freshCallbacks);
    const staleCaptureBtn = container.querySelector<HTMLButtonElement>('#btn-assault-confirm')!;
    container.replaceChildren();
    staleCaptureBtn.click();
    expect(freshCallbacks.onCapture).not.toHaveBeenCalled();
  });
});
