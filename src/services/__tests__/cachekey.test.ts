import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../db/db';
import { resolveInitialViewMode } from '../../store/reader';
import { useSettings } from '../../store/settings';
import {
  cacheKey,
  getCachedTranslations,
  getCachedTranslationsDetailed,
  glossaryFingerprint,
  saveManualTranslation,
  unlockManualTranslation,
} from '../translate';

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
    await db.glossary.clear();
    useSettings.getState().set({ providers: [], translateProviderId: null, targetLang: 'zh-CN' });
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

  it('isolates fallback cache by targetLang and classifies stale-glossary and stale-model provenance', async () => {
    const pCfg = { id: 'p1', name: 'OpenAI', kind: 'openai' as const, apiKey: 'sk-x', model: 'gpt-4o' };
    useSettings.getState().set({ providers: [pCfg], translateProviderId: 'p1', targetLang: 'zh-CN' });

    const gHashOld = await glossaryFingerprint([{ id: 'g1', source: 'attention', target: '旧注意力', scope: 'global', createdAt: 1 }], 'self-attention block');
    await db.glossary.add({ id: 'g1', source: 'attention', target: '注意力机制', scope: 'global', createdAt: 10 });

    await db.translations.bulkPut([
      {
        key: 'k-ja',
        docId: 'd1',
        source: 'Only Japanese translated',
        result: '日本語訳',
        targetLang: 'ja',
        createdAt: 500,
      },
      {
        key: 'k-stale-gloss',
        docId: 'd1',
        source: 'self-attention block',
        result: '自旧注意力模块',
        targetLang: 'zh-CN',
        providerKind: 'openai',
        model: 'gpt-4o',
        glossaryHash: gHashOld,
        createdAt: 400,
      },
      {
        key: 'k-stale-model',
        docId: 'd1',
        source: 'plain text without glossary',
        result: '无术语纯文本',
        targetLang: 'zh-CN',
        providerKind: 'openai',
        model: 'gpt-3.5-turbo',
        glossaryHash: '',
        createdAt: 450,
      },
    ]);

    const res = await getCachedTranslationsDetailed(
      ['Only Japanese translated', 'self-attention block', 'plain text without glossary'],
      { docId: 'd1' },
    );
    expect(res[0]).toEqual({ result: '', kind: 'miss', manual: false });
    expect(res[1].kind).toBe('stale-glossary');
    expect(res[1].result).toBe('自旧注意力模块');
    expect(res[2].kind).toBe('stale-model');
    expect(res[2].result).toBe('无术语纯文本');
  });

  it('prioritizes locked manual translations over machine cache and reverts cleanly on unlock', async () => {
    const pCfg = { id: 'p1', name: 'OpenAI', kind: 'openai' as const, apiKey: 'sk-x', model: 'gpt-4o' };
    useSettings.getState().set({ providers: [pCfg], translateProviderId: 'p1', targetLang: 'zh-CN' });
    await db.translations.put({
      key: 'auto-1',
      docId: 'd1',
      source: 'Residual connection',
      result: '残差连接（机器）',
      targetLang: 'zh-CN',
      providerKind: 'openai',
      model: 'gpt-4o',
      glossaryHash: '',
      createdAt: 100,
    });

    await saveManualTranslation('d1', 'Residual connection', '跳跃残差连接（人工锁定）');
    const locked = await getCachedTranslationsDetailed(['Residual connection'], { docId: 'd1' });
    expect(locked[0].kind).toBe('manual');
    expect(locked[0].manual).toBe(true);
    expect(locked[0].result).toBe('跳跃残差连接（人工锁定）');

    await unlockManualTranslation('d1', 'Residual connection');
    const unlocked = await getCachedTranslationsDetailed(['Residual connection'], { docId: 'd1' });
    expect(unlocked[0].manual).toBe(false);
    expect(unlocked[0].result).toBe('残差连接（机器）');
  });

  it('auto-opens translated papers with translation visible while respecting explicit original-only preference', () => {
    expect(resolveInitialViewMode({ cachedTranslationsCount: 12, isNarrowScreen: false })).toBe('dual');
    expect(resolveInitialViewMode({ cachedTranslationsCount: 12, isNarrowScreen: true })).toBe('translated');
    expect(resolveInitialViewMode({ savedViewMode: 'original', cachedTranslationsCount: 50, isNarrowScreen: false })).toBe('original');
    expect(resolveInitialViewMode({ savedViewMode: 'translated', cachedTranslationsCount: 0, isNarrowScreen: false })).toBe('translated');
    expect(resolveInitialViewMode({ cachedTranslationsCount: 1, isNarrowScreen: false })).toBe('original');
  });
});
