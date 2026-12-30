import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, sha256Hex, type DocRecord } from '../../db/db';
import { useReader } from '../../store/reader';
import { useSettings } from '../../store/settings';
import { emptyDirty, emptyTombstones, normalizeDirty, useSync } from '../../store/sync';
import { accountKey, clearLocalWorkspace, decryptPayload, deriveKeyB64, encryptPayload, ensurePdfBlobDownloaded, initAutoSync, loginAccount, logoutAccount, retryPendingUploads, selectPrefetchCandidates, syncNow, triggerPdfPrefetch, UnsyncedLogoutError } from '../sync';
import { isNewerVersion } from '../update';

describe('E2E sync encryption, account isolation, and update semver check', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearLocalWorkspace();
    useSync.getState().clearAuth();
    useSync.getState().set({ serverUrl: 'https://sync.example.com', pdfPrefetchMode: 'ondemand', autoSync: true });
  });

  it('round-trips AES-256-GCM settings encryption with PBKDF2 derived key and rejects wrong password', async () => {
    const key = await deriveKeyB64('Alice', 'super-secret-pass');
    const sameKey = await deriveKeyB64('alice', 'super-secret-pass');
    expect(key).toBe(sameKey);

    const payload = { providers: [{ id: 'p1', name: 'DeepSeek', kind: 'openai', apiKey: 'sk-12345' }] };
    const cipher = await encryptPayload(payload, key);
    expect(cipher.startsWith('v1:')).toBe(true);
    expect(cipher).not.toContain('sk-12345');

    const decoded = await decryptPayload<typeof payload>(cipher, sameKey);
    expect(decoded).toEqual(payload);

    const wrongKey = await deriveKeyB64('alice', 'wrong-pass');
    expect(await decryptPayload(cipher, wrongKey)).toBeNull();
  });

  it('compares release semver tags accurately', () => {
    expect(isNewerVersion('v0.3.0', '0.2.0')).toBe(true);
    expect(isNewerVersion('0.10.0', '0.2.9')).toBe(true);
    expect(isNewerVersion('0.2.0', '0.2.0')).toBe(false);
    expect(isNewerVersion('0.1.9', '0.2.0')).toBe(false);
  });

  it('wipes local workspace on logout and prevents Account A files from leaking into Account B on switch', async () => {
    const now = Date.now();
    await db.docs.add({
      id: 'doc-alice',
      title: 'Alice Private Paper',
      fileName: 'alice.pdf',
      size: 100,
      pageCount: 1,
      addedAt: now,
      lastOpenedAt: 0,
      lastPage: 0,
      hash: 'hash-alice',
      meta: { title: 'Alice Private Paper', authors: [], type: 'article' },
      metaSource: 'manual',
      tags: ['secret'],
      collectionIds: ['col-alice'],
      starred: false,
      status: 'unread',
      hasPdf: false,
      updatedAt: now,
    });
    await db.collections.add({ id: 'col-alice', name: 'Alice Folder', parentId: null, order: 1, createdAt: now });
    useSettings.getState().set({
      providers: [{ id: 'p-alice', name: 'Alice Key', kind: 'openai', apiKey: 'sk-alice', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }],
      translateProviderId: 'p-alice',
      proxyToken: 'server-secret-proxy-token',
    });
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
      tombstones: { ...emptyTombstones(), docs: { 'old-alice': now } },
      dirty: emptyDirty(),
      dirtyTombstones: emptyTombstones(),
      dirtySettings: false,
    });

    const mergePayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/logout')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ username: 'bob', token: 'tok-bob' }), { status: 200 });
      }
      if (url.endsWith('/api/sync/merge')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        mergePayloads.push(body);
        return new Response(
          JSON.stringify({
            mode: 'full',
            revision: 1,
            updatedAt: now,
            missingBlobs: [],
            state: {
              revision: 1,
              updatedAt: now,
              docs: {
                'doc-bob': {
                  id: 'doc-bob',
                  title: 'Bob Paper',
                  fileName: 'bob.pdf',
                  size: 100,
                  pageCount: 1,
                  addedAt: now,
                  lastOpenedAt: 0,
                  lastPage: 0,
                  hash: 'hash-bob',
                  meta: { title: 'Bob Paper', authors: [], type: 'article' },
                  metaSource: 'manual',
                  tags: [],
                  collectionIds: [],
                  starred: false,
                  status: 'unread',
                  hasPdf: false,
                  updatedAt: now,
                },
              },
              collections: {},
              notes: {},
              inks: {},
              glossary: {},
              chats: {},
              translations: {},
              settings: null,
              deleted: emptyTombstones(),
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    // 1. Logout wipes Alice's local data, tombstones, API keys, and server proxy token
    await logoutAccount();
    expect(await db.docs.count()).toBe(0);
    expect(await db.collections.count()).toBe(0);
    expect(useSettings.getState().providers).toEqual([]);
    expect(useSettings.getState().proxyToken).toBe('');
    expect(useSync.getState().tombstones.docs).toEqual({});

    // 2. Even if leftover local data existed before logging into Bob, default login isolates Bob cleanly
    await db.docs.add({
      id: 'stale-local',
      title: 'Stale Leftover',
      fileName: 'stale.pdf',
      size: 100,
      pageCount: 1,
      addedAt: now,
      lastOpenedAt: 0,
      lastPage: 0,
      hash: 'hash-stale',
      meta: { title: 'Stale Leftover', authors: [], type: 'article' },
      metaSource: 'manual',
      tags: [],
      collectionIds: [],
      starred: false,
      status: 'unread',
      hasPdf: false,
      updatedAt: now,
    });

    await loginAccount('https://sync.example.com', 'bob', 'bob-password');

    // Merge payload sent to Bob's account must contain ZERO of Alice's or stale local docs!
    expect(mergePayloads).toHaveLength(1);
    expect(mergePayloads[0].docs).toEqual({});
    expect(mergePayloads[0].collections).toEqual({});
    expect((await db.docs.toArray()).map((d) => d.id)).toEqual(['doc-bob']);
    expect(useSync.getState().lastAccountKey).toBe('https://sync.example.com|bob');
  });

  it('selects prefetch candidates by recency according to pdfPrefetchMode', () => {
    const mk = (id: string, lastOpenedAt: number, addedAt: number, extra: Partial<DocRecord> = {}): DocRecord => ({
      id,
      title: id,
      fileName: `${id}.pdf`,
      size: 100,
      pageCount: 1,
      addedAt,
      lastOpenedAt,
      lastPage: 0,
      hash: `hash-${id}`,
      meta: { title: id, authors: [], type: 'article' },
      metaSource: 'manual',
      tags: [],
      collectionIds: [],
      starred: false,
      status: 'unread',
      hasPdf: true,
      updatedAt: addedAt,
      ...extra,
    });
    const docs = [
      mk('d1', 100, 100),
      mk('d2', 500, 100),
      mk('d3', 0, 700),
      mk('d4', 300, 100),
      mk('d5', 600, 100),
      mk('d6', 200, 100),
      mk('d7', 400, 100),
      mk('deleted', 999, 999, { deletedAt: 1000 }),
      mk('nopdf', 999, 999, { hasPdf: false, hash: '' }),
    ];
    expect(selectPrefetchCandidates(docs, 'ondemand')).toEqual([]);
    expect(selectPrefetchCandidates(docs, 'recent').map((d) => d.id)).toEqual(['d3', 'd5', 'd2', 'd7', 'd4']);
    expect(selectPrefetchCandidates(docs, 'all').map((d) => d.id)).toEqual(['d3', 'd5', 'd2', 'd7', 'd4', 'd6', 'd1']);
  });

  it('skips background blob fetches in default ondemand mode and serves foreground download with progress', async () => {
    const now = Date.now();
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'bob',
      token: 'tok-bob',
      pdfPrefetchMode: 'ondemand',
    });
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]); // %PDF-1.4
    const realHash = await sha256Hex(pdfBytes.buffer);
    const fetchedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ username: 'bob', token: 'tok-bob' }), { status: 200 });
      }
      if (url.endsWith('/api/sync/merge')) {
        return new Response(
          JSON.stringify({
            mode: 'full',
            revision: 1,
            updatedAt: now,
            missingBlobs: [],
            state: {
              revision: 1,
              updatedAt: now,
              docs: {
                'doc-1': {
                  id: 'doc-1',
                  title: 'Synced Paper',
                  fileName: 'p1.pdf',
                  size: pdfBytes.byteLength,
                  pageCount: 1,
                  addedAt: now,
                  lastOpenedAt: now,
                  lastPage: 0,
                  hash: realHash,
                  meta: { title: 'Synced Paper', authors: [], type: 'article' },
                  metaSource: 'manual',
                  tags: [],
                  collectionIds: [],
                  starred: false,
                  status: 'unread',
                  hasPdf: true,
                  updatedAt: now,
                },
              },
              collections: {},
              notes: {},
              inks: {},
              glossary: {},
              chats: {},
              translations: {},
              settings: null,
              deleted: emptyTombstones(),
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/blobs/')) {
        return new Response(pdfBytes, { status: 200, headers: { 'Content-Length': String(pdfBytes.byteLength) } });
      }
      return new Response('{}', { status: 200 });
    });

    await loginAccount('https://sync.example.com', 'bob', 'pw');
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchedUrls.some((u) => u.includes('/api/blobs/'))).toBe(false);

    const progressCalls: Array<[number, number]> = [];
    const ok = await ensurePdfBlobDownloaded('doc-1', {
      priority: 'foreground',
      onProgress: (loaded, total) => progressCalls.push([loaded, total]),
    });
    expect(ok).toBe(true);
    expect(await db.blobs.get('doc-1')).toBeDefined();
    expect(progressCalls.some(([l, t]) => l === pdfBytes.byteLength && t === pdfBytes.byteLength)).toBe(true);
  });

  it('preempts active background blob prefetch immediately when user opens a paper in the foreground', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);
    const bgBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52, 10, 98, 103]);
    const bgHash = await sha256Hex(bgBytes.buffer);
    const fgHash = await sha256Hex(pdfBytes.buffer);
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'bob',
      token: 'tok-bob',
      lastAccountKey: 'https://sync.example.com|bob',
      pdfPrefetchMode: 'all',
    });
    await db.docs.bulkPut([
      {
        id: 'doc-bg',
        title: 'BG',
        fileName: 'bg.pdf',
        size: 100,
        pageCount: 1,
        addedAt: now,
        lastOpenedAt: now + 100,
        lastPage: 0,
        hash: bgHash,
        meta: { title: 'BG', authors: [], type: 'article' },
        metaSource: 'manual',
        tags: [],
        collectionIds: [],
        starred: false,
        status: 'unread',
        hasPdf: true,
        updatedAt: now,
      },
      {
        id: 'doc-fg',
        title: 'FG',
        fileName: 'fg.pdf',
        size: 100,
        pageCount: 1,
        addedAt: now,
        lastOpenedAt: now,
        lastPage: 0,
        hash: fgHash,
        meta: { title: 'FG', authors: [], type: 'article' },
        metaSource: 'manual',
        tags: [],
        collectionIds: [],
        starred: false,
        status: 'unread',
        hasPdf: true,
        updatedAt: now,
      },
    ]);

    let bgFetchCount = 0;
    let bgAborted = false;
    let bgStartedResolve!: () => void;
    const bgStarted = new Promise<void>((r) => {
      bgStartedResolve = r;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input);
      if (url.endsWith(bgHash)) {
        bgFetchCount++;
        if (bgFetchCount === 1) {
          bgStartedResolve();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              bgAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        return Promise.resolve(new Response(bgBytes, { status: 200 }));
      }
      if (url.endsWith(fgHash)) {
        return Promise.resolve(new Response(pdfBytes, { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    triggerPdfPrefetch({ skipDelay: true });
    await bgStarted;

    // Opening doc-fg in foreground must abort doc-bg immediately and download doc-fg
    const fgOk = await ensurePdfBlobDownloaded('doc-fg', { priority: 'foreground' });
    expect(fgOk).toBe(true);
    expect(bgAborted).toBe(true);
    expect(await db.blobs.get('doc-fg')).toBeDefined();

    // After foreground finishes, background cleanly resumes & caches doc-bg
    await vi.waitFor(async () => {
      expect(await db.blobs.get('doc-bg')).toBeDefined();
    });
  });

  it('normalizes legacy string[] dirty lists into generation-numbered maps', () => {
    const migrated = normalizeDirty({ docs: ['d1', 'd2'], notes: ['n1'], glossary: { g1: 4 } });
    expect(migrated.docs).toEqual({ d1: 1, d2: 1 });
    expect(migrated.notes).toEqual({ n1: 1 });
    expect(migrated.glossary).toEqual({ g1: 4 });
    expect(migrated.chats).toEqual({});
  });

  it('preserves in-flight edits made while syncNow() is awaiting server response and avoids overwriting with stale remote state', async () => {
    initAutoSync();
    const now = Date.now();
    await db.notes.add({
      id: 'n1',
      docId: 'd1',
      pageIndex: 0,
      rects: [],
      quote: 'hello',
      color: 'yellow',
      comment: 'draft v1',
      createdAt: now,
      updatedAt: now,
    });
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
      lastRevision: 1,
      dirty: { ...emptyDirty(), notes: { n1: 1 } },
      dirtySeq: 1,
    });

    const sentComments: string[] = [];
    let releaseFirstSync!: () => void;
    const firstSyncInFlight = new Promise<void>((r) => {
      releaseFirstSync = r;
    });
    let syncCall = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/api/sync/merge')) return new Response('{}', { status: 200 });
      syncCall++;
      const body = JSON.parse(String(init?.body ?? '{}')) as { notes?: Record<string, { comment?: string }> };
      sentComments.push(body.notes?.n1?.comment ?? '');
      if (syncCall === 1) {
        await firstSyncInFlight;
        // Remote echoes stale v1 alongside other remote changes
        return new Response(
          JSON.stringify({
            mode: 'delta',
            revision: 2,
            updatedAt: now + 10,
            missingBlobs: [],
            state: {
              revision: 2,
              updatedAt: now + 10,
              docs: {},
              collections: {},
              notes: {
                n1: {
                  id: 'n1',
                  docId: 'd1',
                  pageIndex: 0,
                  rects: [],
                  quote: 'hello',
                  color: 'yellow',
                  comment: 'stale remote v1',
                  createdAt: now,
                  updatedAt: now,
                },
              },
              inks: {},
              glossary: {},
              chats: {},
              translations: {},
              settings: null,
              deleted: emptyTombstones(),
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ mode: 'unchanged', revision: 3, updatedAt: now + 20, missingBlobs: [] }),
        { status: 200 },
      );
    });

    const p1 = syncNow();
    // Wait until first merge request is actually sent
    await vi.waitFor(() => {
      expect(sentComments).toEqual(['draft v1']);
    });

    // User edits the SAME note while merge #1 is in flight!
    await db.notes.update('n1', { comment: 'local edit v2', updatedAt: now + 50 });
    expect((useSync.getState().dirty.notes.n1 ?? 0) > 1).toBe(true);

    releaseFirstSync();
    await p1;

    // Local in-flight edit v2 MUST NOT be overwritten by stale remote v1
    expect((await db.notes.get('n1'))?.comment).toBe('local edit v2');
    // And n1 stayed dirty and queued follow-up sync which sends draft v2!
    await vi.waitFor(() => {
      expect(sentComments).toEqual(['draft v1', 'local edit v2']);
    });
    expect(useSync.getState().dirty.notes.n1).toBeUndefined();
  });

  it('asks views to re-read the cache only for translations this device does not have yet', async () => {
    const now = Date.now();
    const own = { key: 't1', docId: 'd1', source: 'hello', result: '你好', createdAt: now, updatedAt: now };
    await db.translations.put(own);
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
      lastRevision: 1,
      dirty: { ...emptyDirty(), translations: { t1: 1 } },
      dirtySeq: 1,
    });
    let revision = 1;
    let translations: Record<string, unknown> = { t1: own };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      revision++;
      const state = { revision, updatedAt: now, docs: {}, collections: {}, notes: {}, inks: {}, glossary: {}, chats: {}, translations, settings: null, deleted: emptyTombstones() };
      return new Response(JSON.stringify({ mode: 'delta', revision, updatedAt: now, missingBlobs: [], state }), { status: 200 });
    });
    const { cacheVersion, transVersion } = useReader.getState();

    await syncNow();
    expect(useReader.getState().cacheVersion).toBe(cacheVersion);

    translations = { t1: { ...own, result: '您好', updatedAt: now + 1 } };
    await syncNow();
    expect((await db.translations.get('t1'))?.result).toBe('您好');
    expect(useReader.getState().cacheVersion).toBe(cacheVersion + 1);
    expect(useReader.getState().transVersion).toBe(transVersion);
  });

  it('tracks failed PDF uploads in persistent queue, blocks unsafe logout, and clears after retry succeeds', async () => {
    const now = Date.now();
    const localHash = '1'.repeat(64);
    const otherDeviceHash = '2'.repeat(64);
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);

    await db.docs.bulkPut([
      {
        id: 'd-local',
        title: 'Local Paper With PDF',
        fileName: 'local.pdf',
        size: pdfBytes.byteLength,
        pageCount: 1,
        addedAt: now,
        lastOpenedAt: 0,
        lastPage: 0,
        hash: localHash,
        meta: { title: 'Local Paper With PDF', authors: [], type: 'article' },
        metaSource: 'pdf',
        tags: [],
        collectionIds: [],
        starred: false,
        status: 'unread',
        hasPdf: true,
        updatedAt: now,
      },
      {
        id: 'd-other-device',
        title: 'Other Device Paper Without Local Blob',
        fileName: 'remote.pdf',
        size: 500,
        pageCount: 1,
        addedAt: now,
        lastOpenedAt: 0,
        lastPage: 0,
        hash: otherDeviceHash,
        meta: { title: 'Other Device Paper Without Local Blob', authors: [], type: 'article' },
        metaSource: 'pdf',
        tags: [],
        collectionIds: [],
        starred: false,
        status: 'unread',
        hasPdf: true,
        updatedAt: now,
      },
    ]);
    await db.blobs.put({ id: 'd-local', blob: new Blob([pdfBytes], { type: 'application/pdf' }) });

    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
      lastRevision: 1,
    });

    let allowPut = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/sync/merge')) {
        return new Response(
          JSON.stringify({
            mode: 'unchanged',
            revision: 1,
            updatedAt: now,
            missingBlobs: [localHash, otherDeviceHash],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/api/blobs/${localHash}`) && init?.method === 'PUT') {
        if (!allowPut) {
          return new Response(JSON.stringify({ error: '权限或配额异常' }), { status: 403 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      return new Response('{}', { status: 200 });
    });

    await syncNow();

    // Persistent queue ONLY tracks localHash (which has local blob), NEVER otherDeviceHash
    await vi.waitFor(() => {
      const item = useSync.getState().pendingUploads[localHash];
      expect(item?.status).toBe('failed');
      expect(item?.lastError).toContain('权限或配额异常');
    });
    expect(useSync.getState().pendingUploads[otherDeviceHash]).toBeUndefined();

    // Non-forced logout MUST refuse and preserve local PDFs while upload is still pending/failing
    await expect(logoutAccount({ flushTimeoutMs: 1200 })).rejects.toBeInstanceOf(UnsyncedLogoutError);
    expect(await db.docs.count()).toBe(2);
    expect(await db.blobs.get('d-local')).toBeDefined();

    // Once upload recovers, manual retry clears the queue and safe logout succeeds
    allowPut = true;
    const allUploaded = await retryPendingUploads();
    expect(allUploaded).toBe(true);
    expect(useSync.getState().pendingUploads[localHash]).toBeUndefined();

    await logoutAccount();
    expect(await db.docs.count()).toBe(0);
    expect(useSync.getState().token).toBe('');
  });

  it('queues a PDF for upload when it is stored or restored on this device, not when the reading position or metadata changes', async () => {
    initAutoSync();
    const now = Date.now();
    const doc = (id: string, over: Partial<DocRecord> = {}): DocRecord => ({
      id,
      title: id,
      fileName: `${id}.pdf`,
      size: 4,
      pageCount: 9,
      addedAt: now,
      lastOpenedAt: 0,
      lastPage: 0,
      hash: id,
      meta: { title: id, authors: [], type: 'article' },
      metaSource: 'pdf',
      tags: [],
      collectionIds: [],
      starred: false,
      status: 'unread',
      hasPdf: true,
      updatedAt: now,
      ...over,
    });
    const pdf = (id: string) => ({ id, blob: new Blob(['%PDF']) });
    const queued = () => Object.keys(useSync.getState().pendingUploads).sort();
    useSync.getState().set({ token: 'tok-alice', autoSync: false });
    await db.docs.bulkPut([doc('read'), doc('attached', { hash: '', hasPdf: false }), doc('reattached'), doc('restored', { deletedAt: now })]);
    await db.blobs.bulkPut([pdf('restored'), pdf('read')]);
    await vi.waitFor(() => expect(queued()).toEqual(['read']));
    useSync.getState().set({ pendingUploads: {}, dirty: emptyDirty() });
    const attach = (d: DocRecord) =>
      db.transaction('rw', db.docs, db.blobs, async () => {
        await db.docs.put(d);
        await db.blobs.put(pdf(d.id));
      });

    await db.docs.update('read', { lastPage: 3 });
    await db.docs.update('read', { lastOpenedAt: now, status: 'reading', updatedAt: now + 1 });
    await db.docs.update('read', { title: 'Renamed', meta: { title: 'Renamed', authors: [], type: 'article' } });
    await attach(doc('imported'));
    await attach(doc('attached', { hash: 'new-attached' }));
    await attach(doc('reattached'));
    await db.transaction('rw', db.docs, () => db.docs.update('restored', { deletedAt: undefined }));
    await vi.waitFor(() => expect(queued()).toEqual(['imported', 'new-attached', 'reattached', 'restored']));

    await attach(doc('attached', { hash: 'replaced' }));
    await vi.waitFor(() => expect(queued()).toContain('replaced'));
    expect(queued()).not.toContain('read');
    expect(useSync.getState().dirty.docs).toHaveProperty('read');
  });

  it('does not loop syncNow when pendingUploads or unsendable dirtySettings exist', async () => {
    const now = Date.now();
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
      autoSync: false,
      syncSettings: false,
      dirtySettings: true,
      dirtySettingsSeq: 5,
      lastRevision: 2,
      pendingUploads: {
        ['a'.repeat(64)]: {
          hash: 'a'.repeat(64),
          docId: 'd-missing',
          title: 'Stuck PDF',
          size: 100,
          status: 'failed',
          attempts: 3,
          addedAt: now,
          nextRetryAt: Number.MAX_SAFE_INTEGER,
        },
      },
    });

    let mergeCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/api/sync/merge')) {
        mergeCalls++;
        return new Response(
          JSON.stringify({ mode: 'unchanged', revision: 2, updatedAt: now, missingBlobs: [] }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    await syncNow();
    await new Promise((r) => setTimeout(r, 450));
    expect(mergeCalls).toBe(1);
  });

  it('rejects downloaded payloads failing PDF header or SHA-256 hash verification', async () => {
    const now = Date.now();
    const expectedHash = 'f'.repeat(64);
    await db.docs.add({
      id: 'd-verify',
      title: 'Verify Me',
      fileName: 'verify.pdf',
      size: 20,
      pageCount: 1,
      addedAt: now,
      lastOpenedAt: 0,
      lastPage: 0,
      hash: expectedHash,
      meta: { title: 'Verify Me', authors: [], type: 'article' },
      metaSource: 'manual',
      tags: [],
      collectionIds: [],
      starred: false,
      status: 'unread',
      hasPdf: true,
      updatedAt: now,
    });
    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html>not a pdf</html>', { status: 200 }),
    );
    expect(await ensurePdfBlobDownloaded('d-verify')).toBe(false);
    expect(await db.blobs.get('d-verify')).toBeUndefined();

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('%PDF-1.4\n%wrong-hash\n%%EOF', { status: 200 }),
    );
    expect(await ensurePdfBlobDownloaded('d-verify')).toBe(false);
    expect(await db.blobs.get('d-verify')).toBeUndefined();
  });

  it('keeps subSessions local-only: clears on logout, never uploads, and cleans on remote doc/chat delete', async () => {
    const now = Date.now();
    await db.subSessions.bulkPut([
      {
        chatKey: 'd-local:c-local',
        docId: 'd-local',
        chatId: 'c-local',
        stack: [
          {
            id: 'f1',
            seed: { selectedText: 'sel', parentPinnedRules: '', parentMemorySummary: '' },
            messages: [{ role: 'user', content: 'private sub question' }],
            back: { scrollTop: 0, input: '', images: [] },
          },
        ],
        updatedAt: now,
      },
      {
        chatKey: 'd-keep:c-del',
        docId: 'd-keep',
        chatId: 'c-del',
        stack: [
          {
            id: 'f2',
            seed: { selectedText: 'sel2', parentPinnedRules: '', parentMemorySummary: '' },
            messages: [{ role: 'user', content: 'sub on deleted chat' }],
            back: { scrollTop: 0, input: '', images: [] },
          },
        ],
        updatedAt: now,
      },
    ]);

    useSync.getState().set({
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      lastAccountKey: accountKey('https://sync.example.com', 'alice'),
      token: 'tok-alice',
      autoSync: false,
      lastRevision: 3,
    });

    let uploadedPayload: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/api/sync/merge')) {
        uploadedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            mode: 'delta',
            revision: 4,
            updatedAt: now + 10,
            missingBlobs: [],
            state: {
              deleted: {
                docs: { 'd-local': now + 10 },
                chats: { 'c-del': now + 10 },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    expect(await syncNow()).toBe(true);
    expect(uploadedPayload).not.toBeNull();
    expect(JSON.stringify(uploadedPayload)).not.toContain('subSessions');
    expect(JSON.stringify(uploadedPayload)).not.toContain('private sub question');
    expect(await db.subSessions.count()).toBe(0);

    // clearLocalWorkspace also wipes local sub-sessions on logout
    await db.subSessions.put({
      chatKey: 'd-logout:c-logout',
      docId: 'd-logout',
      chatId: 'c-logout',
      stack: [
        {
          id: 'f3',
          seed: { selectedText: 's', parentPinnedRules: '', parentMemorySummary: '' },
          messages: [],
          back: { scrollTop: 0, input: '', images: [] },
        },
      ],
      updatedAt: now + 20,
    });
    await clearLocalWorkspace();
    expect(await db.subSessions.count()).toBe(0);
  });
});
