import { db, type ChatRecord, type Collection, type DocRecord, type GlossaryEntry, type InkStroke, type NoteRecord, type TranslationRecord } from '../db/db';
import { flushAnnotationQueue, resetAnnotationWorkspace } from '../lib/annotationUndo';
import { desktop } from '../lib/desktop';
import { hasWebCryptoSubtle, sha256HexAsync } from '../lib/sha256';
import { resetSubSessionStoreEpoch } from '../lib/subSessionStore';
import { useLibrary } from '../store/library';
import { useReader } from '../store/reader';
import { isMirroringSettings, normalizeChatSystem, useSettings, type Settings } from '../store/settings';
import { emptyDirty, emptyTombstones, useSync, type BlobUploadItem, type DirtyMap, type PdfPrefetchMode, type SyncTable, type TombstoneMap, type TombstoneTable } from '../store/sync';
import { useTabs } from '../store/tabs';

const SYNCED_SETTING_KEYS = [
  'providers',
  'translateProviderId',
  'chatProviderId',
  'sourceLang',
  'targetLang',
  'selectionAction',
  'theme',
  'pdfTheme',
  'concurrency',
  'batchSize',
  'prompts',
  'chatMode',
  'readerFontSize',
  'autoTerms',
  'tagColors',
] as const;

type SyncedSettings = Pick<Settings, (typeof SYNCED_SETTING_KEYS)[number]>;

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromB64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Derive a deterministic 256-bit AES key from account username + password for E2E settings encryption. */
export async function deriveKeyB64(username: string, password: string): Promise<string> {
  if (!hasWebCryptoSubtle()) return '';
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(`paperbridge-sync-v1:${username.trim().toLowerCase()}`), iterations: 100_000, hash: 'SHA-256' },
    baseKey,
    256,
  );
  return toB64(new Uint8Array(bits));
}

export async function encryptPayload(data: unknown, keyB64: string): Promise<string> {
  if (!hasWebCryptoSubtle() || !keyB64) return '';
  const key = await crypto.subtle.importKey('raw', fromB64(keyB64), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const pt = new TextEncoder().encode(JSON.stringify(data));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt));
  return `v1:${toB64(iv)}:${toB64(ct)}`;
}

export async function decryptPayload<T>(packed: string, keyB64: string): Promise<T | null> {
  if (!hasWebCryptoSubtle() || !keyB64) return null;
  try {
    const [ver, ivB64, ctB64] = packed.split(':');
    if (ver !== 'v1' || !ivB64 || !ctB64) return null;
    const key = await crypto.subtle.importKey('raw', fromB64(keyB64), 'AES-GCM', false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, key, fromB64(ctB64));
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch {
    return null;
  }
}

function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/api$/i, '');
}

function deviceLabel(): string {
  const d = desktop();
  if (d) {
    if (d.platform === 'android') {
      const isTablet = typeof window !== 'undefined' && Math.min(window.screen?.width || window.innerWidth, window.screen?.height || window.innerHeight) >= 600;
      return `${isTablet ? 'Android Tablet' : 'Android Phone'} (APK ${d.version})`;
    }
    return `Desktop (${d.platform} ${d.version})`;
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent || '';
    const isIpad = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isStandalone =
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true);
    if (isIpad) return isStandalone ? 'iPadOS (App)' : 'iPadOS (Safari)';
    if (/iPhone|iPod/i.test(ua)) return isStandalone ? 'iOS (App)' : 'iOS (Safari)';
    if (/Android/i.test(ua)) {
      const kind = /Mobile/i.test(ua) ? 'Android Phone' : 'Android Tablet';
      return isStandalone ? `${kind} (App)` : `${kind} (Browser)`;
    }
    return `Web (${navigator.platform || 'Browser'})`;
  }
  return 'PaperBridge';
}

async function maybeGzipJson(jsonText: string): Promise<{ body: BodyInit; gzipped: boolean }> {
  if (jsonText.length < 8192 || typeof CompressionStream !== 'function') {
    return { body: jsonText, gzipped: false };
  }
  try {
    const stream = new Blob([jsonText]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    if (buf.byteLength < jsonText.length) {
      return { body: buf, gzipped: true };
    }
  } catch {
    /* fallback to plain JSON */
  }
  return { body: jsonText, gzipped: false };
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ext = init.signal;
  if (ext?.aborted) throw new DOMException('Aborted', 'AbortError');
  const controller = new AbortController();
  let timedOut = false;
  const onExtAbort = () => controller.abort();
  ext?.addEventListener('abort', onExtAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError' || controller.signal.aborted) {
      if (timedOut) throw new Error('网络请求超时，请检查网络连接后重试');
      throw e instanceof Error ? e : new DOMException('Aborted', 'AbortError');
    }
    throw new Error('连不上服务器，检查一下网络和地址');
  } finally {
    clearTimeout(timer);
    ext?.removeEventListener('abort', onExtAbort);
  }
}

async function apiJson<T>(serverUrl: string, path: string, init: RequestInit = {}, token?: string, timeoutMs = 25_000): Promise<T> {
  const base = normalizeServerUrl(serverUrl);
  if (!base) throw new Error('请先填写同步服务器地址');
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let body = init.body;
  if (typeof body === 'string') {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const compressed = await maybeGzipJson(body);
    body = compressed.body;
    if (compressed.gzipped) headers.set('Content-Encoding', 'gzip');
  } else if (body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetchWithTimeout(`${base}${path}`, { ...init, body, headers }, timeoutMs);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* non-json error */
  }
  if (!res.ok) {
    const msg = typeof json.error === 'string' ? json.error : `服务器返回 HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return json as T;
}

export async function checkSyncServer(serverUrl: string): Promise<{ ok: boolean; allowRegister: boolean; inviteRequired: boolean }> {
  return apiJson(serverUrl, '/api/health', { method: 'GET' });
}

function applyProxyHint(serverBase: string, proxy?: { token?: string }) {
  if (desktop() || !proxy?.token) return;
  const cur = useSettings.getState();
  if (cur.proxyUrl !== serverBase || cur.proxyToken !== proxy.token) {
    cur.set({ proxyUrl: serverBase, proxyToken: proxy.token });
  }
}

export function accountKey(serverUrl: string, username: string): string {
  const base = normalizeServerUrl(serverUrl);
  const user = username.trim().toLowerCase();
  return base && user ? `${base}|${user}` : '';
}

/**
 * Wipe all account-scoped local IndexedDB tables, open tabs, reader state, library filters,
 * and synced credentials/tags without firing Dexie deletion hooks (so zero tombstones leak
 * to the previous or next account).
 */
export async function clearLocalWorkspace(): Promise<void> {
  syncSessionEpoch++;
  resetSubSessionStoreEpoch();
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (bgPrefetchTimer) {
    clearTimeout(bgPrefetchTimer);
    bgPrefetchTimer = null;
  }
  bgDownloadAbort?.abort();
  bgDownloadAbort = null;
  bgDownloadDocId = null;
  foregroundDownloads = 0;
  downloadListeners.clear();
  wakeBgWaiters();
  rerunQueued = false;
  rerunFull = false;
  inFlight = null;
  blobInFlight = null;
  inflightDownloads.clear();

  useTabs.getState().closeAll();
  useReader.getState().close();
  const lib = useLibrary.getState();
  lib.select(null);
  lib.setChecked([]);
  lib.setView({ kind: 'all' });
  lib.clearFilters();
  lib.setQuery('');

  // Drain any in-flight annotation write after cancelling sync timers, then bump epoch & clear any
  // debounce/rerun flags that a draining write's Dexie hook could have scheduled.
  await resetAnnotationWorkspace();
  syncSessionEpoch++;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  rerunQueued = false;
  rerunFull = false;

  await withHooksSuppressed(async () => {
    await db.transaction(
      'rw',
      [db.docs, db.blobs, db.collections, db.notes, db.inks, db.glossary, db.chats, db.subSessions, db.translations, db.paragraphs, db.doctext],
      async () => {
        await Promise.all([
          db.docs.clear(),
          db.blobs.clear(),
          db.collections.clear(),
          db.notes.clear(),
          db.inks.clear(),
          db.glossary.clear(),
          db.chats.clear(),
          db.subSessions.clear(),
          db.translations.clear(),
          db.paragraphs.clear(),
          db.doctext.clear(),
        ]);
      },
    );
    useSettings.getState().set({
      providers: [],
      translateProviderId: null,
      chatProviderId: null,
      tagColors: {},
      ...(!desktop() ? { proxyToken: '' } : {}),
    });
  });
}

export interface PendingSyncSummary {
  dirtyMetaCount: number;
  pendingUploads: BlobUploadItem[];
  failedUploads: BlobUploadItem[];
  hasUnsynced: boolean;
}

export class UnsyncedLogoutError extends Error {
  summary: PendingSyncSummary;

  constructor(summary: PendingSyncSummary) {
    super('仍有未同步到云端的文献修改或 PDF 附件');
    this.name = 'UnsyncedLogoutError';
    this.summary = summary;
  }
}

function canSendSettings(s = useSync.getState()): boolean {
  return Boolean(s.syncSettings && s.encKeyB64);
}

function countSyncableDirtyMeta(s = useSync.getState()): number {
  const dirtyKeys = new Set<string>();
  for (const [table, map] of Object.entries(s.dirty ?? {})) {
    for (const id of Object.keys(map ?? {})) dirtyKeys.add(`${table}:${id}`);
  }
  const delKeys = new Set<string>();
  for (const [table, map] of Object.entries(s.dirtyTombstones ?? {})) {
    for (const id of Object.keys(map ?? {})) delKeys.add(`${table}:${id}`);
  }
  const hasSendableSettings = canSendSettings(s) && (s.dirtySettings || s.dirtySettingsSeq > 0);
  return dirtyKeys.size + delKeys.size + (hasSendableSettings ? 1 : 0);
}

export async function getPendingSyncSummary(): Promise<PendingSyncSummary> {
  const s = useSync.getState();
  const dirtyMetaCount = countSyncableDirtyMeta(s);
  const docs = await db.docs.toArray();
  const byHash = new Map<string, DocRecord>();
  for (const d of docs) {
    if (d.hasPdf && d.hash && !d.deletedAt) byHash.set(d.hash, d);
  }
  const uploads: BlobUploadItem[] = [];
  for (const item of Object.values(s.pendingUploads ?? {})) {
    if (!item?.hash) continue;
    const d = byHash.get(item.hash);
    if (!d) continue;
    const blob = await db.blobs.get(d.id);
    if (!blob) continue;
    uploads.push({ ...item, docId: d.id, title: d.title || item.title, size: d.size || blob.blob.size });
  }
  const failedUploads = uploads.filter((u) => u.status === 'failed');
  return {
    dirtyMetaCount,
    pendingUploads: uploads,
    failedUploads,
    hasUnsynced: dirtyMetaCount > 0 || uploads.length > 0,
  };
}

export async function registerAccount(
  serverUrl: string,
  username: string,
  password: string,
  inviteCode?: string,
  opts?: { mergeLocal?: boolean },
) {
  const base = normalizeServerUrl(serverUrl);
  const res = await apiJson<{ username: string; token: string; proxy?: { token?: string } }>(base, '/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: username.trim().toLowerCase(), password, inviteCode: inviteCode?.trim() || undefined, device: deviceLabel() }),
  });
  const nextKey = accountKey(base, res.username);
  const prev = useSync.getState();
  const prevKey = prev.lastAccountKey || accountKey(prev.serverUrl, prev.username);
  const switchingAccount = !!prevKey && prevKey !== nextKey;
  if (switchingAccount || opts?.mergeLocal === false) {
    await clearLocalWorkspace();
  } else {
    syncSessionEpoch++;
  }
  applyProxyHint(base, res.proxy);
  const encKeyB64 = await deriveKeyB64(res.username, password);
  useSync.getState().set({
    serverUrl: base,
    username: res.username,
    lastAccountKey: nextKey,
    token: res.token,
    encKeyB64,
    lastRevision: 0,
    lastSyncAt: 0,
    ...(switchingAccount || opts?.mergeLocal === false
      ? { settingsUpdatedAt: 0, tombstones: emptyTombstones(), dirtySeq: 0, dirty: emptyDirty(), dirtyTombstones: emptyTombstones(), dirtySettings: false, dirtySettingsSeq: 0, pendingUploads: {} }
      : {}),
    lastError: '',
  });
  await syncNow({ full: true });
  return res;
}

export async function loginAccount(
  serverUrl: string,
  username: string,
  password: string,
  opts?: { mergeLocal?: boolean },
) {
  const base = normalizeServerUrl(serverUrl);
  const res = await apiJson<{ username: string; token: string; proxy?: { token?: string } }>(base, '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: username.trim().toLowerCase(), password, device: deviceLabel() }),
  });
  const nextKey = accountKey(base, res.username);
  const prev = useSync.getState();
  const prevKey = prev.lastAccountKey || accountKey(prev.serverUrl, prev.username);
  const sameAccount = !!prevKey && prevKey === nextKey;
  // Isolate accounts strictly: always clear local workspace when switching accounts,
  // or when logging into an existing account unless the user explicitly opted to merge offline local files.
  const shouldClear = !sameAccount && !opts?.mergeLocal;
  if (shouldClear) {
    await clearLocalWorkspace();
  } else {
    syncSessionEpoch++;
  }
  applyProxyHint(base, res.proxy);
  const encKeyB64 = await deriveKeyB64(res.username, password);
  useSync.getState().set({
    serverUrl: base,
    username: res.username,
    lastAccountKey: nextKey,
    token: res.token,
    encKeyB64,
    lastRevision: sameAccount ? prev.lastRevision : 0,
    ...(shouldClear
      ? { lastSyncAt: 0, settingsUpdatedAt: 0, tombstones: emptyTombstones(), dirtySeq: 0, dirty: emptyDirty(), dirtyTombstones: emptyTombstones(), dirtySettings: false, dirtySettingsSeq: 0, pendingUploads: {} }
      : {}),
    lastError: '',
  });
  await syncNow({ full: !sameAccount });
  return res;
}

export async function flushPendingSync(opts?: { timeoutMs?: number }): Promise<PendingSyncSummary> {
  await awaitPendingLocalWrites();
  const timeoutMs = Math.max(1000, opts?.timeoutMs ?? 15_000);
  const deadline = Date.now() + timeoutMs;
  const withDeadline = async <T>(p: Promise<T>): Promise<T | null> => {
    const rem = deadline - Date.now();
    if (rem <= 0) return null;
    return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), rem))]);
  };

  if (countSyncableDirtyMeta() > 0) {
    await withDeadline(syncNow());
    if (countSyncableDirtyMeta() > 0 && Date.now() < deadline) {
      await withDeadline(syncNow());
    }
  }
  const curUploads = Object.keys(useSync.getState().pendingUploads ?? {});
  if (curUploads.length > 0 && Date.now() < deadline) {
    await withDeadline(retryPendingUploads());
  }
  return getPendingSyncSummary();
}

export async function logoutAccount(opts?: { force?: boolean; flushTimeoutMs?: number }) {
  const { serverUrl, token } = useSync.getState();
  if (!opts?.force && serverUrl && token) {
    await awaitPendingLocalWrites();
    let summary = await getPendingSyncSummary();
    if (summary.hasUnsynced) {
      try {
        summary = await flushPendingSync({ timeoutMs: opts?.flushTimeoutMs ?? 15_000 });
      } catch {
        summary = await getPendingSyncSummary();
      }
      if (summary.hasUnsynced) {
        throw new UnsyncedLogoutError(summary);
      }
    }
  }
  if (serverUrl && token) {
    void apiJson(serverUrl, '/api/auth/logout', { method: 'POST' }, token).catch(() => {});
  }
  await clearLocalWorkspace();
  useSync.getState().clearAuth();
}

interface RemoteState {
  revision: number;
  updatedAt: number;
  docs: Record<string, DocRecord>;
  collections: Record<string, Collection>;
  notes: Record<string, NoteRecord>;
  inks?: Record<string, InkStroke>;
  glossary: Record<string, GlossaryEntry>;
  chats: Record<string, ChatRecord>;
  translations: Record<string, TranslationRecord>;
  settings: { updatedAt: number; encrypted: string } | null;
  deleted: TombstoneMap;
}

interface MergeResponse {
  mode?: 'unchanged' | 'delta' | 'full';
  revision: number;
  updatedAt: number;
  state?: RemoteState;
  missingBlobs: string[];
  proxy?: { token?: string };
}

function indexBy<T>(arr: T[], keyOf: (x: T) => string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const x of arr) out[keyOf(x)] = x;
  return out;
}

function cloneDirty(d: DirtyMap): DirtyMap {
  return {
    docs: { ...(d.docs ?? {}) },
    collections: { ...(d.collections ?? {}) },
    notes: { ...(d.notes ?? {}) },
    inks: { ...(d.inks ?? {}) },
    glossary: { ...(d.glossary ?? {}) },
    chats: { ...(d.chats ?? {}) },
    translations: { ...(d.translations ?? {}) },
  };
}

function cloneTombstones(t: TombstoneMap): TombstoneMap {
  return {
    docs: { ...(t.docs ?? {}) },
    collections: { ...(t.collections ?? {}) },
    notes: { ...(t.notes ?? {}) },
    inks: { ...(t.inks ?? {}) },
    glossary: { ...(t.glossary ?? {}) },
    chats: { ...(t.chats ?? {}) },
  };
}

function mergeTombstoneMaps(base: TombstoneMap, extra: TombstoneMap): TombstoneMap {
  const out = cloneTombstones(base);
  for (const table of Object.keys(out) as TombstoneTable[]) {
    for (const [id, ts] of Object.entries(extra[table] ?? {})) {
      const n = Number(ts) || 0;
      if (n > (out[table][id] ?? 0)) out[table][id] = n;
    }
  }
  return out;
}

async function loadDeltaRecords<T>(ids: string[], loader: (keys: string[]) => Promise<(T | undefined)[]>): Promise<T[]> {
  if (!ids.length) return [];
  const rows = await loader(ids);
  return rows.filter((r): r is T => r !== undefined);
}

function pickSyncedSettings(s: Settings): SyncedSettings {
  return {
    providers: s.providers,
    translateProviderId: s.translateProviderId,
    chatProviderId: s.chatProviderId,
    sourceLang: s.sourceLang,
    targetLang: s.targetLang,
    selectionAction: s.selectionAction,
    theme: s.theme,
    pdfTheme: s.pdfTheme ?? 'auto',
    concurrency: s.concurrency,
    batchSize: s.batchSize,
    prompts: s.prompts,
    chatMode: s.chatMode ?? 'extended',
    readerFontSize: s.readerFontSize,
    autoTerms: s.autoTerms,
    tagColors: s.tagColors ?? {},
  };
}

const RECENT_PREFETCH_LIMIT = 5;

const MAX_HASH_VERIFY_BYTES = 50 * 1024 * 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

let inFlight: Promise<boolean> | null = null;
let rerunQueued = false;
let rerunFull = false;
let suppressHookDepth = 0;
let syncSessionEpoch = 0;

function isHooksSuppressed(): boolean {
  return suppressHookDepth > 0;
}

async function withHooksSuppressed<T>(fn: () => Promise<T> | T): Promise<T> {
  suppressHookDepth++;
  try {
    return await fn();
  } finally {
    suppressHookDepth = Math.max(0, suppressHookDepth - 1);
  }
}
let blobInFlight: Promise<void> | null = null;
let foregroundDownloads = 0;
let bgDownloadAbort: AbortController | null = null;
let bgDownloadDocId: string | null = null;
let bgPrefetchTimer: ReturnType<typeof setTimeout> | null = null;
const bgResumeWaiters: Array<() => void> = [];
const downloadListeners = new Map<string, Set<(loaded: number, total: number) => void>>();
const inflightDownloads = new Map<string, Promise<boolean>>();

function wakeBgWaiters() {
  while (bgResumeWaiters.length) bgResumeWaiters.shift()?.();
}

function waitForForegroundIdle(): Promise<void> {
  if (foregroundDownloads <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    bgResumeWaiters.push(resolve);
  });
}

function notifyDownloadProgress(docId: string, loaded: number, total: number) {
  const listeners = downloadListeners.get(docId);
  if (!listeners) return;
  for (const fn of listeners) fn(loaded, total);
}

export interface PdfDownloadOptions {
  priority?: 'foreground' | 'background';
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}

/** Select candidate PDFs to prefetch in background sorted by recency (newest first). */
export function selectPrefetchCandidates(docs: DocRecord[], mode: PdfPrefetchMode): DocRecord[] {
  if (mode === 'ondemand') return [];
  const valid = docs
    .filter((d) => d.hasPdf && d.hash && !d.deletedAt)
    .sort((a, b) => Math.max(b.lastOpenedAt || 0, b.addedAt || 0) - Math.max(a.lastOpenedAt || 0, a.addedAt || 0));
  return mode === 'recent' ? valid.slice(0, RECENT_PREFETCH_LIMIT) : valid;
}

/** Download a single PDF blob with strict foreground priority (preempting any background prefetch). */
export async function ensurePdfBlobDownloaded(docId: string, opts: PdfDownloadOptions = {}): Promise<boolean> {
  const existing = await db.blobs.get(docId);
  if (existing) return true;
  const doc = await db.docs.get(docId);
  const st = useSync.getState();
  if (!doc?.hasPdf || !doc.hash || !st.serverUrl || !st.token) return false;

  const isForeground = (opts.priority ?? 'foreground') === 'foreground';
  let listenerSet: Set<(loaded: number, total: number) => void> | undefined;
  if (opts.onProgress) {
    listenerSet = downloadListeners.get(docId) ?? new Set();
    listenerSet.add(opts.onProgress);
    downloadListeners.set(docId, listenerSet);
  }
  if (isForeground) {
    foregroundDownloads++;
    if (bgDownloadAbort && bgDownloadDocId && bgDownloadDocId !== docId) {
      bgDownloadAbort.abort();
      bgDownloadAbort = null;
      bgDownloadDocId = null;
    } else if (bgDownloadDocId === docId) {
      // Promote already-running download of this exact doc instead of aborting & restarting it
      bgDownloadAbort = null;
      bgDownloadDocId = null;
    }
  }

  try {
    const existingTask = inflightDownloads.get(docId);
    if (existingTask) return await existingTask;

    const epoch = syncSessionEpoch;
    const task = (async () => {
      try {
        const dlRes = await fetchWithTimeout(
          `${normalizeServerUrl(st.serverUrl)}/api/blobs/${doc.hash}`,
          { headers: { Authorization: `Bearer ${st.token}` }, signal: opts.signal },
          120_000,
        );
        if (!dlRes.ok || epoch !== syncSessionEpoch) return false;

        const total = Number(dlRes.headers.get('content-length') ?? 0) || 0;
        let blob: Blob;
        let headBytes: number[] = [];
        if (dlRes.body?.getReader) {
          const reader = dlRes.body.getReader();
          const chunks: Uint8Array<ArrayBuffer>[] = [];
          let loaded = 0;
          let lastEmit = 0;
          try {
            while (true) {
              if (epoch !== syncSessionEpoch || opts.signal?.aborted) {
                void reader.cancel().catch(() => {});
                return false;
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                if (headBytes.length < 5) {
                  for (let i = 0; i < value.byteLength && headBytes.length < 5; i++) {
                    headBytes.push(value[i]);
                  }
                }
                const safeChunk: Uint8Array<ArrayBuffer> =
                  value.buffer instanceof ArrayBuffer && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
                    ? (value as Uint8Array<ArrayBuffer>)
                    : value.slice();
                chunks.push(safeChunk);
                loaded += value.byteLength;
                const now = Date.now();
                if (now - lastEmit >= 80) {
                  lastEmit = now;
                  notifyDownloadProgress(docId, loaded, total);
                }
              }
            }
          } finally {
            reader.releaseLock();
          }
          if (epoch !== syncSessionEpoch || opts.signal?.aborted) return false;
          notifyDownloadProgress(docId, loaded, total || loaded);
          blob = new Blob(chunks, { type: 'application/pdf' });
        } else {
          const buf = await dlRes.arrayBuffer();
          if (epoch !== syncSessionEpoch || opts.signal?.aborted) return false;
          const view = new Uint8Array(buf);
          headBytes = Array.from(view.subarray(0, 5));
          notifyDownloadProgress(docId, buf.byteLength, total || buf.byteLength);
          blob = new Blob([buf], { type: 'application/pdf' });
        }

        if (headBytes.length < 5 || !PDF_MAGIC.every((b, idx) => headBytes[idx] === b)) {
          console.warn('downloaded PDF failed magic header check', docId);
          return false;
        }
        if (doc.hash && /^[0-9a-f]{64}$/.test(doc.hash) && blob.size <= MAX_HASH_VERIFY_BYTES) {
          const actualHash = await sha256HexAsync(await blob.arrayBuffer());
          if (actualHash !== doc.hash) {
            console.warn('downloaded PDF hash mismatch', docId);
            return false;
          }
        }
        if (epoch !== syncSessionEpoch || opts.signal?.aborted) return false;

        await withHooksSuppressed(() => db.blobs.put({ id: doc.id, blob }));
        return true;
      } catch (e) {
        if (!(!isForeground && opts.signal?.aborted)) {
          console.warn('on-demand PDF download failed', docId, e);
        }
        return false;
      } finally {
        inflightDownloads.delete(docId);
      }
    })();
    inflightDownloads.set(docId, task);
    return await task;
  } finally {
    if (opts.onProgress && listenerSet) {
      listenerSet.delete(opts.onProgress);
      if (listenerSet.size === 0) downloadListeners.delete(docId);
    }
    if (isForeground) {
      foregroundDownloads = Math.max(0, foregroundDownloads - 1);
      if (foregroundDownloads === 0) wakeBgWaiters();
    }
  }
}

async function enqueueLocalMissingUploads(missingHashes: string[]) {
  const missingSet = new Set(missingHashes);
  const st = useSync.getState();
  const localDocs = await db.docs.toArray();
  const docByHash = new Map<string, DocRecord>();
  const dirtyDocs = new Set(Object.keys(st.dirty.docs ?? {}));
  for (const d of localDocs) {
    if (d.hasPdf && d.hash && !d.deletedAt) docByHash.set(d.hash, d);
  }

  // Keep queued uploads only if server still misses them OR their doc hasn't finished merging yet.
  const keep = new Set<string>();
  for (const [hash, item] of Object.entries(st.pendingUploads ?? {})) {
    const d = docByHash.get(hash);
    if (!d) continue;
    if (missingSet.has(hash) || dirtyDocs.has(d.id) || dirtyDocs.has(item.docId)) {
      keep.add(hash);
    }
  }
  useSync.getState().pruneUploads(keep);

  // Only enqueue hashes whose PDF blob actually resides on THIS device.
  const toEnqueue: Array<{ hash: string; docId: string; title: string; size: number }> = [];
  for (const hash of missingHashes) {
    const d = docByHash.get(hash);
    if (!d) continue;
    const blob = await db.blobs.get(d.id);
    if (!blob) continue;
    toEnqueue.push({ hash, docId: d.id, title: d.title || d.fileName || d.id, size: d.size || blob.blob.size });
  }
  if (toEnqueue.length) useSync.getState().enqueueUploads(toEnqueue);
}

async function uploadBlobWithRetry(
  serverBase: string,
  token: string,
  hash: string,
  blob: Blob,
  signalEpoch: number,
): Promise<{ ok: true } | { ok: false; error: string; permanent?: boolean }> {
  const backoffMs = [1500, 3500];
  for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
    if (!useSync.getState().token || signalEpoch !== syncSessionEpoch) {
      return { ok: false, error: '已退出或切换账号' };
    }
    try {
      const upRes = await fetchWithTimeout(
        `${serverBase}/api/blobs/${hash}`,
        { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf' }, body: blob },
        120_000,
      );
      if (upRes.ok) return { ok: true };
      const text = await upRes.text().catch(() => '');
      let msg = `HTTP ${upRes.status}`;
      try {
        const parsed = text ? (JSON.parse(text) as { error?: unknown }) : {};
        if (typeof parsed.error === 'string' && parsed.error) msg = parsed.error;
      } catch {
        /* non-json error */
      }
      // Permanent client/auth/quota errors shouldn't immediately burn retries.
      if (upRes.status >= 400 && upRes.status < 500 && upRes.status !== 408 && upRes.status !== 429) {
        return { ok: false, error: msg, permanent: true };
      }
      if (attempt === backoffMs.length) return { ok: false, error: msg };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt === backoffMs.length) return { ok: false, error: msg };
    }
    await new Promise((r) => setTimeout(r, backoffMs[attempt]));
  }
  return { ok: false, error: '上传失败' };
}

/** Upload missing blobs via persistent queue & run policy-controlled background PDF prefetch without starving foreground reads. */
function syncBlobsInBackground(missingUploads: string[], opts: { forceAll?: boolean; skipDelay?: boolean; retryFailed?: boolean } = {}) {
  void (async () => {
    if (missingUploads.length > 0) {
      await enqueueLocalMissingUploads(missingUploads);
    }
    if (blobInFlight) return;
    const st0 = useSync.getState();
    if (!st0.serverUrl || !st0.token) return;
    const epoch = syncSessionEpoch;

    let myBlobJob!: Promise<void>;
    myBlobJob = (async () => {
      try {
        const serverBase = normalizeServerUrl(useSync.getState().serverUrl);
        const token = useSync.getState().token;
        if (!serverBase || !token || epoch !== syncSessionEpoch) return;

        const localDocs = await db.docs.toArray();
        if (epoch !== syncSessionEpoch) return;
        const docByHash = new Map<string, DocRecord>();
        for (const d of localDocs) if (d.hasPdf && d.hash && !d.deletedAt) docByHash.set(d.hash, d);

        // 1. Upload queued blobs cleanly, retaining failures for automatic/manual retry
        const now = Date.now();
        const pendingMap = useSync.getState().pendingUploads ?? {};
        const uploads = Object.values(pendingMap).filter(
          (item) => item.status === 'queued' || (item.status === 'failed' && (opts.retryFailed || (item.nextRetryAt ?? 0) <= now)),
        );
        for (let i = 0; i < uploads.length; i++) {
          if (foregroundDownloads > 0) await waitForForegroundIdle();
          if (!useSync.getState().token || epoch !== syncSessionEpoch) return;
          const item = uploads[i];
          const d = docByHash.get(item.hash);
          if (!d) {
            useSync.getState().removeUpload(item.hash);
            continue;
          }
          const b = await db.blobs.get(d.id);
          if (!b || epoch !== syncSessionEpoch) {
            if (!b) useSync.getState().removeUpload(item.hash);
            continue;
          }
          useSync.getState().updateUpload(item.hash, { status: 'uploading', lastError: undefined });
          useSync.getState().set({
            blobProgress: `上传附件 (${i + 1}/${uploads.length})：${(d.title || item.title).slice(0, 18)}…`,
          });
          const res = await uploadBlobWithRetry(serverBase, token, item.hash, b.blob, epoch);
          if (epoch !== syncSessionEpoch) return;
          if (res.ok) {
            useSync.getState().removeUpload(item.hash);
          } else {
            const latest = useSync.getState().pendingUploads[item.hash];
            const attempts = (latest?.attempts ?? item.attempts) + 1;
            const retryDelay = res.permanent
              ? Number.MAX_SAFE_INTEGER
              : Date.now() + Math.min(60_000, 5_000 * 2 ** Math.min(4, attempts - 1));
            useSync.getState().updateUpload(item.hash, {
              status: 'failed',
              attempts,
              lastError: res.error,
              nextRetryAt: retryDelay,
            });
            console.warn('blob upload failed', item.hash, res.error);
          }
        }

        // 2. Policy-controlled background prefetch ('ondemand' | 'recent' | 'all')
        const mode: PdfPrefetchMode = opts.forceAll ? 'all' : (useSync.getState().pdfPrefetchMode ?? 'ondemand');
        const candidates = selectPrefetchCandidates(localDocs, mode);
        const missingLocal: DocRecord[] = [];
        for (const d of candidates) {
          if (epoch !== syncSessionEpoch) return;
          const exists = await db.blobs.get(d.id);
          if (!exists) missingLocal.push(d);
        }

        if (missingLocal.length > 0 && !opts.skipDelay && !opts.forceAll) {
          await new Promise<void>((resolve) => {
            bgPrefetchTimer = setTimeout(() => {
              bgPrefetchTimer = null;
              resolve();
            }, 3500);
          });
          if (epoch !== syncSessionEpoch) return;
        }

        for (let i = 0; i < missingLocal.length; i++) {
          if (foregroundDownloads > 0) {
            if (epoch === syncSessionEpoch) useSync.getState().set({ blobProgress: '' });
            await waitForForegroundIdle();
          }
          if (!useSync.getState().token || epoch !== syncSessionEpoch) return;
          if (!opts.forceAll && useSync.getState().pdfPrefetchMode === 'ondemand') return;

          const d = missingLocal[i];
          const ac = new AbortController();
          bgDownloadAbort = ac;
          bgDownloadDocId = d.id;
          useSync.getState().set({ blobProgress: `后台预缓存 PDF (${i + 1}/${missingLocal.length})…` });
          const ok = await ensurePdfBlobDownloaded(d.id, { priority: 'background', signal: ac.signal });
          if (bgDownloadAbort === ac) {
            bgDownloadAbort = null;
            bgDownloadDocId = null;
          }
          // Preempted cleanly by a foreground open -> retry this item after foreground completes
          if (!ok && ac.signal.aborted && epoch === syncSessionEpoch) i--;
        }
      } finally {
        const isCurrentBlobJob = blobInFlight === myBlobJob;
        if (isCurrentBlobJob) blobInFlight = null;
        if (epoch === syncSessionEpoch && isCurrentBlobJob) {
          if (bgPrefetchTimer) {
            clearTimeout(bgPrefetchTimer);
            bgPrefetchTimer = null;
          }
          bgDownloadAbort = null;
          bgDownloadDocId = null;
          useSync.getState().set({ blobProgress: '' });
          const stillQueued = Object.values(useSync.getState().pendingUploads ?? {}).some((u) => u.status === 'queued');
          if (stillQueued && useSync.getState().token) {
            syncBlobsInBackground([]);
          }
        }
      }
    })();
    blobInFlight = myBlobJob;
  })();
}

/** Manually retry all queued/failed PDF uploads and resolve true when the upload queue is empty. */
export async function retryPendingUploads(): Promise<boolean> {
  useSync.getState().resetFailedUploads();
  const st = useSync.getState();
  if (!st.serverUrl || !st.token) return Object.keys(st.pendingUploads ?? {}).length === 0;
  // Wait for enqueue microtask + active blobInFlight chain
  syncBlobsInBackground([], { retryFailed: true, skipDelay: true });
  await new Promise((r) => setTimeout(r, 0));
  while (blobInFlight) {
    await blobInFlight;
  }
  return Object.keys(useSync.getState().pendingUploads ?? {}).length === 0;
}

/** Manually trigger PDF background prefetch (used when changing prefetch mode or caching the full library). */
export function triggerPdfPrefetch(opts: { forceAll?: boolean; skipDelay?: boolean } = {}) {
  syncBlobsInBackground([], opts);
}

export async function syncNow(opts?: { full?: boolean }): Promise<boolean> {
  const st = useSync.getState();
  if (!st.serverUrl || !st.token) return false;
  if (inFlight) {
    rerunQueued = true;
    if (opts?.full) rerunFull = true;
    return inFlight;
  }

  const epoch = syncSessionEpoch;
  let mySyncJob!: Promise<boolean>;
  mySyncJob = (async () => {
    const sync = useSync.getState();
    const useDelta = !opts?.full && sync.lastRevision > 0;
    const dirtySnap = cloneDirty(sync.dirty);
    const delSnap = useDelta
      ? cloneTombstones(sync.dirtyTombstones)
      : mergeTombstoneMaps(sync.tombstones, sync.dirtyTombstones);
    const settingsDirtySeqSnap = sync.dirtySettingsSeq || (sync.dirtySettings ? 1 : 0);

    sync.set({ status: 'syncing', progress: useDelta ? '增量同步…' : '同步数据…', lastError: '' });
    try {
      const [docs, collections, notes, inks, glossary, chats, translations] = useDelta
        ? await Promise.all([
            loadDeltaRecords(Object.keys(dirtySnap.docs), (k) => db.docs.bulkGet(k)),
            loadDeltaRecords(Object.keys(dirtySnap.collections), (k) => db.collections.bulkGet(k)),
            loadDeltaRecords(Object.keys(dirtySnap.notes), (k) => db.notes.bulkGet(k)),
            loadDeltaRecords(Object.keys(dirtySnap.inks), (k) => db.inks.bulkGet(k)),
            loadDeltaRecords(Object.keys(dirtySnap.glossary), (k) => db.glossary.bulkGet(k)),
            loadDeltaRecords(Object.keys(dirtySnap.chats), (k) => db.chats.bulkGet(k)),
            loadDeltaRecords(Object.keys(dirtySnap.translations), (k) => db.translations.bulkGet(k)),
          ])
        : await Promise.all([
            db.docs.toArray(),
            db.collections.toArray(),
            db.notes.toArray(),
            db.inks.toArray(),
            db.glossary.toArray(),
            db.chats.toArray(),
            db.translations.toArray(),
          ]);

      let settingsPayload: { updatedAt: number; encrypted: string } | undefined;
      if (canSendSettings(sync) && (!useDelta || settingsDirtySeqSnap > 0)) {
        const curSettings = useSettings.getState();
        const updatedAt = sync.settingsUpdatedAt || (curSettings.providers.length > 0 ? 1 : 0);
        if (updatedAt > 0) {
          settingsPayload = {
            updatedAt,
            encrypted: await encryptPayload(pickSyncedSettings(curSettings), sync.encKeyB64),
          };
        }
      }

      const res = await apiJson<MergeResponse>(
        sync.serverUrl,
        '/api/sync/merge',
        {
          method: 'POST',
          body: JSON.stringify({
            ...(useDelta ? { baseRevision: sync.lastRevision, delta: true } : {}),
            docs: indexBy(docs, (d) => d.id),
            collections: indexBy(collections, (c) => c.id),
            notes: indexBy(notes, (n) => n.id),
            inks: indexBy(inks, (s) => s.id),
            glossary: indexBy(glossary, (g) => g.id),
            chats: indexBy(chats, (c) => c.id),
            translations: indexBy(translations, (t) => t.key),
            settings: settingsPayload,
            deleted: delSnap,
          }),
        },
        sync.token,
        useDelta ? 20_000 : 45_000,
      );

      // Discard response if the user logged out or switched accounts while this request was in flight
      if (epoch !== syncSessionEpoch) return false;

      // Apply merged records back into local IndexedDB BEFORE clearing dirty flags / advancing revision,
      // so any local transaction failure leaves dirty/delete intent intact and retries cleanly.
      const remote = res.state;
      let appliedRemoteSettings: { settings: Partial<SyncedSettings>; updatedAt: number } | null = null;
      let deferredInFlightConflict = false;
      if (res.mode !== 'unchanged' && remote) {
        const del = { ...emptyTombstones(), ...(remote.deleted ?? {}) };
        const filterRemoteList = <T>(
          list: T[],
          table: SyncTable,
          keyOf: (x: T) => string,
          liveDirty: DirtyMap,
          liveDel: TombstoneMap,
          onInFlightSkip?: () => void,
        ) =>
          list.filter((item) => {
            const k = keyOf(item);
            // Protect items edited while this merge was in flight (seq newer than what we sent, or active tx)
            const curSeq = liveDirty[table]?.[k] ?? 0;
            const sentSeq = dirtySnap[table]?.[k] ?? 0;
            if (curSeq > sentSeq) return false;
            if (table !== 'translations') {
              const curDel = liveDel[table]?.[k] ?? 0;
              const sentDel = delSnap[table]?.[k] ?? 0;
              if (curDel > sentDel) return false;
            }
            if (hasInFlight(inFlightTxDirty, table, k) || (table !== 'translations' && hasInFlight(inFlightTxDeletes, table, k))) {
              onInFlightSkip?.();
              return false;
            }
            return true;
          });
        const rawDocs = Object.values(remote.docs ?? {});
        const rawCols = Object.values(remote.collections ?? {});
        const rawNotes = Object.values(remote.notes ?? {});
        const rawInks = Object.values(remote.inks ?? {});
        const rawGlos = Object.values(remote.glossary ?? {});
        const rawChats = Object.values(remote.chats ?? {});
        const rawTrans = Object.values(remote.translations ?? {});
        const hasDeletes =
          Object.keys(del.docs).length > 0 ||
          Object.keys(del.collections).length > 0 ||
          Object.keys(del.notes).length > 0 ||
          Object.keys(del.inks).length > 0 ||
          Object.keys(del.glossary).length > 0 ||
          Object.keys(del.chats).length > 0;
        const hasPuts =
          rawDocs.length + rawCols.length + rawNotes.length + rawInks.length + rawGlos.length + rawChats.length + rawTrans.length > 0;

        if (hasDeletes || hasPuts) {
          let hasNewTranslations = false;
          await db.transaction(
            'rw',
            [db.docs, db.blobs, db.collections, db.notes, db.inks, db.glossary, db.chats, db.subSessions, db.translations],
            async (tx) => {
              // Suppress hooks ONLY for this merge transaction so concurrent local transactions never lose hooks.
              suppressedTxs.add(tx);
              const liveState = useSync.getState();
              const liveDirty = liveState.dirty;
              const liveDel = liveState.dirtyTombstones;
              const onSkip = () => {
                deferredInFlightConflict = true;
              };
              const canApplyDel = (t: TombstoneTable, id: string) => {
                if ((liveDirty[t]?.[id] ?? 0) > (dirtySnap[t]?.[id] ?? 0)) return false;
                if (hasInFlight(inFlightTxDirty, t, id)) {
                  deferredInFlightConflict = true;
                  return false;
                }
                return true;
              };

              for (const id of Object.keys(del.docs ?? {})) {
                if (!remote.docs?.[id] && canApplyDel('docs', id)) {
                  await db.docs.delete(id);
                  await db.blobs.delete(id);
                  await db.subSessions.where('docId').equals(id).delete();
                }
              }
              for (const id of Object.keys(del.collections ?? {})) if (!remote.collections?.[id] && canApplyDel('collections', id)) await db.collections.delete(id);
              for (const id of Object.keys(del.notes ?? {})) if (!remote.notes?.[id] && canApplyDel('notes', id)) await db.notes.delete(id);
              for (const id of Object.keys(del.inks ?? {})) if (!remote.inks?.[id] && canApplyDel('inks', id)) await db.inks.delete(id);
              for (const id of Object.keys(del.glossary ?? {})) if (!remote.glossary?.[id] && canApplyDel('glossary', id)) await db.glossary.delete(id);
              for (const id of Object.keys(del.chats ?? {})) {
                if (!remote.chats?.[id] && canApplyDel('chats', id)) {
                  await db.chats.delete(id);
                  await db.subSessions.where('chatId').equals(id).delete();
                }
              }

              const rDocs = filterRemoteList(rawDocs, 'docs', (d) => d.id, liveDirty, liveDel, onSkip);
              const rCols = filterRemoteList(rawCols, 'collections', (c) => c.id, liveDirty, liveDel, onSkip);
              const rNotes = filterRemoteList(rawNotes, 'notes', (n) => n.id, liveDirty, liveDel, onSkip);
              const rInks = filterRemoteList(rawInks, 'inks', (s) => s.id, liveDirty, liveDel, onSkip);
              const rGlos = filterRemoteList(rawGlos, 'glossary', (g) => g.id, liveDirty, liveDel, onSkip);
              const rChats = filterRemoteList(rawChats, 'chats', (c) => c.id, liveDirty, liveDel, onSkip);
              const rTrans = filterRemoteList(rawTrans, 'translations', (t) => t.key, liveDirty, liveDel, onSkip);

              if (rTrans.length) {
                const known = await db.translations.bulkGet(rTrans.map((t) => t.key));
                hasNewTranslations = rTrans.some((t, i) => t.result !== known[i]?.result || !!t.manual !== !!known[i]?.manual);
              }

              if (rDocs.length) await db.docs.bulkPut(rDocs);
              if (rCols.length) await db.collections.bulkPut(rCols);
              if (rNotes.length) await db.notes.bulkPut(rNotes);
              if (rInks.length) await db.inks.bulkPut(rInks);
              if (rGlos.length) await db.glossary.bulkPut(rGlos);
              if (rChats.length) await db.chats.bulkPut(rChats);
              if (rTrans.length) await db.translations.bulkPut(rTrans);
            },
          );
          if (epoch !== syncSessionEpoch) return false;
          if (hasNewTranslations) useReader.getState().bumpCacheVersion();
        }

        // Decrypt remote settings OUTSIDE hook suppression so concurrent user edits aren't swallowed
        if (canSendSettings(sync) && remote.settings?.encrypted) {
          const localTs = useSync.getState().settingsUpdatedAt;
          if (remote.settings.updatedAt > localTs) {
            const dec = await decryptPayload<Partial<SyncedSettings>>(remote.settings.encrypted, sync.encKeyB64);
            if (epoch !== syncSessionEpoch) return false;
            if (dec && Array.isArray(dec.providers)) {
              const next = dec.prompts?.chatSystem
                ? { ...dec, prompts: { ...dec.prompts, chatSystem: normalizeChatSystem(dec.prompts.chatSystem) } }
                : dec;
              appliedRemoteSettings = { settings: next, updatedAt: remote.settings.updatedAt };
            }
          }
        }
      }

      if (epoch !== syncSessionEpoch) return false;

      // Clear only the dirty generation sequences we actually sent (preserving edits made while in-flight)
      useSync.getState().clearDirty(dirtySnap, delSnap, settingsPayload ? settingsDirtySeqSnap : 0);
      applyProxyHint(normalizeServerUrl(sync.serverUrl), res.proxy);

      if (appliedRemoteSettings) {
        const afterClear = useSync.getState();
        if (!afterClear.dirtySettings && !afterClear.dirtySettingsSeq) {
          await withHooksSuppressed(() => {
            useSettings.getState().set(appliedRemoteSettings!.settings);
            useSync.getState().set({ settingsUpdatedAt: appliedRemoteSettings!.updatedAt });
          });
        }
      }

      // Only rerun immediately for syncable metadata changes or deferred in-flight merge conflicts
      if (countSyncableDirtyMeta() > 0 || deferredInFlightConflict) {
        rerunQueued = true;
      }

      const nextTombstones =
        res.mode === 'full' && remote?.deleted && !deferredInFlightConflict
          ? { ...emptyTombstones(), ...remote.deleted }
          : useSync.getState().tombstones;

      useSync.getState().set({
        status: 'ok',
        progress: '',
        lastError: '',
        lastSyncAt: Date.now(),
        // Keep lastRevision if any remote record was deferred due to an active local tx (so abort retries cleanly).
        lastRevision: deferredInFlightConflict ? sync.lastRevision : res.revision,
        tombstones: nextTombstones,
      });

      // Kick off PDF blob uploads/downloads asynchronously so the UI finishes syncing immediately!
      syncBlobsInBackground(res.missingBlobs ?? []);
      return true;
    } catch (e) {
      if (epoch !== syncSessionEpoch) return false;
      rerunQueued = false;
      rerunFull = false;
      const err = e as Error & { status?: number };
      if (err.status === 401) {
        useSync.getState().set({ status: 'error', progress: '', lastError: '登录已失效，请重新登录' });
      } else {
        useSync.getState().set({ status: 'error', progress: '', lastError: err.message || '同步失败' });
      }
      return false;
    } finally {
      const isCurrentSyncJob = inFlight === mySyncJob;
      if (isCurrentSyncJob) inFlight = null;
      if (epoch === syncSessionEpoch && isCurrentSyncJob) {
        if (rerunQueued) {
          const nextFull = rerunFull;
          rerunQueued = false;
          rerunFull = false;
          setTimeout(() => {
            if (epoch === syncSessionEpoch) void syncNow(nextFull ? { full: true } : undefined);
          }, 350);
        } else {
          rerunQueued = false;
          rerunFull = false;
        }
      }
    }
  })();
  inFlight = mySyncJob;

  return mySyncJob;
}

let autoInit = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleAutoSync(delayMs = 2000) {
  const s = useSync.getState();
  if (!s.token || !s.autoSync) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void syncNow();
  }, delayMs);
}

/** Queue a paper's PDF once it is stored or restored on this device. Other doc updates, such as the reading position, leave the file unchanged. */
function queueUpload(docId: string) {
  queueMicrotask(async () => {
    const [d, b] = await Promise.all([db.docs.get(docId), db.blobs.get(docId)]);
    if (!b || !d?.hasPdf || !d.hash || d.deletedAt || !useSync.getState().token) return;
    useSync.getState().enqueueUploads([{ hash: d.hash, docId, title: d.title || d.fileName || docId, size: d.size || b.blob.size }]);
  });
}

const inFlightTxDeletes = new Map<TombstoneTable, Map<string, number>>();
const inFlightTxDirty = new Map<SyncTable, Map<string, number>>();
const suppressedTxs = new WeakSet<object>();
const trackedTxs = new WeakSet<object>();
const activeLocalTxPromises = new Set<Promise<void>>();

function trackTx(tx: { on?: (ev: string, fn: () => void) => void }) {
  if (typeof tx.on !== 'function' || trackedTxs.has(tx)) return;
  trackedTxs.add(tx);
  const p = new Promise<void>((resolve) => {
    const done = () => {
      activeLocalTxPromises.delete(p);
      resolve();
    };
    tx.on!('complete', done);
    tx.on!('abort', done);
  });
  activeLocalTxPromises.add(p);
}

async function awaitPendingLocalWrites(): Promise<void> {
  await flushAnnotationQueue();
  while (activeLocalTxPromises.size > 0) {
    await Promise.all([...activeLocalTxPromises]);
  }
}

function bumpInFlight<T extends string>(map: Map<T, Map<string, number>>, table: T, id: string, delta: number) {
  let inner = map.get(table);
  if (!inner) {
    if (delta <= 0) return;
    inner = new Map();
    map.set(table, inner);
  }
  const next = (inner.get(id) ?? 0) + delta;
  if (next <= 0) inner.delete(id);
  else inner.set(id, next);
}

function hasInFlight<T extends string>(map: Map<T, Map<string, number>>, table: T, id: string): boolean {
  return (map.get(table)?.get(id) ?? 0) > 0;
}

/** Attach Dexie & settings hooks once at app startup so local changes & deletions auto-sync incrementally. */
export function initAutoSync() {
  if (autoInit) return;
  autoInit = true;

  // Revoke any stale server-issued proxy token left in localStorage from a pre-v0.10.11 logout
  if (!desktop() && typeof location !== 'undefined' && !useSync.getState().token) {
    const cur = useSettings.getState();
    const sameOrigin = cur.proxyUrl && cur.proxyUrl.replace(/\/+$/, '') === location.origin.replace(/\/+$/, '');
    if (sameOrigin && cur.proxyToken) {
      void withHooksSuppressed(() => {
        cur.set({ proxyToken: '' });
      });
    }
  }

  const tables: TombstoneTable[] = ['docs', 'collections', 'notes', 'inks', 'glossary', 'chats'];
  const pendingTxDeletes = new WeakMap<object, Array<[TombstoneTable, string, number]>>();
  const pendingTxDirty = new WeakMap<object, Array<[SyncTable, string]>>();
  const recordDirtyTx = (table: SyncTable, id: string, transaction: { on?: (ev: string, fn: () => void) => void } | undefined, delayMs: number) => {
    if (!id) return;
    if (transaction && typeof transaction.on === 'function') {
      trackTx(transaction);
      bumpInFlight(inFlightTxDirty, table, id, 1);
      let batch = pendingTxDirty.get(transaction);
      if (!batch) {
        batch = [];
        pendingTxDirty.set(transaction, batch);
        transaction.on('complete', () => {
          pendingTxDirty.delete(transaction);
          const st = useSync.getState();
          if (typeof st.markDirtyBatch === 'function') {
            st.markDirtyBatch(batch!);
          } else {
            for (const [t, key] of batch!) st.markDirty(t, key);
          }
          for (const [t, key] of batch!) bumpInFlight(inFlightTxDirty, t, key, -1);
          scheduleAutoSync(delayMs);
        });
        transaction.on('abort', () => {
          pendingTxDirty.delete(transaction);
          for (const [t, key] of batch!) bumpInFlight(inFlightTxDirty, t, key, -1);
        });
      }
      batch.push([table, id]);
    } else {
      useSync.getState().markDirty(table, id);
      scheduleAutoSync(delayMs);
    }
  };
  for (const name of tables) {
    const tbl = db[name];
    tbl.hook('deleting', (primKey, obj, transaction) => {
      if (isHooksSuppressed() || (transaction && suppressedTxs.has(transaction))) return;
      const id = String(primKey);
      const recTs =
        (obj as { updatedAt?: number; createdAt?: number } | undefined)?.updatedAt ??
        (obj as { createdAt?: number } | undefined)?.createdAt ??
        0;
      const delAt = Math.max(Date.now(), recTs + 1);
      if (transaction && typeof transaction.on === 'function') {
        trackTx(transaction);
        bumpInFlight(inFlightTxDeletes, name, id, 1);
        let batch = pendingTxDeletes.get(transaction);
        if (!batch) {
          batch = [];
          pendingTxDeletes.set(transaction, batch);
          transaction.on('complete', () => {
            pendingTxDeletes.delete(transaction);
            const st = useSync.getState();
            if (typeof st.recordDeletes === 'function') {
              st.recordDeletes(batch!);
            } else {
              for (const [t, key, ts] of batch!) st.recordDelete(t, key, ts);
            }
            for (const [t, key] of batch!) bumpInFlight(inFlightTxDeletes, t, key, -1);
            scheduleAutoSync(1800);
          });
          transaction.on('abort', () => {
            pendingTxDeletes.delete(transaction);
            for (const [t, key] of batch!) bumpInFlight(inFlightTxDeletes, t, key, -1);
          });
        }
        batch.push([name, id, delAt]);
      } else {
        useSync.getState().recordDelete(name, id, delAt);
        scheduleAutoSync(1800);
      }
    });
    tbl.hook('creating', (primKey, obj, transaction) => {
      if (isHooksSuppressed() || (transaction && suppressedTxs.has(transaction))) return;
      const id = String(primKey ?? (obj as { id?: string })?.id ?? '');
      recordDirtyTx(name, id, transaction, 2000);
    });
    tbl.hook('updating', (mods, primKey, _obj, transaction) => {
      if (isHooksSuppressed() || (transaction && suppressedTxs.has(transaction))) return;
      recordDirtyTx(name, String(primKey), transaction, 2500);
      if (name === 'docs' && 'deletedAt' in mods) queueUpload(String(primKey));
      if (mods && typeof mods === 'object' && !('updatedAt' in mods)) {
        return { updatedAt: Date.now() };
      }
    });
  }
  db.blobs.hook('creating', (primKey, _obj, transaction) => {
    if (!isHooksSuppressed() && !(transaction && suppressedTxs.has(transaction))) queueUpload(primKey);
  });
  db.blobs.hook('updating', (_mods, primKey, _obj, transaction) => {
    if (!isHooksSuppressed() && !(transaction && suppressedTxs.has(transaction))) queueUpload(primKey);
  });
  db.translations.hook('creating', (primKey, obj, transaction) => {
    if (isHooksSuppressed() || (transaction && suppressedTxs.has(transaction))) return;
    const key = String(primKey ?? (obj as { key?: string })?.key ?? '');
    recordDirtyTx('translations', key, transaction, 5000);
  });
  db.translations.hook('updating', (mods, primKey, _obj, transaction) => {
    if (isHooksSuppressed() || (transaction && suppressedTxs.has(transaction))) return;
    recordDirtyTx('translations', String(primKey), transaction, 5000);
    if (mods && typeof mods === 'object' && !('updatedAt' in mods)) {
      return { updatedAt: Date.now() };
    }
  });

  // Track local settings edits for E2E settings sync
  useSettings.subscribe((cur, prev) => {
    if (isHooksSuppressed()) return;
    const changed = SYNCED_SETTING_KEYS.some((k) => JSON.stringify(cur[k]) !== JSON.stringify(prev[k]));
    if (!changed) return;
    let updatedAt = Date.now();
    if (isMirroringSettings()) {
      // Another window made this change. If it still has to upload it, take that over with the same timestamp, as that
      // window may close first; what it pulled from the server needs no upload.
      const other = JSON.parse(localStorage.getItem(useSync.persist.getOptions().name!) ?? 'null')?.state;
      if (!other?.dirtySettings) return;
      updatedAt = other.settingsUpdatedAt;
    }
    useSync.getState().markSettingsDirty(updatedAt);
    scheduleAutoSync(2500);
  });

  // Initial sync shortly after load + fast lightweight polling + online/visibility resume
  setTimeout(() => {
    const s = useSync.getState();
    if (s.token && s.autoSync) void syncNow();
  }, 1000);

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      const s = useSync.getState();
      if (s.token && s.autoSync) {
        void syncNow();
        if (Object.keys(s.pendingUploads ?? {}).length > 0) void retryPendingUploads();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        const s = useSync.getState();
        if (s.token && s.autoSync && Date.now() - s.lastSyncAt > 3000) void syncNow();
      } else if (document.visibilityState === 'hidden') {
        // Flush pending local changes right before iPadOS Safari suspends the tab
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
          const s = useSync.getState();
          if (s.token && s.autoSync) void syncNow();
        }
      }
    });
    window.addEventListener('pagehide', () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
        const s = useSync.getState();
        if (s.token && s.autoSync) void syncNow();
      }
    });
    // Lightweight delta check every 25s while visible (~120 bytes when unchanged)
    setInterval(() => {
      const s = useSync.getState();
      if (document.visibilityState === 'visible' && s.token && s.autoSync) void syncNow();
    }, 25_000);
  }
}

export type { DirtyMap, SyncTable };
export { emptyDirty };
