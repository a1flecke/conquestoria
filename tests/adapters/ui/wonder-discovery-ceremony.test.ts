// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WonderDiscoveryRevealItem } from '@/application/view-models/wonders/wonder-discovery-reveal';
import { getWonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import type { WonderVideoPreviewView } from '@/application/view-models/wonders/codex/video-presentation';
import { createWonderDiscoveryCeremony } from '@/adapters/ui/wonder-discovery-ceremony';

function item(overrides: Partial<WonderDiscoveryRevealItem> = {}): WonderDiscoveryRevealItem {
  return {
    title: 'Natural Wonder Discovered',
    wonderId: 'great_volcano',
    civId: 'player',
    coord: { q: 2, r: 3 },
    name: 'Great Volcano',
    revealLine: 'The earth opens and the sky remembers.',
    effectSummary: 'Yields +3 Production, +1 Science. May erupt and damage nearby improvements.',
    rewardSummary: '+30 Science discovery reward',
    visual: getWonderVisualDefinition('great_volcano'),
    motionAssetId: null,
    ...overrides,
  };
}

function videoPreview(surface: WonderVideoPreviewView['surface'] = 'natural-reveal'): WonderVideoPreviewView {
  return {
    id: 'video-great-volcano-tonga-eruption',
    wonderId: 'great_volcano',
    surface,
    src: '/videos/wonders/great-volcano-tonga-eruption.mp4',
    mimeType: 'video/mp4',
    label: 'Great Volcano',
    attribution: 'Japan Meteorological Agency / Digital Typhoon - CC BY 4.0 compatible public data terms',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Tonga_Volcano_Eruption_2022-01-15_0320Z_to_0610Z_Himawari-8_visible.webm',
    license: 'CC BY 4.0 compatible public data terms',
    audio: 'silent',
    fallbackImage: {
      src: '/images/wonders/codex/great-volcano.jpg',
      alt: 'Great Volcano source image',
      attribution: 'USGS / public domain',
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:Kilauea_Volcano,_Hawaii_(ASTER).jpg',
      license: 'public domain',
    },
  };
}

function click(selector: string): void {
  const element = document.querySelector(selector);
  expect(element).toBeTruthy();
  element!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('wonder-discovery-ceremony', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useFakeTimers();
  });

  it('renders the reveal copy, actions, and amplified spectacle mode', () => {
    createWonderDiscoveryCeremony(document.body, item(), { onResolve: () => {} }, { reducedMotion: false });

    expect(document.body.textContent).toContain('Natural Wonder Discovered');
    expect(document.body.textContent).toContain('Great Volcano');
    expect(document.body.textContent).toContain('The earth opens');
    expect(document.body.textContent).toContain('Yields +3 Production');
    expect(document.body.textContent).toContain('+30 Science discovery reward');
    expect(document.querySelector('[data-wonder-discovery-action="continue"]')).toBeTruthy();
    expect(document.querySelector('[data-wonder-discovery-action="open-atlas"]')).toBeTruthy();
    expect(document.querySelector('[data-wonder-discovery-action="skip"]')).toBeTruthy();
    expect(document.querySelector('[data-wonder-spectacle-mode="reveal-amplified"]')).toBeTruthy();
  });

  it('renders amplified spectacle from the natural wonder recipe', () => {
    createWonderDiscoveryCeremony(document.body, item(), { onResolve: () => {} }, { reducedMotion: false });

    expect(document.querySelector('[data-wonder-spectacle-mode="reveal-amplified"]')).toBeTruthy();
    expect(document.querySelector('[data-wonder-spectacle-variant="amplified"]')).toBeTruthy();
  });

  it('uses the video view for supported natural discoveries while keeping actions clickable', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const onResolve = vi.fn();
    createWonderDiscoveryCeremony(
      document.body,
      item({ videoPreview: videoPreview('natural-reveal') }),
      { onResolve },
      { reducedMotion: false },
    );

    expect(document.querySelector('[data-wonder-video-view]')).toBeTruthy();
    click('[data-wonder-discovery-action="skip"]');
    expect(onResolve).toHaveBeenCalledWith('skip');

    play.mockRestore();
  });

  it('uses the Stage 3C natural video view while keeping discovery actions clickable', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const onResolve = vi.fn();
    createWonderDiscoveryCeremony(
      document.body,
      item({
        wonderId: 'singing_sands',
        name: 'Singing Sands',
        visual: getWonderVisualDefinition('singing_sands'),
        videoPreview: {
          ...videoPreview('natural-reveal'),
          id: 'video-singing-sands-mojave-sunset',
          wonderId: 'singing_sands',
          src: '/videos/wonders/singing-sands-mojave-sunset.mp4',
          label: 'Singing Sands',
          attribution: 'Kyle Sullivan / BLM California - public domain U.S. Bureau of Land Management material',
          sourceUrl: 'https://commons.wikimedia.org/wiki/File:Mojave_Desert_Sunset_(40480403760).webm',
          license: 'public domain U.S. Bureau of Land Management material',
          fallbackImage: {
            src: '/images/wonders/codex/singing-sands.jpg',
            alt: 'Singing Sands source image',
            attribution: 'Generated by ChatGPT image generation (OpenAI)',
            sourceUrl: 'https://chatgpt.com/',
            license: 'AI-generated image, non-commercial project',
          },
        },
      }),
      { onResolve },
      { reducedMotion: false },
    );

    expect(document.querySelector('source')?.getAttribute('src')).toBe('/videos/wonders/singing-sands-mojave-sunset.mp4');
    expect(document.body.textContent).toContain('Kyle Sullivan / BLM California');
    click('[data-wonder-discovery-action="open-atlas"]');
    expect(onResolve).toHaveBeenCalledWith('open-atlas');

    play.mockRestore();
  });

  it('keeps the static ceremony visual in reduced motion when a video preview exists', () => {
    createWonderDiscoveryCeremony(
      document.body,
      item({ videoPreview: videoPreview('natural-reveal') }),
      { onResolve: () => {} },
      { reducedMotion: true },
    );

    expect(document.querySelector('[data-wonder-video-view]')).toBeNull();
    expect(document.querySelector('[data-wonder-spectacle-mode="reveal-static"]')).toBeTruthy();
  });

  it('uses static spectacle for reduced-motion reveal', () => {
    createWonderDiscoveryCeremony(document.body, item(), { onResolve: () => {} }, { reducedMotion: true });

    expect(document.querySelector('[data-wonder-spectacle-mode="reveal-static"]')).toBeTruthy();
    expect(document.querySelector('[data-vignette-motion="static"]')).toBeTruthy();
  });

  it('resolves exactly once for repeated action clicks', () => {
    const onResolve = vi.fn();
    createWonderDiscoveryCeremony(document.body, item(), { onResolve }, { reducedMotion: false });
    const continueButton = document.querySelector('[data-wonder-discovery-action="continue"]')!;
    const skipButton = document.querySelector('[data-wonder-discovery-action="skip"]')!;
    const atlasButton = document.querySelector('[data-wonder-discovery-action="open-atlas"]')!;

    continueButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    skipButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    atlasButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith('continue');
    expect(document.querySelector('#wonder-discovery-ceremony')).toBeNull();
  });

  it('returns open-atlas when the Atlas action is selected', () => {
    const onResolve = vi.fn();
    createWonderDiscoveryCeremony(document.body, item(), { onResolve }, { reducedMotion: false });

    click('[data-wonder-discovery-action="open-atlas"]');

    expect(onResolve).toHaveBeenCalledWith('open-atlas');
  });

  it('uses static mode for reduced motion and keeps actions available before timers run', () => {
    const onResolve = vi.fn();
    createWonderDiscoveryCeremony(document.body, item(), { onResolve }, { reducedMotion: true });

    expect(document.querySelector('[data-wonder-discovery-motion="static"]')).toBeTruthy();
    expect(document.querySelector('[data-vignette-motion="static"]')).toBeTruthy();
    click('[data-wonder-discovery-action="skip"]');
    expect(onResolve).toHaveBeenCalledWith('skip');
  });

  it('inserts dynamic text safely', () => {
    createWonderDiscoveryCeremony(
      document.body,
      item({ name: '<img src=x onerror=alert(1)>', revealLine: '<script>alert(1)</script>' }),
      { onResolve: () => {} },
      { reducedMotion: false },
    );

    expect(document.body.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(document.body.innerHTML).not.toContain('<script>alert(1)</script>');
  });

  it('cancels the settle timer when resolved so phase is not mutated after dismissal', () => {
    const onResolve = vi.fn();
    const overlay = createWonderDiscoveryCeremony(
      document.body,
      item(),
      { onResolve },
      { reducedMotion: false, revealDurationMs: 3600 },
    );

    expect(overlay.dataset.wonderDiscoveryPhase).toBeUndefined();
    click('[data-wonder-discovery-action="skip"]');
    expect(onResolve).toHaveBeenCalledWith('skip');

    vi.advanceTimersByTime(4000);
    expect(overlay.dataset.wonderDiscoveryPhase).toBeUndefined();
  });

  it('cancels the previous ceremony settle timer on replacement and ignores clicks on detached overlays', () => {
    const firstResolve = vi.fn();
    const secondResolve = vi.fn();
    const firstOverlay = createWonderDiscoveryCeremony(
      document.body,
      item(),
      { onResolve: firstResolve },
      { reducedMotion: false, revealDurationMs: 3600 },
    );
    const firstContinue = firstOverlay.querySelector('[data-wonder-discovery-action="continue"]') as HTMLButtonElement;

    const secondOverlay = createWonderDiscoveryCeremony(
      document.body,
      item({ name: 'Second Wonder' }),
      { onResolve: secondResolve },
      { reducedMotion: false, revealDurationMs: 3600 },
    );

    vi.advanceTimersByTime(4000);
    expect(firstOverlay.dataset.wonderDiscoveryPhase).toBeUndefined();
    expect(secondOverlay.dataset.wonderDiscoveryPhase).toBe('settled');

    firstContinue.click();
    expect(firstResolve).not.toHaveBeenCalled();

    // External detachment without clicking an action also prevents stale clicks from resolving.
    const secondContinue = secondOverlay.querySelector('[data-wonder-discovery-action="continue"]') as HTMLButtonElement;
    secondOverlay.remove();
    secondContinue.click();
    expect(secondResolve).not.toHaveBeenCalled();
  });

  it('tears down existing ceremony across containers and ignores modifier-held Escape', () => {
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    const firstResolve = vi.fn();
    const secondResolve = vi.fn();

    const firstOverlay = createWonderDiscoveryCeremony(
      firstContainer,
      item(),
      { onResolve: firstResolve },
      { reducedMotion: false, revealDurationMs: 3600 },
    );
    const secondOverlay = createWonderDiscoveryCeremony(
      secondContainer,
      item({ name: 'Cross Container Wonder' }),
      { onResolve: secondResolve },
      { reducedMotion: false, revealDurationMs: 3600 },
    );

    expect(document.querySelectorAll('#wonder-discovery-ceremony')).toHaveLength(1);
    expect(firstOverlay.isConnected).toBe(false);
    vi.advanceTimersByTime(4000);
    expect(firstOverlay.dataset.wonderDiscoveryPhase).toBeUndefined();

    // Modifier-held Escape must not dismiss the ceremony.
    secondOverlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', ctrlKey: true, bubbles: true }));
    secondOverlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', metaKey: true, bubbles: true }));
    secondOverlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', altKey: true, bubbles: true }));
    expect(secondResolve).not.toHaveBeenCalled();
    expect(secondOverlay.isConnected).toBe(true);

    // Plain Escape still resolves once.
    secondOverlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(secondResolve).toHaveBeenCalledTimes(1);
    expect(secondResolve).toHaveBeenCalledWith('skip');
  });
});
