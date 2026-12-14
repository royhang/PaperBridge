import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type TombstoneTable = 'docs' | 'collections' | 'notes' | 'inks' | 'glossary' | 'chats';
export type SyncTable = TombstoneTable | 'translations';
export type PdfPrefetchMode = 'ondemand' | 'recent' | 'all';

export type TombstoneMap = Record<TombstoneTable, Record<string, number>>;
export type DirtyMap = Record<SyncTable, Record<string, number>>;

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

  // Ephemeral runtime state
  status: 'idle' | 'syncing' | 'ok' | 'error';
  progress: string;
  blobProgress: string;
  lastError: string;

  set: (patch: Partial<SyncStore>) => void;
  markDirty: (table: SyncTable, id: string) => void;
  markSettingsDirty: (updatedAt?: number) => void;
  clearDirty: (sent: DirtyMap, sentDeletes: TombstoneMap, sentSettingsSeq: number) => void;
  recordDelete: (table: TombstoneTable, id: string, at?: number) => void;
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
        tombstones: s.tombstones,
        dirtySeq: s.dirtySeq,
        dirty: s.dirty,
        dirtyTombstones: s.dirtyTombstones,
        dirtySettings: s.dirtySettings,
        dirtySettingsSeq: s.dirtySettingsSeq,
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
        return {
          ...current,
          ...p,
          tombstones: { ...emptyTombstones(), ...(p.tombstones ?? {}) },
          dirtySeq: maxSeq,
          dirty,
          dirtyTombstones: { ...emptyTombstones(), ...(p.dirtyTombstones ?? {}) },
          dirtySettingsSeq,
          dirtySettings: dirtySettingsSeq > 0,
        };
      },
    },
  ),
);
