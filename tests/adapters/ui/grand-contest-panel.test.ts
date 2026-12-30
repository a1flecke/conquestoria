// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DonateCheck, DonateWarning } from '@/domain/victory/grand-contest-actions.queries';
import { GRAND_CONTEST_REFUSAL_COPY, GRAND_CONTEST_WARNING_COPY } from '@/domain/victory/grand-contest-actions.queries';
import type { GrandContestPanelView } from '@/domain/victory/grand-contest.view';
import { createGrandContestPanel } from '@/adapters/ui/grand-contest-panel';
import { createGrandContestMedalCeremony } from '@/adapters/ui/grand-contest-medal-ceremony';

function view(overrides: Partial<GrandContestPanelView> = {}): GrandContestPanelView {
  return {
    contestName: 'Grand Exhibition', icon: '🎡', editionLabel: '2nd edition', tagline: 'Show the world your greatest machines.',
    turnsLeft: 6,
    prizes: { bronze: '+1 production in every city', silver: '+2 production in every city', gold: '+3 production in every city', champion: '+2 happiness' },
    rows: [
      { civId: 'player', name: 'Rome', color: '#aa0000', isViewer: true, share: 0.12, medal: 'bronze', donated: 120 },
      { civId: 'ai-1', name: 'Egypt', color: '#00aa00', isViewer: false, share: 0.3, medal: 'silver', donated: null },
      { civId: 'ai-2', name: 'Persia', color: null, isViewer: false, share: 0, medal: null, donated: null },
    ],
    viewerStatus: { kind: 'entrant', options: [
      { label: 'Reach Silver: 130 gold', amount: 130, warnings: [] },
      { label: 'Reach Gold: 380 gold', amount: 380, warnings: ['economic-victory-threshold'] },
    ] },
    ...overrides,
  };
}

const okCheck = (warnings: DonateWarning[] = []): DonateCheck =>
  ({ ok: true, contestId: 'grand-exhibition', warnings });

function mount(v: GrandContestPanelView, check: (amount: number) => DonateCheck = () => okCheck()) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const onDonate = vi.fn();
  const onClose = vi.fn();
  const panel = createGrandContestPanel(container, v, { checkDonation: check, onDonate, onClose });
  return { container, panel, onDonate, onClose };
}

const button = (root: HTMLElement, action: string, index = 0) =>
  root.querySelectorAll<HTMLButtonElement>(`[data-action="${action}"]`)[index]!;

describe('Grand Contest panel (#1693)', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('renders a bar per row with medal ticks', () => {
    const { panel } = mount(view());
    const rows = panel.querySelectorAll('[data-role="contest-row"]');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain('Rome');
    expect(rows[0]!.textContent).toContain('12%');
    expect(rows[0]!.textContent).toContain('Bronze');
    expect(rows[0]!.textContent).toContain('120 gold given');
    expect(rows[1]!.textContent).toContain('Egypt');
    expect(rows[1]!.textContent).not.toContain('gold given');
    expect(rows[2]!.textContent).toContain('Persia');
    for (const row of rows) {
      expect([...row.querySelectorAll<HTMLElement>('[data-tick]')].map(t => t.dataset.tick)).toEqual(['bronze', 'silver', 'gold']);
      expect([...row.querySelectorAll<HTMLElement>('[data-tick]')].map(t => t.style.left)).toEqual(['10%', '25%', '50%']);
    }
    expect((rows[1]!.querySelector('[data-role="contest-fill"]') as HTMLElement).style.width).toBe('30%');
    expect(panel.textContent).toContain('6 turns left');
    expect(panel.textContent).toContain('+3 production in every city');
    expect(panel.textContent).toContain('+2 happiness');
    expect(panel.textContent).toContain('2nd edition');
  });

  it('quick donate calls onDonate with the exact amount', () => {
    const { panel, onDonate } = mount(view());
    button(panel, 'contest-quick-donate', 0).click();
    expect(onDonate).toHaveBeenCalledExactlyOnceWith(130);
  });

  it('custom amount rejects non-integers with the invalid-amount copy', () => {
    const { panel, onDonate } = mount(view());
    const input = panel.querySelector<HTMLInputElement>('[data-role="contest-custom-amount"]')!;
    for (const bad of ['12.5', '', 'abc', '-4', '0']) {
      input.value = bad;
      button(panel, 'contest-custom-donate').click();
      expect(panel.querySelector('[data-role="contest-message"]')!.textContent).toBe(GRAND_CONTEST_REFUSAL_COPY['invalid-amount']);
    }
    expect(onDonate).not.toHaveBeenCalled();

    input.value = '75';
    button(panel, 'contest-custom-donate').click();
    expect(onDonate).toHaveBeenCalledExactlyOnceWith(75);
  });

  it('a refusal shows its copy in the panel', () => {
    const { panel, onDonate } = mount(view(), () => ({ ok: false, reason: 'insufficient-gold' }));
    const input = panel.querySelector<HTMLInputElement>('[data-role="contest-custom-amount"]')!;
    input.value = '99999';
    button(panel, 'contest-custom-donate').click();
    expect(panel.querySelector('[data-role="contest-message"]')!.textContent).toBe(GRAND_CONTEST_REFUSAL_COPY['insufficient-gold']);
    expect(onDonate).not.toHaveBeenCalled();
  });

  it('warning option needs a confirm tap', () => {
    const { panel, onDonate } = mount(view(), amount => okCheck(amount === 380 ? ['economic-victory-threshold'] : []));
    button(panel, 'contest-quick-donate', 1).click();
    expect(onDonate).not.toHaveBeenCalled();
    expect(panel.querySelector('[data-role="contest-message"]')!.textContent).toBe(GRAND_CONTEST_WARNING_COPY['economic-victory-threshold']);
    expect(button(panel, 'contest-quick-donate', 1).textContent).toBe('Confirm: give 380 gold');

    button(panel, 'contest-quick-donate', 1).click();
    expect(onDonate).toHaveBeenCalledExactlyOnceWith(380);
  });

  it('a different option resets a pending confirmation', () => {
    const { panel, onDonate } = mount(view(), amount => okCheck(amount === 380 ? ['economic-victory-threshold'] : []));
    button(panel, 'contest-quick-donate', 1).click();
    button(panel, 'contest-quick-donate', 0).click();
    expect(onDonate).toHaveBeenCalledExactlyOnceWith(130);
    expect(button(panel, 'contest-quick-donate', 1).textContent).toBe('Reach Gold: 380 gold');
  });

  it('editing the custom gold amount resets a pending custom confirmation label', () => {
    const { panel, onDonate } = mount(view(), () => okCheck(['economic-victory-threshold']));
    const input = panel.querySelector<HTMLInputElement>('[data-role="contest-custom-amount"]')!;
    const give = button(panel, 'contest-custom-donate');

    input.value = '500';
    give.click();
    expect(give.textContent).toBe('Confirm: give 500 gold');

    input.value = '200';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(give.textContent).toBe('Give');
    expect(onDonate).not.toHaveBeenCalled();
  });

  it('locked viewer sees the unlock text and no donate controls', () => {
    const { panel } = mount(view({ viewerStatus: { kind: 'locked', reasonText: 'Unlocks with Aviation' } }));
    expect(panel.textContent).toContain('Unlocks with Aviation');
    expect(panel.querySelector('[data-action="contest-quick-donate"]')).toBeNull();
    expect(panel.querySelector('[data-action="contest-custom-donate"]')).toBeNull();
    expect(panel.querySelector('[data-role="contest-custom-amount"]')).toBeNull();
  });

  it('an eligible viewer not yet entered is told it joins at the end of the turn', () => {
    const { panel } = mount(view({ viewerStatus: { kind: 'joins-at-turn-end' } }));
    expect(panel.textContent).toContain(GRAND_CONTEST_REFUSAL_COPY['not-yet-entered']);
    expect(panel.querySelector('[data-action="contest-custom-donate"]')).toBeNull();
  });

  it('renders names as text, never markup', () => {
    const v = view();
    v.rows[1] = { ...v.rows[1]!, name: '<img src=x onerror=alert(1)>' };
    const { panel } = mount(v);
    expect(panel.querySelector('img')).toBeNull();
    expect(panel.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('close calls onClose and removes the panel', () => {
    const { panel, onClose } = mount(view());
    button(panel, 'close-grand-contest').click();
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.getElementById('grand-contest-panel')).toBeNull();
  });

  it('re-opening replaces the panel in a detached container too', () => {
    const container = document.createElement('div');
    const callbacks = { checkDonation: () => okCheck(), onDonate: vi.fn(), onClose: vi.fn() };
    createGrandContestPanel(container, view(), callbacks);
    createGrandContestPanel(container, view({ turnsLeft: 5 }), callbacks);
    expect(container.querySelectorAll('#grand-contest-panel')).toHaveLength(1);
    expect(container.textContent).toContain('5 turns left');
  });

  it('wires modal contract, aria-labelledby, and progressbar semantics on contest rows (#1932)', () => {
    const { panel } = mount(view());
    expect(panel.getAttribute('data-modal')).toBe('true');
    expect(panel.getAttribute('aria-labelledby')).toBe('grand-contest-panel-title');
    const close = button(panel, 'close-grand-contest');
    expect(close.getAttribute('data-modal-cancel')).toBe('true');
    expect(close.getAttribute('data-modal-initial-focus')).toBe('true');

    const bars = panel.querySelectorAll('[role="progressbar"]');
    expect(bars).toHaveLength(3);
    expect(bars[0]!.getAttribute('aria-label')).toBe('Rome contest share');
    expect(bars[0]!.getAttribute('aria-valuemin')).toBe('0');
    expect(bars[0]!.getAttribute('aria-valuemax')).toBe('100');
    expect(bars[0]!.getAttribute('aria-valuenow')).toBe('12');
    expect(bars[1]!.getAttribute('aria-valuenow')).toBe('30');
  });

  it('ignores retained close and donation controls after close or panel replacement', () => {
    const checkDonation = vi.fn(() => okCheck());
    const { container, panel, onDonate, onClose } = mount(view(), checkDonation);
    const closeBtn = button(panel, 'close-grand-contest');
    const quickBtn = button(panel, 'contest-quick-donate', 0);
    const input = panel.querySelector<HTMLInputElement>('[data-role="contest-custom-amount"]')!;
    const giveBtn = button(panel, 'contest-custom-donate');

    closeBtn.click();
    closeBtn.click();
    quickBtn.click();
    input.value = '50';
    giveBtn.click();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(checkDonation).not.toHaveBeenCalled();
    expect(onDonate).not.toHaveBeenCalled();

    const staleCheck = vi.fn(() => okCheck());
    const staleDonate = vi.fn();
    const stalePanel = createGrandContestPanel(container, view(), {
      checkDonation: staleCheck,
      onDonate: staleDonate,
      onClose: vi.fn(),
    });
    const staleQuick = button(stalePanel, 'contest-quick-donate', 0);
    createGrandContestPanel(container, view({ turnsLeft: 4 }), {
      checkDonation: () => okCheck(),
      onDonate: vi.fn(),
      onClose: vi.fn(),
    });

    staleQuick.click();
    expect(staleCheck).not.toHaveBeenCalled();
    expect(staleDonate).not.toHaveBeenCalled();
  });

  it('medal ceremony deduplicates document-wide and ignores retained controls after removal', () => {
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    const firstResolve = vi.fn();
    const secondResolve = vi.fn();
    const item = {
      civId: 'player',
      contestId: 'grand-exhibition' as const,
      edition: 1,
      contestName: 'Grand Exhibition',
      icon: '🎡',
      champion: true,
      headline: 'You won Gold!',
      prizeLines: ['+3 production'],
    };

    const first = createGrandContestMedalCeremony(firstContainer, item, { onResolve: firstResolve });
    const firstBtn = first.querySelector<HTMLButtonElement>('[data-grand-contest-medal-action="continue"]')!;
    createGrandContestMedalCeremony(secondContainer, item, { onResolve: secondResolve });

    expect(document.querySelectorAll('#grand-contest-medal-ceremony')).toHaveLength(1);
    firstBtn.click();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(firstResolve).not.toHaveBeenCalled();
    expect(secondResolve).not.toHaveBeenCalled();
  });
});
