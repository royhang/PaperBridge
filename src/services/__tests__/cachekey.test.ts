import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../db/db';
import { resolveInitialViewMode } from '../../store/reader';
import { useSettings } from '../../store/settings';
import { cacheKey, getCachedTranslations } from '../translate';

type Snap = Parameters<typeof cacheKey>[0];
const base = {
  cfg: { id: 'x', name: 'X', kind: 'openai', apiKey: 'k', model: 'm' },
  provider: {},
  from: 'auto',
  to: 'zh',
  template: 'Translate {{from}} to {{to}}.{{context}}',
  glossary: [],
  title: 'arXiv 1706.03762',
  extra: '',
} as unknown as Snap;

describe('cacheKey & resilient translation cache', () => {
  beforeEach(async () => {
    await db.translations.clear();
    useSettings.getState().set({ providers: [], translateProviderId: null });
  });

  it('survives a document rename (title only feeds the prompt context)', async () => {
    expect(await cacheKey({ ...base, title: 'Attention Is All You Need' }, 'hello')).toBe(await cacheKey(base, 'hello'));
  });
  it('still separates models, languages and extra rules', async () => {
    const k = await cacheKey(base, 'hello');
    expect(await cacheKey({ ...base, to: 'ja' } as Snap, 'hello')).not.toBe(k);
    expect(await cacheKey({ ...base, extra: 'keep {v0}' }, 'hello')).not.toBe(k);
    expect(await cacheKey({ ...base, cfg: { ...base.cfg, model: 'n' } }, 'hello')).not.toBe(k);
  });

  it('reuses cached doc translations by source even when no provider is configured or model changed', async () => {
    await db.translations.bulkPut([
      { key: 'old-k', docId: 'd1', source: 'Para 1', result: '旧译文 1', createdAt: 100 },
      { key: 'new-k', docId: 'd1', source: 'Para 1', result: '新译文 1', createdAt: 200 },
      { key: 'other-doc', docId: 'd2', source: 'Para 2', result: '其他文档', createdAt: 300 },
    ]);
    const got = await getCachedTranslations(['Para 1', 'Para 2'], { docId: 'd1' });
    expect(got).toEqual(['新译文 1', '']);
  });

  it('auto-opens translated papers with translation visible while respecting explicit original-only preference', () => {
    expect(resolveInitialViewMode({ cachedTranslationsCount: 12, isNarrowScreen: false })).toBe('dual');
    expect(resolveInitialViewMode({ cachedTranslationsCount: 12, isNarrowScreen: true })).toBe('translated');
    expect(resolveInitialViewMode({ savedViewMode: 'original', cachedTranslationsCount: 50, isNarrowScreen: false })).toBe('original');
    expect(resolveInitialViewMode({ savedViewMode: 'translated', cachedTranslationsCount: 0, isNarrowScreen: false })).toBe('translated');
    expect(resolveInitialViewMode({ cachedTranslationsCount: 1, isNarrowScreen: false })).toBe('original');
  });
});
