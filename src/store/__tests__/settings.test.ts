import { describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => {
  const map = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, String(v));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockStorage, addEventListener: () => {}, removeEventListener: () => {} },
    configurable: true,
    writable: true,
  });
  return { map, mockStorage };
});

import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY, clampConcurrency, useSettings, type Settings } from '../settings';

describe('settings defaults and v2 migration', () => {
  it('defaults chatContextMode to full and chatCompactionMode to llm', () => {
    const state = useSettings.getState();
    expect(state.chatContextMode).toBe('full');
    expect(state.chatCompactionMode).toBe('llm');
  });

  it('migrates v1 settings to full context (preserving none) and llm compaction', async () => {
    const opts = useSettings.persist.getOptions();
    expect(opts.version).toBe(2);
    const migrate = opts.migrate!;

    const fromSmart = await migrate(
      { chatContextMode: 'smart', chatCompactionMode: 'instant', readerFontSize: 17 } as Partial<Settings>,
      1,
    );
    expect(fromSmart).toMatchObject({
      chatContextMode: 'full',
      chatCompactionMode: 'llm',
      readerFontSize: 17,
    });

    const fromNone = await migrate(
      { chatContextMode: 'none', chatCompactionMode: 'instant' } as Partial<Settings>,
      1,
    );
    expect(fromNone).toMatchObject({
      chatContextMode: 'none',
      chatCompactionMode: 'llm',
    });
  });

  it('preserves explicit smart and instant choices on v2 merge and real rehydrate', async () => {
    const opts = useSettings.persist.getOptions();
    const merged = opts.merge!(
      { chatContextMode: 'smart', chatCompactionMode: 'instant' } as Partial<Settings>,
      useSettings.getState(),
    );
    expect(merged.chatContextMode).toBe('smart');
    expect(merged.chatCompactionMode).toBe('instant');

    storage.map.set(
      'paperbridge-settings',
      JSON.stringify({ version: 1, state: { chatContextMode: 'smart', chatCompactionMode: 'instant' } }),
    );
    await useSettings.persist.rehydrate();
    expect(useSettings.getState().chatContextMode).toBe('full');
    expect(useSettings.getState().chatCompactionMode).toBe('llm');

    storage.map.set(
      'paperbridge-settings',
      JSON.stringify({ version: 2, state: { chatContextMode: 'smart', chatCompactionMode: 'instant' } }),
    );
    await useSettings.persist.rehydrate();
    expect(useSettings.getState().chatContextMode).toBe('smart');
    expect(useSettings.getState().chatCompactionMode).toBe('instant');
  });

  it('defaults concurrency to 3 and clamps up to 10', () => {
    expect(DEFAULT_CONCURRENCY).toBe(3);
    expect(MAX_CONCURRENCY).toBe(10);
    expect(useSettings.getState().concurrency).toBe(3);

    expect(clampConcurrency(undefined)).toBe(3);
    expect(clampConcurrency(0)).toBe(3);
    expect(clampConcurrency(Number.NaN)).toBe(3);
    expect(clampConcurrency(Number.POSITIVE_INFINITY)).toBe(3);
    expect(clampConcurrency(-2)).toBe(1);
    expect(clampConcurrency(1)).toBe(1);
    expect(clampConcurrency(7)).toBe(7);
    expect(clampConcurrency(10)).toBe(10);
    expect(clampConcurrency(25)).toBe(10);

    useSettings.getState().set({ concurrency: 8 });
    expect(useSettings.getState().concurrency).toBe(8);
    useSettings.getState().set({ concurrency: 99 });
    expect(useSettings.getState().concurrency).toBe(10);
    useSettings.getState().set({ concurrency: DEFAULT_CONCURRENCY });
  });
});
