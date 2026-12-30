import { db, sha256Hex, type GlossaryEntry } from '../db/db';
import { createProvider } from '../providers';
import { makeContext } from '../providers/http';
import {
  LANGUAGES,
  ProviderError,
  type ChatMessage,
  type LangCode,
  type LLMProvider,
  type Provider,
  type ProviderConfig,
} from '../providers/types';
import { clampConcurrency, getSettings } from '../store/settings';
import { createLimiter } from './limiter';

export function langLabel(code: LangCode): string {
  if (code === 'auto') return 'the source language';
  const l = LANGUAGES.find((x) => x.code === code);
  return l ? `${l.label} (${code})` : code;
}

export function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
}

export function getProviderConfig(id: string | null): ProviderConfig | null {
  if (!id) return null;
  return getSettings().providers.find((p) => p.id === id) ?? null;
}

export function instantiate(cfg: ProviderConfig): Provider {
  const s = getSettings();
  return createProvider(cfg, makeContext(cfg, s.proxyUrl, s.proxyToken));
}

export class NoProviderError extends Error {
  constructor(what: string) {
    super(`尚未配置${what}，请先在「设置」中添加 API 并选择。`);
    this.name = 'NoProviderError';
  }
}

export function getTranslator(): { cfg: ProviderConfig; provider: Provider } {
  const cfg = getProviderConfig(getSettings().translateProviderId);
  if (!cfg) throw new NoProviderError('翻译服务');
  return { cfg, provider: instantiate(cfg) };
}

export function getChatLLM(): { cfg: ProviderConfig; provider: LLMProvider } {
  const s = getSettings();
  let cfg = getProviderConfig(s.chatProviderId);
  // Fall back to the translate provider if it is an LLM.
  if (!cfg) {
    const t = getProviderConfig(s.translateProviderId);
    if (t && ['openai', 'anthropic', 'gemini'].includes(t.kind)) cfg = t;
  }
  if (!cfg) throw new NoProviderError('大模型（用于解释 / 问答）');
  const provider = instantiate(cfg);
  if (provider.type !== 'llm') throw new NoProviderError('大模型（用于解释 / 问答）');
  return { cfg, provider };
}

// ---------------------------------------------------------------- glossary

export const MAX_STABLE_GLOSSARY_ENTRIES = 120;
export const MAX_STABLE_GLOSSARY_CHARS = 4000;

const compareGlossaryEntries = (a: GlossaryEntry, b: GlossaryEntry) =>
  a.source.toLowerCase().localeCompare(b.source.toLowerCase()) || a.source.localeCompare(b.source);

export async function loadGlossary(docId?: string): Promise<GlossaryEntry[]> {
  const scopes = docId ? ['global', docId] : ['global'];
  const rows = await db.glossary.where('scope').anyOf(scopes).toArray();
  // doc-scoped entries override global ones with the same source term
  const map = new Map<string, GlossaryEntry>();
  for (const r of rows.sort((a, b) => (a.scope === 'global' ? -1 : 1) - (b.scope === 'global' ? -1 : 1))) {
    map.set(r.source.toLowerCase(), r);
  }
  return [...map.values()];
}

/** Only include glossary terms that actually occur in the text, to keep prompts small. */
export function relevantGlossary(glossary: GlossaryEntry[], text: string): GlossaryEntry[] {
  const lower = text.toLowerCase();
  return glossary.filter((g) => g.source && lower.includes(g.source.toLowerCase()));
}

/**
 * Pick the glossary list sent in the LLM system prompt:
 * for document-scoped requests within `MAX_STABLE_GLOSSARY_ENTRIES` and `MAX_STABLE_GLOSSARY_CHARS`,
 * send the full deterministically sorted glossary so every batch of the same paper shares a
 * byte-identical prefix. Oversized glossaries fall back to matched terms for that batch.
 */
export function selectPromptGlossary(
  glossary: GlossaryEntry[],
  text: string,
  stableDocGlossary: boolean,
): GlossaryEntry[] {
  const valid = glossary.filter((g) => g.source);
  let useFull = false;
  if (stableDocGlossary && valid.length <= MAX_STABLE_GLOSSARY_ENTRIES) {
    let chars = 0;
    for (const e of valid) chars += e.source.length + e.target.length + 6;
    useFull = chars <= MAX_STABLE_GLOSSARY_CHARS;
  }
  const picked = useFull ? valid : relevantGlossary(valid, text);
  return [...picked].sort(compareGlossaryEntries);
}

function glossaryBlock(entries: GlossaryEntry[]): string {
  if (!entries.length) return '';
  return (
    '\n- Use this glossary consistently (source → target):\n' +
    entries.map((e) => `  ${e.source} → ${e.target}`).join('\n')
  );
}

// ---------------------------------------------------------------- prompts

export interface TranslateOpts {
  docId?: string;
  docTitle?: string;
  signal?: AbortSignal;
  /** Extra instruction appended to the LLM system prompt (e.g. keep {v0} placeholders). Part of the cache key. */
  extraRule?: string;
  /** Bulk request (full text, repairs, export): waits for one of the shared "并发数" slots. */
  bulk?: boolean;
  /** Bulk request a page is waiting for (a repair retry): takes the next free slot ahead of queued batches. */
  urgent?: boolean;
  /** Allow bypassing even manually locked translations (default false: locked manual edits are preserved). */
  overrideManual?: boolean;
  /** translateBatch: called with (index, text) for each segment as soon as the model has finished it (not cached yet). */
  onSegment?: (index: number, text: string) => void;
}

/** Shared cap on bulk translation requests (see limiter.ts). */
export const bulkSlots = createLimiter(() => clampConcurrency(getSettings().concurrency));
const inSlot = <T>(opts: TranslateOpts, fn: () => Promise<T>): Promise<T> => (opts.bulk === false ? fn() : bulkSlots.run(fn, opts.urgent, opts.signal));

/**
 * Everything that influences a translation, captured once per call so the
 * request and the cache key can never disagree (e.g. if the user switches the
 * target language while a request is in flight).
 */
interface Snapshot {
  cfg: ProviderConfig;
  provider: Provider;
  from: LangCode;
  to: LangCode;
  template: string;
  glossary: GlossaryEntry[];
  title: string;
  extra: string;
  hasDocId: boolean;
}

async function snapshot(opts: TranslateOpts, cfgOverride?: ProviderConfig): Promise<Snapshot> {
  const s = getSettings();
  const cfg = cfgOverride ?? getTranslator().cfg;
  return {
    cfg,
    provider: instantiate(cfg),
    from: s.sourceLang,
    to: s.targetLang,
    template: s.prompts.translateSystem,
    glossary: await loadGlossary(opts.docId),
    title: opts.docTitle ?? '',
    extra: opts.extraRule ?? '',
    hasDocId: Boolean(opts.docId),
  };
}

const isLLMKind = (cfg: ProviderConfig) => cfg.kind === 'openai' || cfg.kind === 'anthropic' || cfg.kind === 'gemini';

function buildSystemPrompt(snap: Snapshot, text: string): string {
  return fillTemplate(snap.template + (snap.extra ? `\n- ${snap.extra}` : ''), {
    from: langLabel(snap.from),
    to: langLabel(snap.to),
    glossary: glossaryBlock(selectPromptGlossary(snap.glossary, text, snap.hasDocId)),
    context: snap.title ? `\n- Context: the text is from the paper "${snap.title}".` : '',
  });
}

/** Short fingerprint of the relevant glossary subset for staleness checks. */
export async function glossaryFingerprint(glossary: GlossaryEntry[], text: string): Promise<string> {
  const pairs = relevantGlossary(glossary, text)
    .map((e) => [e.source.toLowerCase(), e.target])
    .sort();
  if (!pairs.length) return '';
  return (await sha256Hex(JSON.stringify(pairs))).slice(0, 16);
}

/** Stable key for a manually edited & locked translation of a paragraph in a document & target language. */
export async function manualCacheKey(docId: string, to: LangCode, text: string): Promise<string> {
  return `manual:${await sha256Hex(JSON.stringify([docId, to, text]))}`;
}

export type CacheMatchKind = 'manual' | 'exact' | 'stale-glossary' | 'stale-model' | 'legacy' | 'miss';

export interface CachedTranslationEntry {
  result: string;
  kind: CacheMatchKind;
  manual: boolean;
  model?: string;
  targetLang?: string;
  recordKey?: string;
}

/** Cache key = hash of every input that materially changes the output for this text. */
export function cacheKey(snap: Snapshot, text: string): Promise<string> {
  const { cfg } = snap;
  const llm = isLLMKind(cfg);
  const glossary = llm
    ? relevantGlossary(snap.glossary, text)
        .map((e) => [e.source, e.target])
        .sort()
    : [];
  return sha256Hex(
    JSON.stringify([
      cfg.kind,
      cfg.baseUrl ?? '',
      cfg.model ?? '',
      llm ? (cfg.temperature ?? 0.2) : null,
      snap.from,
      snap.to,
      glossary,
      llm ? snap.template : '',
      // The paper title is only a soft hint in the prompt and is deliberately NOT part of the key:
      // metadata lookups rename documents after import, which would orphan every cached translation.
      llm ? snap.extra : '',
      text,
    ]),
  );
}

async function recordMeta(snap: Snapshot, text: string) {
  const llm = isLLMKind(snap.cfg);
  return {
    sourceLang: snap.from,
    targetLang: snap.to,
    providerKind: snap.cfg.kind,
    model: snap.cfg.model ?? '',
    glossaryHash: llm ? await glossaryFingerprint(snap.glossary, text) : '',
  };
}

async function writeCache(
  key: string,
  source: string,
  result: string,
  docId?: string,
  meta?: Awaited<ReturnType<typeof recordMeta>>,
) {
  if (!result.trim()) return;
  const now = Date.now();
  await db.translations.put({
    key,
    source,
    result,
    docId,
    createdAt: now,
    updatedAt: now,
    ...meta,
  });
}

/** Save a user-edited translation and lock it against machine re-translation overwrites. */
export async function saveManualTranslation(
  docId: string,
  source: string,
  result: string,
  targetLangOverride?: LangCode,
) {
  const to = targetLangOverride ?? getSettings().targetLang;
  const key = await manualCacheKey(docId, to, source);
  const existing = await db.translations.get(key);
  const now = Date.now();
  const rec = {
    key,
    docId,
    source,
    result: result.trim(),
    targetLang: to,
    manual: true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await db.translations.put(rec);
  return rec;
}

/** Unlock a previously locked manual translation (tombstone-safe across cloud sync). */
export async function unlockManualTranslation(docId: string, source: string, targetLangOverride?: LangCode): Promise<void> {
  const to = targetLangOverride ?? getSettings().targetLang;
  const key = await manualCacheKey(docId, to, source);
  const existing = await db.translations.get(key);
  if (!existing) return;
  await db.translations.put({
    ...existing,
    result: '',
    manual: false,
    updatedAt: Date.now(),
  });
}

function abortIfNeeded(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

// ---------------------------------------------------------------- single text (streaming)

/**
 * Translate one piece of text, streaming partial output via onDelta (full text so far).
 * Returns the final translation. Uses and fills the cache.
 */
export async function translateText(
  text: string,
  opts: TranslateOpts & {
    onDelta?: (full: string) => void;
    bypassCache?: boolean;
    /** One-off instruction for this request only (not part of the cache key), e.g. why a retry is needed. */
    hint?: string;
    /** false: do not store the result (the caller stores it with cacheTranslation once it is accepted) */
    cacheWrite?: boolean;
  },
): Promise<string> {
  const snap = await snapshot(opts);
  const { cfg, provider } = snap;
  if (opts.docId && !opts.overrideManual) {
    const manualRow = await db.translations.get(await manualCacheKey(opts.docId, snap.to, text));
    if (manualRow?.manual && manualRow.result.trim()) {
      opts.onDelta?.(manualRow.result);
      return manualRow.result;
    }
  }
  const key = await cacheKey(snap, text);
  if (!opts.bypassCache) {
    const hit = (await db.translations.get(key))?.result;
    if (hit) {
      opts.onDelta?.(hit);
      return hit;
    }
  }
  abortIfNeeded(opts.signal);
  const slot = opts.bulk ? (fn: () => Promise<string>) => inSlot(opts, fn) : (fn: () => Promise<string>) => fn();
  let out = '';
  if (provider.type === 'mt') {
    out = await slot(async () => (await provider.translate({ texts: [text], from: snap.from, to: snap.to, signal: opts.signal }))[0]);
    opts.onDelta?.(out);
  } else {
    const messages: ChatMessage[] = [
      { role: 'system', content: buildSystemPrompt(snap, text) + (opts.hint ? `\n- ${opts.hint}` : '') },
      { role: 'user', content: text },
    ];
    out = await slot(() => {
      const guard = stallGuard(opts.signal);
      return guard.run(async (signal) => {
        let acc = '';
        for await (const d of provider.chat({ messages, signal, temperature: cfg.temperature ?? 0.2 })) {
          acc += d;
          guard.tick();
          opts.onDelta?.(acc);
        }
        return acc.trim();
      });
    });
  }
  if (opts.cacheWrite !== false) await writeCache(key, text, out, opts.docId, await recordMeta(snap, text));
  return out;
}

/**
 * Returns a function that stores an accepted translation of `text` under the key `translateText(text, opts)`
 * reads with the settings of now (call it before the request, so a settings change during the request
 * cannot file the result under the new settings).
 */
export async function cacheWriter(text: string, opts: TranslateOpts): Promise<(result: string) => Promise<void>> {
  const snap = await snapshot(opts);
  const key = await cacheKey(snap, text);
  const meta = await recordMeta(snap, text);
  return (result) => writeCache(key, text, result, opts.docId, meta);
}

// ---------------------------------------------------------------- batches (full-text mode)

const SEG_RE = /<seg id="?(\d+)"?>((?:(?!<seg\b)[\s\S])*?)<\/seg>/g;

export function buildBatchUserMessage(texts: string[]): string {
  return (
    `Translate the following consecutive segments from the same academic paper. Keep domain terminology consistent across segments, translate every clause accurately without omitting words, and preserve all placeholders like {v0} and tags like <s1>…</s1>. Reply with exactly ${texts.length} <seg> elements with the same ids, and nothing else.\n\n` +
    texts.map((t, i) => `<seg id="${i + 1}">${t}</seg>`).join('\n')
  );
}

/** Strict: every id 1..n exactly once, each non-empty; otherwise null. */
export function parseBatchReply(reply: string, n: number): string[] | null {
  const out: string[] = new Array(n).fill('');
  const seen = new Set<number>();
  for (const m of reply.matchAll(SEG_RE)) {
    const idx = Number(m[1]) - 1;
    const value = m[2].trim();
    if (idx < 0 || idx >= n || seen.has(idx) || !value) return null;
    seen.add(idx);
    out[idx] = value;
  }
  return seen.size === n ? out : null;
}

/**
 * Partial recovery when an LLM breaks 1–2 <seg> tags in a batch: keeps every valid, unique id 1..n
 * and marks only missing, empty, or duplicated ids as null so only those segments need fallback requests.
 */
export function parseBatchReplyPartial(reply: string, n: number): (string | null)[] {
  const out: (string | null)[] = new Array(n).fill(null);
  const counts = new Map<number, number>();
  for (const m of reply.matchAll(SEG_RE)) {
    const idx = Number(m[1]) - 1;
    if (idx < 0 || idx >= n) continue;
    const c = (counts.get(idx) ?? 0) + 1;
    counts.set(idx, c);
    const value = m[2].trim();
    out[idx] = c === 1 && value ? value : null;
  }
  return out;
}

export class StallError extends Error {
  constructor(seconds: number) {
    super(`请求超时：服务 ${seconds} 秒没有响应（timeout）`);
    this.name = 'TimeoutError';
  }
}

/**
 * Abort a request that stalls: no first byte within `firstMs`, or no new data for `idleMs`.
 * Without this a single hung connection would freeze a whole full-text run forever.
 */
export function stallGuard(parent?: AbortSignal, firstMs = 90_000, idleMs = 45_000) {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled: StallError | null = null;
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = new StallError(Math.round(ms / 1000));
      ctrl.abort(stalled);
    }, ms);
  };
  const onAbort = () => ctrl.abort(parent?.reason);
  if (parent?.aborted) ctrl.abort(parent.reason);
  else parent?.addEventListener('abort', onAbort, { once: true });
  arm(firstMs);
  return {
    signal: ctrl.signal,
    tick: () => arm(idleMs),
    /** run `fn`; a stall surfaces as StallError (retryable) instead of an abort */
    async run<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
      try {
        return await fn(ctrl.signal);
      } catch (e) {
        if (stalled && !parent?.aborted) throw stalled;
        throw e;
      } finally {
        clearTimeout(timer);
        parent?.removeEventListener('abort', onAbort);
      }
    },
  };
}

async function llmCollect(
  snap: Snapshot,
  provider: LLMProvider,
  user: string,
  promptText: string,
  signal?: AbortSignal,
  onDelta?: (full: string) => void,
  hint?: string,
) {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(snap, promptText) + (hint ? `\n- ${hint}` : '') },
    { role: 'user', content: user },
  ];
  const guard = stallGuard(signal);
  return guard.run(async (sig) => {
    let out = '';
    for await (const d of provider.chat({ messages, signal: sig, temperature: snap.cfg.temperature ?? 0.2 })) {
      out += d;
      guard.tick();
      onDelta?.(out);
    }
    return out.trim();
  });
}

/** Calls `emit(index, text)` once for each <seg> of a streaming batch reply as soon as it is closed. */
export function segmentStream(n: number, emit: (index: number, text: string) => void): (full: string) => void {
  const done = new Set<number>();
  let scanned = 0;
  return (full) => {
    const end = full.lastIndexOf('</seg>');
    if (end < scanned) return;
    for (const m of full.slice(0, end + 6).matchAll(SEG_RE)) {
      const idx = Number(m[1]) - 1;
      const value = m[2].trim();
      if (idx < 0 || idx >= n || done.has(idx) || !value) continue;
      done.add(idx);
      emit(idx, value);
    }
    scanned = end + 1;
  };
}

export class EmptyTranslationError extends Error {
  constructor() {
    super('服务返回了空译文');
    this.name = 'EmptyTranslationError';
  }
}

/**
 * Translate many independent segments. Cached segments are skipped. For LLMs the
 * uncached segments are sent in one request with <seg> markers; if the model
 * breaks the format we fall back to one request per segment. Bulk by default (`bulk: false` opts out).
 */
export async function translateBatch(
  texts: string[],
  opts: TranslateOpts & { bypassCache?: boolean; hint?: string; cacheWrite?: boolean },
): Promise<string[]> {
  const snap = await snapshot(opts);
  const { provider } = snap;
  const keys = await Promise.all(texts.map((t) => cacheKey(snap, t)));
  const results = texts.map(() => '');
  if (opts.docId && !opts.overrideManual) {
    const manualKeys = await Promise.all(texts.map((t) => manualCacheKey(opts.docId!, snap.to, t)));
    const manualRows = await db.translations.bulkGet(manualKeys);
    manualRows.forEach((m, i) => {
      if (m?.manual && m.result.trim()) results[i] = m.result;
    });
  }
  const cached = opts.bypassCache ? keys.map(() => undefined) : await db.translations.bulkGet(keys);
  cached.forEach((c, i) => {
    if (!results[i] && c?.result) results[i] = c.result;
  });
  const todo = texts.map((_, i) => i).filter((i) => !results[i]);
  if (!todo.length) return results;
  abortIfNeeded(opts.signal);

  const todoTexts = todo.map((i) => texts[i]);
  let translated: string[];
  // every request holds one of the shared slots only while it runs (the per-segment fallback below asks for
  // its own, so a batch never waits on itself)
  if (provider.type === 'mt') {
    translated = await inSlot(opts, () => stallGuard(opts.signal).run((signal) => provider.translate({ texts: todoTexts, from: snap.from, to: snap.to, signal })));
  } else if (todoTexts.length === 1) {
    translated = [await inSlot(opts, () => llmCollect(snap, provider, todoTexts[0], todoTexts[0], opts.signal, undefined, opts.hint))];
  } else {
    const emit = opts.onSegment;
    const stream = emit && segmentStream(todoTexts.length, (j, t) => emit(todo[j], t));
    const reply = await inSlot(opts, () => llmCollect(snap, provider, buildBatchUserMessage(todoTexts), todoTexts.join('\n'), opts.signal, stream, opts.hint));
    const parsed = parseBatchReply(reply, todoTexts.length);
    if (parsed) {
      translated = parsed;
    } else {
      // Partial recovery: preserve every valid unique <seg> and only re-request the segments that actually broke.
      const partial = parseBatchReplyPartial(reply, todoTexts.length);
      const missing = partial.map((v, j) => (v ? -1 : j)).filter((j) => j >= 0);
      const filled = await Promise.all(
        missing.map((j) =>
          inSlot(opts, async () => {
            const out = await llmCollect(snap, provider, todoTexts[j], todoTexts[j], opts.signal, undefined, opts.hint);
            if (out) emit?.(todo[j], out);
            return out;
          }),
        ),
      );
      translated = partial.map((v) => v ?? '');
      missing.forEach((j, k) => {
        translated[j] = filled[k];
      });
    }
  }
  if (translated.some((t) => !t?.trim())) throw new EmptyTranslationError();
  const now = Date.now();
  const records = [];
  for (let j = 0; j < todo.length; j++) {
    const idx = todo[j];
    results[idx] = translated[j];
    if (opts.cacheWrite !== false && results[idx].trim()) {
      const meta = await recordMeta(snap, texts[idx]);
      records.push({ key: keys[idx], source: texts[idx], result: results[idx], docId: opts.docId, createdAt: now, updatedAt: now, ...meta });
    }
  }
  if (records.length) await db.translations.bulkPut(records);
  return results;
}

export function describeError(e: unknown): string {
  if (e instanceof DOMException && e.name === 'AbortError') return '已取消';
  if (e instanceof ProviderError) {
    if (/Target host is not allowed/i.test(e.message)) {
      return '代理拒绝了该域名（不在白名单中）。请用 ALLOWED_HOSTS=<域名> 启动代理，例如：ALLOWED_HOSTS=api.example.com node proxy/server.mjs';
    }
    if (/proxy token/i.test(e.message)) return '代理令牌不正确，请检查「设置 → 跨域代理」中的代理令牌。';
    const hint =
      e.status === 401 || e.status === 403
        ? '（API Key 无效或无权限）'
        : e.status === 429
          ? '（请求过于频繁或额度不足）'
          : e.status === 404
            ? '（地址或模型名错误）'
            : '';
    return `${e.message}${hint}`;
  }
  if (e instanceof TypeError && /fetch/i.test(e.message)) {
    return `网络请求失败：${e.message}。可能是该服务不允许浏览器跨域（CORS）或代理未连接，请在「设置 → API 服务」里编辑它，在“更多选项”中打开「通过代理请求」。`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Cache-only lookup with provenance classification (manual / exact / stale-glossary / stale-model / legacy / miss). */
export async function getCachedTranslationsDetailed(
  texts: string[],
  opts: Pick<TranslateOpts, 'docId' | 'docTitle' | 'extraRule'> & { allowStale?: boolean },
): Promise<CachedTranslationEntry[]> {
  if (!texts.length) return [];
  const entries: CachedTranslationEntry[] = texts.map(() => ({ result: '', kind: 'miss', manual: false }));
  const s = getSettings();
  const currentTo = s.targetLang;
  const cfg = getProviderConfig(s.translateProviderId);
  const glossary = await loadGlossary(opts.docId);

  // 1. User-locked manual translations always take top precedence for the current target language.
  if (opts.docId) {
    const manualKeys = await Promise.all(texts.map((t) => manualCacheKey(opts.docId!, currentTo, t)));
    const manualRows = await db.translations.bulkGet(manualKeys);
    manualRows.forEach((row, i) => {
      if (row?.manual && row.result.trim()) {
        entries[i] = {
          result: row.result,
          kind: 'manual',
          manual: true,
          targetLang: row.targetLang ?? currentTo,
          recordKey: row.key,
        };
      }
    });
  }

  // 2. Exact cache hits under the active provider, model, target language, prompt & glossary.
  if (cfg) {
    const snap = await snapshot(opts, cfg);
    const keys = await Promise.all(texts.map((t) => cacheKey(snap, t)));
    const rows = await db.translations.bulkGet(keys);
    rows.forEach((r, i) => {
      if (entries[i].kind === 'miss' && r?.result) {
        entries[i] = {
          result: r.result,
          kind: 'exact',
          manual: false,
          model: r.model ?? cfg.model,
          targetLang: r.targetLang ?? snap.to,
          recordKey: r.key,
        };
      }
    });
  }

  // 3. Language-isolated fallback by (docId, source) so papers remain readable offline or across model/glossary updates,
  //    while flagging stale-glossary / stale-model provenance and NEVER cross-contaminating different target languages.
  if (opts.docId && opts.allowStale !== false && entries.some((e) => e.kind === 'miss')) {
    const docRows = await db.translations.where('docId').equals(opts.docId).toArray();
    if (docRows.length) {
      const bySource = new Map<string, (typeof docRows)[number]>();
      for (const row of docRows) {
        if (!row.source || !row.result?.trim() || row.manual) continue;
        if (row.targetLang && row.targetLang !== currentTo) continue;
        const prev = bySource.get(row.source);
        const rowTs = row.updatedAt ?? row.createdAt ?? 0;
        const prevTs = prev ? (prev.updatedAt ?? prev.createdAt ?? 0) : -1;
        if (!prev || rowTs > prevTs) {
          bySource.set(row.source, row);
        }
      }
      const llm = cfg ? isLLMKind(cfg) : false;
      for (let i = 0; i < texts.length; i++) {
        if (entries[i].kind !== 'miss') continue;
        const hit = bySource.get(texts[i]);
        if (!hit) continue;
        let kind: CacheMatchKind = 'legacy';
        if (cfg) {
          const expectedGlossaryHash = llm ? await glossaryFingerprint(glossary, texts[i]) : '';
          if (llm && hit.glossaryHash !== undefined && hit.glossaryHash !== expectedGlossaryHash) {
            kind = 'stale-glossary';
          } else if ((hit.model && hit.model !== (cfg.model ?? '')) || (hit.providerKind && hit.providerKind !== cfg.kind)) {
            kind = 'stale-model';
          } else if (hit.targetLang) {
            kind = 'exact';
          }
        }
        entries[i] = {
          result: hit.result,
          kind,
          manual: false,
          model: hit.model,
          targetLang: hit.targetLang,
          recordKey: hit.key,
        };
      }
    }
  }
  return entries;
}

/** Cache-only lookup (no network). Returns '' for misses. Safe to call without a configured provider. */
export async function getCachedTranslations(texts: string[], opts: Pick<TranslateOpts, 'docId' | 'docTitle' | 'extraRule'>): Promise<string[]> {
  const detailed = await getCachedTranslationsDetailed(texts, opts);
  return detailed.map((d) => d.result);
}
