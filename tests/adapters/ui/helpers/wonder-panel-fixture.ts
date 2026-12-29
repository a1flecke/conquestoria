import type { WorkingState } from '@/core/working-state';
import { owned } from '../../../helpers/owned-state';
import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../../helpers/fixture-value';
import type { City, } from '@/core/types';
import type { LegendaryWonderPresentationEntry } from '@/application/view-models/wonders/legendary-wonder-presentation';
import { makeLegendaryWonderFixture } from '../../../systems/helpers/legendary-wonder-fixture';

class MockElement {
  tagName: string;
  children: MockElement[] = [];
  style = { cssText: '', display: '', background: '' };
  dataset: Record<string, string> = {};
  id = '';
  textContent = '';
  innerHTML = '';
  private _listeners: Map<string, Array<() => void>> = new Map();

  constructor(tagName: string = 'div') {
    this.tagName = tagName.toUpperCase();
  }

  appendChild(child: MockElement): MockElement {
    this.children.push(child);
    return child;
  }

  hasChildNodes(): boolean {
    return this.children.length > 0;
  }

  remove(): void {}

  addEventListener(event: string, handler: () => void): void {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event)!.push(handler);
  }

  click(): void {
    for (const handler of this._listeners.get('click') ?? []) {
      handler();
    }
  }

  querySelector(selector?: string): MockElement | null {
    if (!selector) {
      return null;
    }

    const idMatch = selector.match(/^#(.+)$/);
    if (idMatch) {
      // Return a shared element tracked by id so listeners registered on it survive
      const id = idMatch[1];
      const existing = this.children.find(c => c.id === id);
      if (existing) return existing;
      // Create a proxy element stored by id for later retrieval
      const el = new MockElement();
      el.id = fixtureValue(id);
      this.children.push(el);
      return el;
    }

    const dataTextMatch = selector.match(/^\[data-text="(.+)"\]$/);
    if (dataTextMatch) {
      const key = dataTextMatch[1];
      const parent = this;
      return {
        ...new MockElement(),
        set textContent(value: string) {
          parent.innerHTML = parent.innerHTML.replace(
            new RegExp(`(<[^>]*data-text="${key}"[^>]*>)(.*?)(</[^>]+>)`),
            `$1${value}$3`,
          );
        },
        get textContent() {
          return '';
        },
      } as MockElement;
    }

    return null;
  }

  querySelectorAll(): MockElement[] {
    return [];
  }
}

class MockDocument {
  createElement(tag: string): MockElement {
    return new MockElement(tag);
  }
}

function collectRawText(node: unknown): string {
  const current = node as {
    textContent?: string;
    children?: ArrayLike<unknown>;
    childNodes?: ArrayLike<unknown>;
  };
  if (current.childNodes) {
    return Array.from(current.childNodes)
      .map(child => {
        const candidate = child as { nodeType?: number; textContent?: string };
        return candidate.nodeType === 3 ? candidate.textContent ?? '' : collectRawText(child);
      })
      .filter(Boolean)
      .join('');
  }
  const children = Array.from(current.children ?? []);
  return [current.textContent, ...children.map(collectRawText)].filter(Boolean).join('');
}

export function collectText(node: unknown): string {
  return collectRawText(node).replace(/\s+/g, ' ').trim();
}

export function makeWonderPanelFixture(): { container: HTMLElement; city: Draft<City>; state: WorkingState } {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    (globalThis as typeof globalThis & { document?: Document }).document = new MockDocument() as unknown as Document;
  }

  const state = makeLegendaryWonderFixture({ completedTechs: ['philosophy', 'sacred-sites'], resources: ['stone'] });
  const city = owned(state.cities, 'city-river');

  const container = typeof document !== 'undefined' && typeof document.createElement === 'function'
    ? document.createElement('div')
    : new MockElement() as unknown as HTMLElement;

  if (typeof HTMLElement !== 'undefined' && container instanceof HTMLElement && document.body) {
    document.body.appendChild(container);
  }

  return {
    container,
    city,
    state,
  };
}

export function makeWonderPresentationEntry(
  overrides: Partial<LegendaryWonderPresentationEntry> = {},
): LegendaryWonderPresentationEntry {
  return {
    wonderId: 'oracle-of-delphi',
    queueItemId: 'legendary:oracle-of-delphi',
    name: 'Oracle of Delphi',
    era: 3,
    productionCost: 120,
    rewardSummary: '+60 research immediately.',
    visibleState: 'questing',
    eligibilityState: 'near',
    phase: 'questing',
    questCompleted: 0,
    questTotal: 2,
    questSteps: [
      { id: 'first', description: 'Discover a natural wonder.', completed: false },
      { id: 'second', description: 'Establish a pilgrimage route.', completed: false },
    ],
    investedProduction: 0,
    transferableProduction: 0,
    missingRequirements: [],
    canStartBuild: false,
    startActionLabel: null,
    progressPercent: 0,
    turnsRemaining: null,
    milestoneLabel: null,
    queueContinuityLabel: null,
    productionResumedLabel: null,
    recoveryLabel: null,
    raceTensionLabel: null,
    ...overrides,
  };
}
