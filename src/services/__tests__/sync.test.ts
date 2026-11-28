import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db/db';
import { useSettings } from '../../store/settings';
import { emptyDirty, emptyTombstones, useSync } from '../../store/sync';
import { accountKey, clearLocalWorkspace, decryptPayload, deriveKeyB64, encryptPayload, loginAccount, logoutAccount } from '../sync';
import { isNewerVersion } from '../update';

describe('E2E sync encryption, account isolation, and update semver check', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await clearLocalWorkspace();
    useSync.getState().clearAuth();
    useSync.getState().set({ serverUrl: 'https://sync.example.com' });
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
});
