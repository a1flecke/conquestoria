import { describe, expect, it, vi } from 'vitest';
import { lazyRecord } from '@/engine/ai/ai-lazy-record';

describe('lazyRecord (#1934)', () => {
  it('works a value out only when it is read, and once', () => {
    const compute = vi.fn((key: string) => key.length);
    const record = lazyRecord(['a', 'bb'], compute);
    expect(compute).not.toHaveBeenCalled();
    expect(record.bb).toBe(2);
    expect(record.bb).toBe(2);
    expect(compute.mock.calls).toEqual([['bb']]);
  });

  it('otherwise reads like the plain record', () => {
    const record = lazyRecord(['a', 'bb'], key => key.length);
    expect(record.missing).toBeUndefined();
    expect({ ...record }).toEqual({ a: 1, bb: 2 });
  });
});
