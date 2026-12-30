import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type TombstoneTable = 'docs' | 'collections' | 'notes' | 'inks' | 'glossary' | 'chats';
export type SyncTable = TombstoneTable | 'translations';
export type PdfPrefetchMode = 'ondemand' | 'recent' | 'all';

export type TombstoneMap = Record<TombstoneTable, Record<string, number>>;
export type DirtyMap = Record<SyncTable, Record<string, number>>;

export interface BlobUploadItem {
  hash: string;
  docId: string;
  title: string;
  size: number;
  status: 'queued' | 'uploading' | 'failed';
  attempts: number;
  lastError?: string;
  addedAt: number;
  nextRetryAt?: number;
}

export function emptyTombstones(): TombstoneMap {
  return { docs: {}, collections: {}, notes: {}, inks: {}, glossary: {}, chats: {} };
}

export function emptyDirty(): DirtyMap {
  return { docs: {}, collections: {}, notes: {}, inks: {}, glossary: {}, chats: {}, translations: {} };
}

export function normalizeDirty(raw: unknown): DirtyMap {
  const out = emptyDirty();
  if (!raw || typeof raw !== 'object') return out;
  const src = raw as Record<string, unknown>;
  for (const t of Object.keys(out) as SyncTable[]) {
    const val = src[t];
    if (Array.isArray(val)) {
      const map: Record<string, number> = {};
      for (const id of val) {
        if (typeof id === 'string' && id) map[id] = 1;
      }
      out[t] = map;
    } else if (val && typeof val === 'object') {
      const map: Record<string, number> = {};
      for (const [id, seq] of Object.entries(val as Record<string, unknown>)) {
        const n = Number(seq);
        if (id && Number.isFinite(n) && n > 0) map[id] = n;
      }
      out[t] = map;
    }
  }
  return out;
}

export function defaultSyncServerUrl(): string {
  if (typeof location === 'undefined') return '';
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return '';
  const host = location.hostname;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.github.io') ||
    host === 'appassets.androidplatform.net'
  )
    return '';
  return location.origin;
}

export interface SyncStore {
  serverUrl: string;
  username: string;
  /** Last synced account identity (`serverUrl|username`) used to detect account switches and prevent cross-account bleed. */
  lastAccountKey: string;
  token: string;
  /** Locally cached PBKDF2-derived AES-256 key (base64) for E2E settings sync; cleared on logout. */
  encKeyB64: string;
  syncSettings: boolean;
  autoSync: boolean;
  pdfPrefetchMode: PdfPrefetchMode;
  settingsUpdatedAt: number;
  lastSyncAt: number;
  lastRevision: number;
  tombstones: TombstoneMap;
  /** Monotonically increasing local mutation sequence for concurrency-safe dirty ACKs. */
  dirtySeq: number;
  /** Record IDs -> local mutation sequence modified/created since the last acknowledged sync. */
  dirty: DirtyMap;
  /** Newly recorded tombstones not yet acknowledged by the server. */
  dirtyTombstones: TombstoneMap;
  dirtySettings: boolean;
  dirtySettingsSeq: number;
  /** Persistent queue of PDF attachments waiting to finish uploading to the sync server. */
  pendingUploads: Record<string, BlobUploadItem>;

  // Ephemeral runtime state
  status: 'idle' | 'syncing' | 'ok' | 'error';
  progress: string;
  blobProgress: string;
  lastError: string;

  set: (patch: Partial<SyncStore>) => void;
  markDirty: (table: SyncTable, id: string) => void;
  markDirtyBatch: (entries: Array<[SyncTable, string]>) => void;
  markSettingsDirty: (updatedAt?: number) => void;
  clearDirty: (sent: DirtyMap, sentDeletes: TombstoneMap, sentSettingsSeq: number) => void;
  recordDelete: (table: TombstoneTable, id: string, at?: number) => void;
  recordDeletes: (entries: Array<[TombstoneTable, string, number?]>, at?: number) => void;
  enqueueUploads: (items: Array<{ hash: string; docId: string; title: string; size: number }>) => void;
  updateUpload: (hash: string, patch: Partial<BlobUploadItem>) => void;
  removeUpload: (hash: string) => void;
  pruneUploads: (keepHashes: Set<string>) => void;
  resetFailedUploads: () => void;
  clearAuth: () => void;
}

export const useSync = create<SyncStore>()(
  persist(
    (set) => ({
      serverUrl: defaultSyncServerUrl(),
      username: '',
      lastAccountKey: '',
      token: '',
      encKeyB64: '',
      syncSettings: true,
      autoSync: true,
      pdfPrefetchMode: 'ondemand',
      settingsUpdatedAt: 0,
      lastSyncAt: 0,
      lastRevision: 0,
      tombstones: emptyTombstones(),
      dirtySeq: 0,
      dirty: emptyDirty(),
      dirtyTombstones: emptyTombstones(),
      dirtySettings: false,
      dirtySettingsSeq: 0,
      pendingUploads: {},

      status: 'idle',
      progress: '',
      blobProgress: '',
      lastError: '',

      set: (patch) => set(patch),
      markDirty: (table, id) =>
        set((s) => {
          const nextSeq = (s.dirtySeq || 0) + 1;
          return {
            dirtySeq: nextSeq,
            dirty: {
              ...s.dirty,
              [table]: { ...(s.dirty[table] ?? {}), [id]: nextSeq },
            },
          };
        }),
      markDirtyBatch: (entries) =>
        set((s) => {
          if (!entries.length) return s;
          const nextSeq = (s.dirtySeq || 0) + 1;
          const nextDirty = { ...s.dirty };
          const touched = new Set<SyncTable>();
          for (const [table, id] of entries) {
            if (!touched.has(table)) {
              touched.add(table);
              nextDirty[table] = { ...(s.dirty[table] ?? {}) };
            }
            nextDirty[table][id] = nextSeq;
          }
          return { dirtySeq: nextSeq, dirty: nextDirty };
        }),
      markSettingsDirty: (updatedAt = Date.now()) =>
        set((s) => {
          const nextSeq = (s.dirtySeq || 0) + 1;
          return {
            dirtySeq: nextSeq,
            settingsUpdatedAt: updatedAt,
            dirtySettings: true,
            dirtySettingsSeq: nextSeq,
          };
        }),
      clearDirty: (sent, sentDeletes, sentSettingsSeq) =>
        set((s) => {
          const nextDirty = emptyDirty();
          for (const t of Object.keys(nextDirty) as SyncTable[]) {
            const cur = s.dirty[t] ?? {};
            const ack = sent[t] ?? {};
            const rem: Record<string, number> = {};
            for (const [id, seq] of Object.entries(cur)) {
              if ((ack[id] ?? 0) < seq) rem[id] = seq;
            }
            nextDirty[t] = rem;
          }
          const nextDel = emptyTombstones();
          for (const t of Object.keys(nextDel) as TombstoneTable[]) {
            const cur = s.dirtyTombstones[t] ?? {};
            const ack = sentDeletes[t] ?? {};
            const rem: Record<string, number> = {};
            for (const [id, ts] of Object.entries(cur)) {
              if ((ack[id] ?? 0) < ts) rem[id] = ts;
            }
            nextDel[t] = rem;
          }
          const settingsCleared = sentSettingsSeq > 0 && sentSettingsSeq >= (s.dirtySettingsSeq || 0);
          const nextSettingsSeq = settingsCleared ? 0 : (s.dirtySettingsSeq || (s.dirtySettings ? 1 : 0));
          return {
            dirty: nextDirty,
            dirtyTombstones: nextDel,
            dirtySettingsSeq: nextSettingsSeq,
            dirtySettings: nextSettingsSeq > 0,
          };
        }),
      recordDelete: (table, id, at = Date.now()) =>
        set((s) => ({
          tombstones: {
            ...s.tombstones,
            [table]: { ...s.tombstones[table], [id]: Math.max(s.tombstones[table][id] ?? 0, at) },
          },
          dirtyTombstones: {
            ...s.dirtyTombstones,
            [table]: { ...s.dirtyTombstones[table], [id]: Math.max(s.dirtyTombstones[table][id] ?? 0, at) },
          },
        })),
      recordDeletes: (entries, at = Date.now()) =>
        set((s) => {
          if (!entries.length) return s;
          const nextTombs = { ...s.tombstones };
          const nextDirty = { ...s.dirtyTombstones };
          const touched = new Set<TombstoneTable>();
          for (const [table, id, itemAt] of entries) {
            if (!touched.has(table)) {
              touched.add(table);
              nextTombs[table] = { ...s.tombstones[table] };
              nextDirty[table] = { ...s.dirtyTombstones[table] };
            }
            const ts = itemAt ?? at;
            nextTombs[table][id] = Math.max(nextTombs[table][id] ?? 0, ts);
            nextDirty[table][id] = Math.max(nextDirty[table][id] ?? 0, ts);
          }
          return { tombstones: nextTombs, dirtyTombstones: nextDirty };
        }),
      enqueueUploads: (items) =>
        set((s) => {
          if (!items.length) return s;
          const next = { ...s.pendingUploads };
          let changed = false;
          const now = Date.now();
          for (const item of items) {
            if (!item.hash) continue;
            const cur = next[item.hash];
            if (!cur) {
              next[item.hash] = {
                hash: item.hash,
                docId: item.docId,
                title: item.title,
                size: item.size,
                status: 'queued',
                attempts: 0,
                addedAt: now,
              };
              changed = true;
            } else if (cur.docId !== item.docId || cur.title !== item.title || cur.size !== item.size) {
              next[item.hash] = { ...cur, docId: item.docId, title: item.title, size: item.size };
              changed = true;
            }
          }
          return changed ? { pendingUploads: next } : s;
        }),
      updateUpload: (hash, patch) =>
        set((s) => {
          const cur = s.pendingUploads[hash];
          if (!cur) return s;
          return { pendingUploads: { ...s.pendingUploads, [hash]: { ...cur, ...patch } } };
        }),
      removeUpload: (hash) =>
        set((s) => {
          if (!(hash in s.pendingUploads)) return s;
          const next = { ...s.pendingUploads };
          delete next[hash];
          return { pendingUploads: next };
        }),
      pruneUploads: (keepHashes) =>
        set((s) => {
          const next: Record<string, BlobUploadItem> = {};
          let changed = false;
          for (const [hash, item] of Object.entries(s.pendingUploads)) {
            if (keepHashes.has(hash)) next[hash] = item;
            else changed = true;
          }
          return changed ? { pendingUploads: next } : s;
        }),
      resetFailedUploads: () =>
        set((s) => {
          const next: Record<string, BlobUploadItem> = {};
          let changed = false;
          for (const [hash, item] of Object.entries(s.pendingUploads)) {
            if (item.status === 'failed' || item.nextRetryAt) {
              next[hash] = { ...item, status: 'queued', nextRetryAt: undefined, lastError: undefined };
              changed = true;
            } else {
              next[hash] = item;
            }
          }
          return changed ? { pendingUploads: next } : s;
        }),
      clearAuth: () =>
        set({
          username: '',
          lastAccountKey: '',
          token: '',
          encKeyB64: '',
          settingsUpdatedAt: 0,
          lastSyncAt: 0,
          lastRevision: 0,
          tombstones: emptyTombstones(),
          dirtySeq: 0,
          dirty: emptyDirty(),
          dirtyTombstones: emptyTombstones(),
          dirtySettings: false,
          dirtySettingsSeq: 0,
          pendingUploads: {},
          status: 'idle',
          progress: '',
          blobProgress: '',
          lastError: '',
        }),
    }),
    {
      name: 'paperbridge-sync-v1',
      partialize: (s) => ({
        serverUrl: s.serverUrl.includes('appassets.androidplatform.net') ? '' : s.serverUrl,
        username: s.username,
        lastAccountKey: s.lastAccountKey,
        token: s.token,
        encKeyB64: s.encKeyB64,
        syncSettings: s.syncSettings,
        autoSync: s.autoSync,
        pdfPrefetchMode: s.pdfPrefetchMode,
        settingsUpdatedAt: s.settingsUpdatedAt,
        lastSyncAt: s.lastSyncAt,
        lastRevision: s.lastRevision,
        dirtySeq: s.dirtySeq,
        dirty: s.dirty,
        dirtyTombstones: s.dirtyTombstones,
        dirtySettings: s.dirtySettings,
        dirtySettingsSeq: s.dirtySettingsSeq,
        pendingUploads: s.pendingUploads,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        const patch: Partial<SyncStore> = {};
        if (state.serverUrl?.includes('appassets.androidplatform.net')) {
          patch.serverUrl = '';
        }
        if (!state.lastAccountKey && state.username && state.serverUrl) {
          patch.lastAccountKey = `${state.serverUrl.trim().replace(/\/+$/, '')}|${state.username.trim().toLowerCase()}`;
        }
        const normalized = normalizeDirty(state.dirty);
        const needsDirtyNorm = Object.values(state.dirty ?? {}).some((v) => Array.isArray(v));
        if (needsDirtyNorm) patch.dirty = normalized;
        if (state.dirtySettings && !state.dirtySettingsSeq) {
          patch.dirtySettingsSeq = Math.max(1, state.dirtySeq || 0);
          patch.dirtySeq = Math.max(state.dirtySeq || 0, patch.dirtySettingsSeq);
        }
        const resetUploads: Record<string, BlobUploadItem> = {};
        let uploadsChanged = false;
        for (const [hash, item] of Object.entries(state.pendingUploads ?? {})) {
          if (item && item.status === 'uploading') {
            resetUploads[hash] = { ...item, status: 'queued' };
            uploadsChanged = true;
          } else if (item) {
            resetUploads[hash] = item;
          }
        }
        if (uploadsChanged) patch.pendingUploads = resetUploads;
        if (Object.keys(patch).length) state.set(patch);
      },
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<SyncStore>;
        const dirty = normalizeDirty(p.dirty);
        let maxSeq = Number(p.dirtySeq ?? 0) || 0;
        for (const map of Object.values(dirty)) {
          for (const seq of Object.values(map)) {
            if (seq > maxSeq) maxSeq = seq;
          }
        }
        const dirtySettingsSeq = Number(p.dirtySettingsSeq ?? 0) || (p.dirtySettings ? Math.max(1, maxSeq) : 0);
        if (dirtySettingsSeq > maxSeq) maxSeq = dirtySettingsSeq;
        const pendingUploads: Record<string, BlobUploadItem> = {};
        for (const [hash, item] of Object.entries(p.pendingUploads ?? {})) {
          if (item && typeof item.hash === 'string') {
            pendingUploads[hash] = item.status === 'uploading' ? { ...item, status: 'queued' } : item;
          }
        }
        return {
          ...current,
          ...p,
          tombstones: { ...emptyTombstones(), ...(p.tombstones ?? {}) },
          dirtySeq: maxSeq,
          dirty,
          dirtyTombstones: { ...emptyTombstones(), ...(p.dirtyTombstones ?? {}) },
          dirtySettingsSeq,
          dirtySettings: dirtySettingsSeq > 0,
          pendingUploads,
        };
      },
    },
  ),
);
