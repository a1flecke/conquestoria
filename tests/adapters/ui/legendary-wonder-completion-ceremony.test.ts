// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import type { LegendaryWonderCompletionCeremonyItem } from '@/application/view-models/wonders/legendary-wonder-completion-presentation';
import type { WonderVideoPreviewView } from '@/application/view-models/wonders/codex/video-presentation';
import { createLegendaryWonderCompletionCeremony } from '@/adapters/ui/legendary-wonder-completion-ceremony';

function videoPreview(surface: WonderVideoPreviewView['surface'] = 'legendary-completion'): WonderVideoPreviewView {
  return {
    id: 'video-starvault-paranal-observatory',
    wonderId: 'starvault-observatory',
    surface,
    src: '/videos/wonders/starvault-paranal-observatory.mp4',
    mimeType: 'video/mp4',
    label: 'Starvault Observatory',
    attribution: 'ESO/J. Colosimo - CC BY 4.0',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Morning_observations_time-lapse_at_Paranal.webm',
    license: 'CC BY 4.0',
    audio: 'silent',
    fallbackImage: {
      src: '/images/wonders/codex/observatory.jpg',
      alt: 'Starvault Observatory source image',
      attribution: 'ESO and G. Hudepohl / CC BY 4.0',
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:Paranal_and_the_Pacific_at_sunset_(dsc4088,_retouched,_cropped).jpg',
      license: 'CC BY 4.0',
    },
  };
}

function item(overrides: Partial<LegendaryWonderCompletionCeremonyItem> = {}): LegendaryWonderCompletionCeremonyItem {
  return {
    title: 'Legendary Wonder Completed',
    civId: 'player',
    cityId: 'city-river',
    wonderId: 'oracle-of-delphi',
    turnCompleted: 42,
    name: 'Oracle of Delphi',
    cityName: 'city-river',
    achievementLine: 'city-river has completed a work that will shape its legacy.',
    rewardSummary: '+20% science in this city',
    rewardActiveLabel: 'Reward active',
    visual: getWonderVisualDefinition('oracle-of-delphi'),
    ...overrides,
  };
}

describe('legendary-wonder-completion-ceremony', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('renders completion copy and actions', () => {
    createLegendaryWonderCompletionCeremony(document.body, item(), { onResolve: () => {} }, { reducedMotion: false });

    expect(document.body.textContent).toContain('Legendary Wonder Completed');
    expect(document.body.textContent).toContain('Oracle of Delphi');
    expect(document.body.textContent).toContain('city-river');
    expect(document.body.textContent).toContain('Reward active');
    expect(document.querySelector('[data-legendary-completion-action="continue"]')).toBeTruthy();
    expect(document.querySelector('[data-legendary-completion-action="open-city"]')).toBeTruthy();
    expect(document.querySelector('[data-legendary-completion-action="open-journal"]')).toBeTruthy();
    expect(document.querySelector('[data-legendary-completion-action="skip"]')).toBeTruthy();
  });

  it('resolves exactly once for repeated clicks', () => {
    const onResolve = vi.fn();
    createLegendaryWonderCompletionCeremony(document.body, item(), { onResolve }, { reducedMotion: false });
    const continueButton = document.querySelector('[data-legendary-completion-action="continue"]')!;
    const skipButton = document.querySelector('[data-legendary-completion-action="skip"]')!;

    continueButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    skipButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith('continue');
    expect(document.querySelector('#legendary-wonder-completion-ceremony')).toBeNull();
  });

  it('uses the video view for supported legendary completions while keeping actions clickable', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const onResolve = vi.fn();
    createLegendaryWonderCompletionCeremony(
      document.body,
      item({ videoPreview: videoPreview('legendary-completion') }),
      { onResolve },
      { reducedMotion: false },
    );

    expect(document.querySelector('[data-wonder-video-view]')).toBeTruthy();
    document.querySelector<HTMLButtonElement>('[data-legendary-completion-action="continue"]')?.click();
    expect(onResolve).toHaveBeenCalledWith('continue');

    play.mockRestore();
  });

  it('uses the Stage 3C legendary video view while keeping completion actions clickable', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const onResolve = vi.fn();
    createLegendaryWonderCompletionCeremony(
      document.body,
      item({
        wonderId: 'ironroot-foundry',
        name: 'Ironroot Foundry',
        visual: getWonderVisualDefinition('ironroot-foundry'),
        videoPreview: {
          ...videoPreview('legendary-completion'),
          id: 'video-ironroot-foundry-steel-forging',
          wonderId: 'ironroot-foundry',
          src: '/videos/wonders/ironroot-foundry-steel-forging.mp4',
          label: 'Ironroot Foundry',
          attribution: 'Sounds of Changes - CC BY 3.0',
          sourceUrl: 'https://commons.wikimedia.org/wiki/File:Smithy-_steel_forging_(2).webm',
          license: 'CC BY 3.0',
          fallbackImage: {
            src: '/images/wonders/codex/foundry.jpg',
            alt: 'Ironroot Foundry source image',
            attribution: 'Nlynch / CC BY-SA 3.0',
            sourceUrl: 'https://commons.wikimedia.org/wiki/File:Saugus_Iron_Works_National_Historic_Site.JPG',
            license: 'CC BY-SA 3.0',
          },
        },
      }),
      { onResolve },
      { reducedMotion: false },
    );

    expect(document.querySelector('source')?.getAttribute('src')).toBe('/videos/wonders/ironroot-foundry-steel-forging.mp4');
    expect(document.body.textContent).toContain('Sounds of Changes - CC BY 3.0');
    document.querySelector<HTMLButtonElement>('[data-legendary-completion-action="open-journal"]')?.click();
    expect(onResolve).toHaveBeenCalledWith('open-journal');

    play.mockRestore();
  });

  it('keeps the static legendary ceremony visual in reduced motion', () => {
    createLegendaryWonderCompletionCeremony(
      document.body,
      item({ videoPreview: videoPreview('legendary-completion') }),
      { onResolve: () => {} },
      { reducedMotion: true },
    );

    expect(document.querySelector('[data-wonder-video-view]')).toBeNull();
    expect(document.querySelector('[data-vignette-motion="static"]')).toBeTruthy();
  });

  it('pauses active video on dismissal or replacement and ignores clicks after external removal', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const firstResolve = vi.fn();
    const secondResolve = vi.fn();
    try {
      const first = createLegendaryWonderCompletionCeremony(
        document.body,
        item({ videoPreview: videoPreview('legendary-completion') }),
        { onResolve: firstResolve },
        { reducedMotion: false },
      );
      const firstContinue = first.querySelector<HTMLButtonElement>('[data-legendary-completion-action="continue"]')!;

      // Replacing the ceremony tears down the previous video and detaches the old overlay.
      createLegendaryWonderCompletionCeremony(
        document.body,
        item({ videoPreview: videoPreview('legendary-completion') }),
        { onResolve: secondResolve },
        { reducedMotion: false },
      );
      expect(pause).toHaveBeenCalledTimes(1);

      // Clicking a button on the detached overlay must not fire the old callback.
      firstContinue.click();
      expect(firstResolve).not.toHaveBeenCalled();

      // Dismissing the active ceremony pauses its video too.
      document.querySelector<HTMLButtonElement>('[data-legendary-completion-action="continue"]')?.click();
      expect(secondResolve).toHaveBeenCalledWith('continue');
      expect(pause).toHaveBeenCalledTimes(2);
    } finally {
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it('tears down existing completion ceremony across containers and ignores modifier-held Escape', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    const firstResolve = vi.fn();
    const secondResolve = vi.fn();
    try {
      const first = createLegendaryWonderCompletionCeremony(
        firstContainer,
        item({ videoPreview: videoPreview('legendary-completion') }),
        { onResolve: firstResolve },
        { reducedMotion: false },
      );
      const second = createLegendaryWonderCompletionCeremony(
        secondContainer,
        item({ name: 'Second Completion' }),
        { onResolve: secondResolve },
        { reducedMotion: false },
      );

      expect(document.querySelectorAll('#legendary-wonder-completion-ceremony')).toHaveLength(1);
      expect(first.isConnected).toBe(false);
      expect(pause).toHaveBeenCalledTimes(1);

      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', ctrlKey: true, bubbles: true }));
      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', metaKey: true, bubbles: true }));
      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', altKey: true, bubbles: true }));
      expect(secondResolve).not.toHaveBeenCalled();
      expect(second.isConnected).toBe(true);

      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(secondResolve).toHaveBeenCalledTimes(1);
      expect(secondResolve).toHaveBeenCalledWith('skip');
    } finally {
      play.mockRestore();
      pause.mockRestore();
    }
  });
});
