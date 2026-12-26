import { describe, expect, it } from 'vitest';
import { once, oncePerSize } from '@/kernel/memoize';

describe('once', () => {
  it('builds on first use only, including a value of undefined', () => {
    let builds = 0;
    const get = once(() => { builds++; return undefined; });
    expect(builds).toBe(0);
    get();
    get();
    expect(builds).toBe(1);
  });
});

describe('oncePerSize', () => {
  it('builds again only when the size changes', () => {
    const items = ['a'];
    let builds = 0;
    const get = oncePerSize(() => items.length, () => { builds++; return items.join(''); });
    expect(get()).toBe('a');
    items[0] = 'z';
    expect(get()).toBe('a');
    items.push('b');
    expect(get()).toBe('zb');
    expect(builds).toBe(2);
  });
});
