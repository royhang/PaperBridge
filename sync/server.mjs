#!/usr/bin/env node
/**
 * PaperBridge zero-dependency multi-device sync server (Node 18+).
 *
 * Local-first LWW + tombstone synchronization for:
 *   docs, collections, notes, glossary, chats, translations,
 *   E2E-encrypted settings (API keys never stored in plaintext),
 *   and SHA-256 content-addressed PDF blobs (with per-user ownership check).
 *
 * Env:
 *   HOST=127.0.0.1        listen host
 *   PORT=8788             listen port
 *   SYNC_DATA_DIR=./sync-data
 *   ALLOW_REGISTER=1      set 0 to disable new signups
 *   INVITE_CODE=          optional signup invite code
 *   MAX_PDF_MB=150        max single PDF size
 *   MAX_SYNC_MB=64        max JSON merge payload size
 *   MAX_USER_STORAGE_MB=0 per-account deduplicated PDF quota (0 = unlimited)
 *   AUTH_RATE_LIMIT=1     set 0 to disable auth rate limiting (tests only)
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const scryptAsync = promisify(scrypt);
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_TOKENS_PER_USER = 16;
const MAX_CONCURRENT_SCRYPT = 8;

let activeScrypt = 0;
const scryptWaiters = [];

async function runScrypt(password, salt) {
  if (activeScrypt >= MAX_CONCURRENT_SCRYPT) {
    await new Promise((res) => scryptWaiters.push(res));
  }
  activeScrypt++;
  try {
    return await scryptAsync(password, salt, 64);
  } finally {
    activeScrypt--;
    scryptWaiters.shift()?.();
  }
}

function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

function timingSafeEqualStr(a, b) {
  const ha = createHash('sha256').update(String(a ?? '')).digest();
  const hb = createHash('sha256').update(String(b ?? '')).digest();
  return timingSafeEqual(ha, hb);
}

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const buf = await runScrypt(password, salt);
  return { salt, hash: buf.toString('hex') };
}

async function verifyPassword(password, salt, expectedHex) {
  const actual = await runScrypt(password, salt);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function createKeyedSerialLock() {
  const tails = new Map();
  return (key, fn) => {
    const prev = tails.get(key) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    const tail = result.then(() => undefined, () => undefined);
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

function createRateLimiter({ maxBuckets = 4096 } = {}) {
  const buckets = new Map();
  const prune = (now) => {
    for (const [k, entry] of buckets) {
      if (entry.maxWindowMs > 0) {
        const cutoff = now - entry.maxWindowMs;
        while (entry.hits.length > 0 && entry.hits[0] <= cutoff) entry.hits.shift();
      }
      if (entry.hits.length === 0) buckets.delete(k);
    }
    while (buckets.size > maxBuckets) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  };
  return {
    check(key, limit, windowMs, now = Date.now()) {
      const cutoff = now - windowMs;
      let entry = buckets.get(key);
      if (!entry) {
        entry = { hits: [], maxWindowMs: windowMs };
      } else {
        buckets.delete(key);
        if (windowMs > entry.maxWindowMs) entry.maxWindowMs = windowMs;
        while (entry.hits.length > 0 && entry.hits[0] <= cutoff) entry.hits.shift();
      }
      if (entry.hits.length >= limit) {
        buckets.set(key, entry);
        if (buckets.size > maxBuckets) prune(now);
        const oldestHit = entry.hits[0];
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldestHit + windowMs - now) / 1000)) };
      }
      entry.hits.push(now);
      if (entry.hits.length > limit) entry.hits.splice(0, entry.hits.length - limit);
      buckets.set(key, entry);
      if (buckets.size > maxBuckets) prune(now);
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

function atomicWriteJson(file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

function readJsonOr(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function emptyRevs() {
  return {
    docs: {},
    collections: {},
    notes: {},
    inks: {},
    glossary: {},
    chats: {},
    translations: {},
    deleted: { docs: {}, collections: {}, notes: {}, inks: {}, glossary: {}, chats: {} },
    settings: 0,
  };
}

function emptyState() {
  return {
    revision: 0,
    updatedAt: 0,
    docs: {},
    collections: {},
    notes: {},
    inks: {},
    glossary: {},
    chats: {},
    translations: {},
    settings: null,
    deleted: { docs: {}, collections: {}, notes: {}, inks: {}, glossary: {}, chats: {} },
    revsInitRev: 0,
    revs: emptyRevs(),
  };
}

function ensureRevs(st) {
  if (st.revs && typeof st.revsInitRev === 'number') {
    return {
      ...st,
      revs: {
        ...emptyRevs(),
        ...st.revs,
        deleted: { ...emptyRevs().deleted, ...(st.revs.deleted ?? {}) },
      },
    };
  }
  const initRev = Number(st.revision ?? 0);
  const revs = emptyRevs();
  for (const t of ['docs', 'collections', 'notes', 'inks', 'glossary', 'chats', 'translations']) {
    for (const id of Object.keys(st[t] ?? {})) revs[t][id] = initRev;
  }
  for (const t of ['docs', 'collections', 'notes', 'inks', 'glossary', 'chats']) {
    for (const id of Object.keys(st.deleted?.[t] ?? {})) revs.deleted[t][id] = initRev;
  }
  revs.settings = st.settings ? initRev : 0;
  return { ...st, revs, revsInitRev: initRev };
}

function sameJson(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergeTable(serverMap, clientMap, serverDel, clientDel, tsOf, serverRevs, serverDelRevs, nextRev, conflictOpts = null) {
  const deleted = { ...(serverDel ?? {}) };
  const delRevs = { ...(serverDelRevs ?? {}) };
  const merged = { ...(serverMap ?? {}) };
  const itemRevs = { ...(serverRevs ?? {}) };
  let changed = false;

  for (const [id, ts] of Object.entries(clientDel ?? {})) {
    const n = Number(ts) || 0;
    if (n > (deleted[id] ?? 0)) {
      deleted[id] = n;
      delRevs[id] = nextRev;
      changed = true;
    }
    const cur = merged[id];
    if (cur && (deleted[id] ?? 0) >= tsOf(cur)) {
      delete merged[id];
      delete itemRevs[id];
      changed = true;
    }
  }

  const preserveConflictCopy = (id, winner, loser) => {
    const baseRev = Number(conflictOpts?.baseRevision ?? 0) || 0;
    if (!conflictOpts?.isDelta || baseRev <= 0) return;
    if ((itemRevs[id] ?? 0) <= baseRev) return;
    const wComment = String(winner?.comment ?? '').trim();
    const lComment = String(loser?.comment ?? '').trim();
    if (!wComment || !lComment || wComment === lComment) return;
    const conflictId = `${id}-conflict-${nextRev}`;
    if (merged[conflictId]) return;
    const ts = Math.max(tsOf(winner), tsOf(loser)) + 1;
    merged[conflictId] = {
      ...loser,
      id: conflictId,
      comment: `[同步冲突副本] ${loser.comment}`,
      createdAt: ts,
      updatedAt: ts,
    };
    itemRevs[conflictId] = nextRev;
    changed = true;
  };

  for (const [id, b] of Object.entries(clientMap ?? {})) {
    if (!b) continue;
    const a = merged[id];
    const bTs = tsOf(b);
    const delTs = deleted[id] ?? 0;
    if (delTs > 0 && delTs >= bTs) {
      if (a && delTs >= tsOf(a)) {
        delete merged[id];
        delete itemRevs[id];
        changed = true;
      }
      continue;
    }
    if (!a) {
      merged[id] = b;
      itemRevs[id] = nextRev;
      changed = true;
    } else if (bTs >= tsOf(a) && !sameJson(a, b)) {
      preserveConflictCopy(id, b, a);
      merged[id] = b;
      itemRevs[id] = nextRev;
      changed = true;
    } else if (bTs < tsOf(a) && !sameJson(a, b)) {
      preserveConflictCopy(id, a, b);
    }
  }
  return { merged, deleted, itemRevs, delRevs, changed };
}

function mergeStates(rawServerState, payload) {
  const hadRevs = !!(rawServerState.revs && typeof rawServerState.revsInitRev === 'number');
  const serverState = ensureRevs(rawServerState);
  const nextRev = (serverState.revision ?? 0) + 1;
  const revs = serverState.revs;
  const noteConflictOpts = payload.delta === true && Number(payload.baseRevision) > 0
    ? { isDelta: true, baseRevision: Number(payload.baseRevision) }
    : null;

  const docs = mergeTable(serverState.docs, payload.docs, serverState.deleted?.docs, payload.deleted?.docs, (d) => Number(d.updatedAt ?? d.addedAt ?? 0), revs.docs, revs.deleted.docs, nextRev);
  const collections = mergeTable(serverState.collections, payload.collections, serverState.deleted?.collections, payload.deleted?.collections, (c) => Number(c.updatedAt ?? c.createdAt ?? 0), revs.collections, revs.deleted.collections, nextRev);
  const notes = mergeTable(serverState.notes, payload.notes, serverState.deleted?.notes, payload.deleted?.notes, (n) => Number(n.updatedAt ?? n.createdAt ?? 0), revs.notes, revs.deleted.notes, nextRev, noteConflictOpts);
  const inks = mergeTable(serverState.inks, payload.inks, serverState.deleted?.inks, payload.deleted?.inks, (s) => Number(s.updatedAt ?? s.createdAt ?? 0), revs.inks, revs.deleted.inks, nextRev);
  const glossary = mergeTable(serverState.glossary, payload.glossary, serverState.deleted?.glossary, payload.deleted?.glossary, (g) => Number(g.updatedAt ?? g.createdAt ?? 0), revs.glossary, revs.deleted.glossary, nextRev);
  const chats = mergeTable(serverState.chats, payload.chats, serverState.deleted?.chats, payload.deleted?.chats, (c) => Number(c.updatedAt ?? 0), revs.chats, revs.deleted.chats, nextRev);

  let changed = !hadRevs || docs.changed || collections.changed || notes.changed || inks.changed || glossary.changed || chats.changed;

  // Translations: additive LWW by key
  const translations = { ...(serverState.translations ?? {}) };
  const transRevs = { ...(revs.translations ?? {}) };
  for (const [k, v] of Object.entries(payload.translations ?? {})) {
    const prev = translations[k];
    const vTs = Number(v?.updatedAt ?? v?.createdAt ?? 0);
    const pTs = Number(prev?.updatedAt ?? prev?.createdAt ?? 0);
    if (!prev || (vTs >= pTs && !sameJson(prev, v))) {
      translations[k] = v;
      transRevs[k] = nextRev;
      changed = true;
    }
  }

  // E2E-encrypted settings blob: newer updatedAt wins
  let settings = serverState.settings ?? null;
  let settingsRev = Number(revs.settings ?? 0);
  if (payload.settings && typeof payload.settings.encrypted === 'string') {
    const incomingTs = Number(payload.settings.updatedAt ?? 0);
    if (!settings || (incomingTs >= Number(settings.updatedAt ?? 0) && (incomingTs > Number(settings.updatedAt ?? 0) || payload.settings.encrypted !== settings.encrypted))) {
      settings = { updatedAt: incomingTs, encrypted: payload.settings.encrypted };
      settingsRev = nextRev;
      changed = true;
    }
  }

  if (!changed) {
    return { state: serverState, changed: false };
  }

  const next = emptyState();
  next.docs = docs.merged;
  next.collections = collections.merged;
  next.notes = notes.merged;
  next.inks = inks.merged;
  next.glossary = glossary.merged;
  next.chats = chats.merged;
  next.translations = translations;
  next.settings = settings;
  next.deleted = {
    docs: docs.deleted,
    collections: collections.deleted,
    notes: notes.deleted,
    inks: inks.deleted,
    glossary: glossary.deleted,
    chats: chats.deleted,
  };
  next.revsInitRev = serverState.revsInitRev;
  next.revs = {
    docs: docs.itemRevs,
    collections: collections.itemRevs,
    notes: notes.itemRevs,
    inks: inks.itemRevs,
    glossary: glossary.itemRevs,
    chats: chats.itemRevs,
    translations: transRevs,
    deleted: {
      docs: docs.delRevs,
      collections: collections.delRevs,
      notes: notes.delRevs,
      inks: inks.delRevs,
      glossary: glossary.delRevs,
      chats: chats.delRevs,
    },
    settings: settingsRev,
  };
  next.revision = nextRev;
  next.updatedAt = Date.now();
  return { state: next, changed: true };
}

function publicState(st) {
  return {
    revision: st.revision,
    updatedAt: st.updatedAt,
    docs: st.docs,
    collections: st.collections,
    notes: st.notes,
    inks: st.inks ?? {},
    glossary: st.glossary,
    chats: st.chats,
    translations: st.translations,
    settings: st.settings,
    deleted: st.deleted,
  };
}

function sliceSince(st, baseRevision) {
  const revs = st.revs ?? emptyRevs();
  const slice = {
    revision: st.revision,
    updatedAt: st.updatedAt,
    docs: {},
    collections: {},
    notes: {},
    inks: {},
    glossary: {},
    chats: {},
    translations: {},
    settings: (revs.settings ?? 0) > baseRevision ? st.settings : null,
    deleted: { docs: {}, collections: {}, notes: {}, inks: {}, glossary: {}, chats: {} },
  };
  for (const t of ['docs', 'collections', 'notes', 'inks', 'glossary', 'chats', 'translations']) {
    const map = st[t] ?? {};
    const rmap = revs[t] ?? {};
    for (const [id, r] of Object.entries(rmap)) {
      if (r > baseRevision && map[id] !== undefined) slice[t][id] = map[id];
    }
  }
  for (const t of ['docs', 'collections', 'notes', 'inks', 'glossary', 'chats']) {
    const dmap = st.deleted?.[t] ?? {};
    const rmap = revs.deleted?.[t] ?? {};
    for (const [id, r] of Object.entries(rmap)) {
      if (r > baseRevision && dmap[id] !== undefined) slice.deleted[t][id] = dmap[id];
    }
  }
  return slice;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

async function sendJson(res, status, body, req = null, extraHeaders = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  const acceptsGzip = !!req && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
  const useGzip = acceptsGzip && raw.length > 1024;
  const buf = useGzip ? await gzipAsync(raw, { level: 6 }) : raw;
  res.writeHead(status, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
    ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
    ...extraHeaders,
  });
  res.end(buf);
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  let buf = Buffer.concat(chunks);
  if (!buf.length) return {};
  if (String(req.headers['content-encoding'] ?? '').toLowerCase() === 'gzip') {
    try {
      buf = await gunzipAsync(buf, { maxOutputLength: maxBytes });
    } catch {
      const err = new Error('Invalid gzip payload');
      err.status = 400;
      throw err;
    }
  }
  const text = buf.toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON');
    err.status = 400;
    throw err;
  }
}

/**
 * Garbage-collect unreferenced PDF blobs (and stale aborted .tmp uploads) from dataDir/blobs.
 * Scans every user's state file first; if any user state fails to read/parse, aborts safely
 * without deleting anything. Keeps a grace window (default 10 min) so freshly uploaded blobs
 * not yet committed to a user's state are never removed.
 */
export function gcOrphanBlobs(dataDir, opts = {}) {
  const usersDir = join(dataDir, 'users');
  const blobsDir = join(dataDir, 'blobs');
  const graceMs = Math.max(0, Number(opts.graceMs ?? 600_000));
  const now = opts.now ?? Date.now();
  if (!existsSync(blobsDir)) return { removed: 0, freedBytes: 0, referenced: 0, aborted: false };

  const referenced = new Set();
  if (existsSync(usersDir)) {
    for (const name of readdirSync(usersDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const st = JSON.parse(readFileSync(join(usersDir, name), 'utf8'));
        for (const doc of Object.values(st?.docs ?? {})) {
          if (doc && typeof doc.hash === 'string' && HASH_RE.test(doc.hash)) {
            referenced.add(doc.hash);
          }
        }
      } catch {
        // Safety first: never delete blobs if any user state cannot be read cleanly
        return { removed: 0, freedBytes: 0, referenced: referenced.size, aborted: true };
      }
    }
  }

  let removed = 0;
  let freedBytes = 0;
  const tmpGraceMs = Math.max(graceMs, 60_000);
  for (const name of readdirSync(blobsDir)) {
    const full = join(blobsDir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    if (name.endsWith('.tmp')) {
      if (now - st.mtimeMs >= tmpGraceMs) {
        try {
          unlinkSync(full);
          removed++;
          freedBytes += st.size;
        } catch {
          /* ignore race */
        }
      }
      continue;
    }

    if (!HASH_RE.test(name)) continue;
    if (referenced.has(name)) continue;
    if (now - st.mtimeMs < graceMs) continue;

    try {
      unlinkSync(full);
      removed++;
      freedBytes += st.size;
    } catch {
      /* ignore race */
    }
  }
  return { removed, freedBytes, referenced: referenced.size, aborted: false };
}

/**
 * Non-blocking async variant of `gcOrphanBlobs` used by server timers.
 * Yields to the event loop between user state reads so large multi-user servers stay responsive.
 */
export async function gcOrphanBlobsAsync(dataDir, opts = {}) {
  const usersDir = join(dataDir, 'users');
  const blobsDir = join(dataDir, 'blobs');
  const graceMs = Math.max(0, Number(opts.graceMs ?? 600_000));
  const now = opts.now ?? Date.now();
  const getRefVersion = typeof opts.getRefVersion === 'function' ? opts.getRefVersion : null;
  if (!existsSync(blobsDir)) return { removed: 0, freedBytes: 0, referenced: 0, aborted: false };

  const startRefVersion = getRefVersion ? getRefVersion() : 0;
  const referenced = new Set();
  if (existsSync(usersDir)) {
    const userFiles = await readdir(usersDir);
    for (const name of userFiles) {
      if (!name.endsWith('.json')) continue;
      try {
        const st = JSON.parse(await readFile(join(usersDir, name), 'utf8'));
        for (const doc of Object.values(st?.docs ?? {})) {
          if (doc && typeof doc.hash === 'string' && HASH_RE.test(doc.hash)) {
            referenced.add(doc.hash);
          }
        }
      } catch {
        return { removed: 0, freedBytes: 0, referenced: referenced.size, aborted: true };
      }
      await new Promise((r) => setImmediate(r));
      if (getRefVersion && getRefVersion() !== startRefVersion) {
        return { removed: 0, freedBytes: 0, referenced: referenced.size, aborted: true };
      }
    }
  }

  let removed = 0;
  let freedBytes = 0;
  const tmpGraceMs = Math.max(graceMs, 60_000);
  const blobNames = await readdir(blobsDir);
  for (const name of blobNames) {
    if (getRefVersion && getRefVersion() !== startRefVersion) {
      return { removed, freedBytes, referenced: referenced.size, aborted: true };
    }
    const full = join(blobsDir, name);
    let st;
    try {
      st = await stat(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    if (name.endsWith('.tmp')) {
      if (now - st.mtimeMs >= tmpGraceMs) {
        try {
          unlinkSync(full);
          removed++;
          freedBytes += st.size;
        } catch {
          /* ignore race */
        }
      }
      continue;
    }

    if (!HASH_RE.test(name)) continue;
    if (referenced.has(name)) continue;
    if (now - st.mtimeMs < graceMs) continue;

    if (getRefVersion && getRefVersion() !== startRefVersion) {
      return { removed, freedBytes, referenced: referenced.size, aborted: true };
    }
    try {
      unlinkSync(full);
      removed++;
      freedBytes += st.size;
    } catch {
      /* ignore race */
    }
  }
  return { removed, freedBytes, referenced: referenced.size, aborted: false };
}

export function createSyncServer(opts = {}) {
  const env = opts.env ?? process.env;
  const dataDir = resolve(opts.dataDir ?? env.SYNC_DATA_DIR ?? './sync-data');
  const usersFile = join(dataDir, 'users.json');
  const usersDir = join(dataDir, 'users');
  const blobsDir = join(dataDir, 'blobs');
  const allowRegister = env.ALLOW_REGISTER !== '0';
  let inviteCode = (env.INVITE_CODE ?? '').trim();
  const sharedProxyToken = (env.PROXY_TOKEN ?? '').trim();
  const maxPdfBytes = Math.max(1, Number(env.MAX_PDF_MB) || 150) * 1024 * 1024;
  const maxSyncBytes = Math.max(1, Number(env.MAX_SYNC_MB) || 64) * 1024 * 1024;
  const rawQuotaMb = Number(env.MAX_USER_STORAGE_MB ?? 0);
  const maxUserStorageBytes = Number.isFinite(rawQuotaMb) && rawQuotaMb > 0 ? Math.floor(rawQuotaMb * 1024 * 1024) : 0;
  const authRateLimitEnabled = env.AUTH_RATE_LIMIT !== '0';
  const authLimiter = createRateLimiter();
  const gcGraceMs = env.BLOB_GC_GRACE_MS !== undefined ? Math.max(0, Number(env.BLOB_GC_GRACE_MS)) : 600_000;
  const gcDelayMs = env.BLOB_GC_DELAY_MS !== undefined ? Math.max(0, Number(env.BLOB_GC_DELAY_MS)) : 2_000;
  const proxyHint = sharedProxyToken ? { proxy: { token: sharedProxyToken } } : {};

  mkdirSync(usersDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });

  let gcTimer = null;
  let gcRunning = false;
  let serverClosed = false;
  let refVersion = 0;
  const runGcNow = async () => {
    if (gcRunning || serverClosed) return null;
    gcRunning = true;
    try {
      const r = await gcOrphanBlobsAsync(dataDir, {
        graceMs: gcGraceMs,
        getRefVersion: () => refVersion,
      });
      if (r.removed > 0) {
        console.log(`[sync-gc] removed ${r.removed} orphan file(s), freed ${(r.freedBytes / 1048576).toFixed(2)} MB`);
      }
      if (r.aborted && !serverClosed) {
        scheduleGc();
      }
      return r;
    } finally {
      gcRunning = false;
    }
  };
  const triggerGcSafe = () => {
    runGcNow().catch((e) => {
      console.warn('[sync-gc] failed:', e instanceof Error ? e.message : String(e));
    });
  };
  const scheduleGc = () => {
    if (gcTimer || serverClosed) return;
    gcTimer = setTimeout(() => {
      gcTimer = null;
      triggerGcSafe();
    }, gcDelayMs);
    gcTimer.unref?.();
  };
  const startupGc = setTimeout(() => triggerGcSafe(), 15_000);
  startupGc.unref?.();
  const periodicGc = setInterval(() => triggerGcSafe(), 3_600_000);
  periodicGc.unref?.();

  // Properly cleaned serial locks for both per-user state and global users.json
  const withUserLock = createKeyedSerialLock();
  const withUsersLock = (fn) => withUserLock('__users__', fn);
  // Per-user in-flight upload byte reservations to enforce storage quotas under concurrency
  const uploadReservations = new Map();
  const getReserved = (username) => uploadReservations.get(username) ?? 0;
  const addReserved = (username, bytes) => {
    if (bytes <= 0) return;
    uploadReservations.set(username, getReserved(username) + bytes);
  };
  const releaseReserved = (username, bytes) => {
    if (bytes <= 0) return;
    const next = Math.max(0, getReserved(username) - bytes);
    if (next === 0) uploadReservations.delete(username);
    else uploadReservations.set(username, next);
  };

  // Write-through in-memory caches validated by file inode + mtime + size so repeated
  // auth, blob ownership checks, and sync requests avoid synchronous disk reads & JSON.parse,
  // while still staying 100% consistent if files are edited externally.
  const MAX_CACHED_STATES = 64;
  const fileSig = (file) => {
    try {
      const s = statSync(file);
      return `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch {
      return null;
    }
  };
  const buildTokenIndex = (users) => {
    const idx = new Map();
    for (const user of Object.values(users)) {
      for (const t of user?.tokens ?? []) {
        if (t?.tokenHash) idx.set(t.tokenHash, user.username);
      }
    }
    return idx;
  };
  let usersCache = null; // { sig: string | null, data: Record<string, any>, tokenIndex: Map<string, string> }
  const stateCache = new Map(); // username -> { sig: string, state: any }

  const loadUsers = () => {
    const sig = fileSig(usersFile);
    if (!sig) {
      usersCache = { sig: null, data: {}, tokenIndex: new Map() };
      return usersCache.data;
    }
    if (usersCache && usersCache.sig === sig) return usersCache.data;
    const data = readJsonOr(usersFile, {});
    usersCache = { sig, data, tokenIndex: buildTokenIndex(data) };
    return data;
  };
  const saveUsers = (u) => {
    atomicWriteJson(usersFile, u);
    usersCache = { sig: fileSig(usersFile), data: u, tokenIndex: buildTokenIndex(u) };
  };
  const userStateFile = (u) => join(usersDir, `${u}.json`);
  const loadState = (u) => {
    const file = userStateFile(u);
    const sig = fileSig(file);
    if (!sig) {
      stateCache.delete(u);
      return emptyState();
    }
    const cached = stateCache.get(u);
    if (cached && cached.sig === sig) {
      // Refresh LRU order
      stateCache.delete(u);
      stateCache.set(u, cached);
      return cached.state;
    }
    const state = readJsonOr(file, emptyState());
    stateCache.set(u, { sig, state });
    if (stateCache.size > MAX_CACHED_STATES) {
      const oldest = stateCache.keys().next().value;
      if (oldest !== undefined) stateCache.delete(oldest);
    }
    return state;
  };
  const saveState = (u, st) => {
    const file = userStateFile(u);
    atomicWriteJson(file, st);
    refVersion++;
    const sig = fileSig(file);
    if (sig) {
      stateCache.delete(u);
      stateCache.set(u, { sig, state: st });
      if (stateCache.size > MAX_CACHED_STATES) {
        const oldest = stateCache.keys().next().value;
        if (oldest !== undefined) stateCache.delete(oldest);
      }
    }
  };
  const blobPath = (hash) => join(blobsDir, hash);

  function userOwnedHashes(st) {
    const map = new Map();
    for (const d of Object.values(st?.docs ?? {})) {
      if (!d || !d.hasPdf || typeof d.hash !== 'string' || !HASH_RE.test(d.hash)) continue;
      const declared = Math.max(0, Number(d.size) || 0);
      const prev = map.get(d.hash) ?? 0;
      if (!map.has(d.hash) || declared > prev) map.set(d.hash, declared);
    }
    return map;
  }

  function calcUserStorageBytes(st, extraHashes = null) {
    const owned = userOwnedHashes(st);
    const effective = new Map();
    for (const [h, declared] of owned) {
      const f = blobPath(h);
      try {
        effective.set(h, Math.max(statSync(f).size, declared));
      } catch {
        effective.set(h, declared);
      }
    }
    if (extraHashes) {
      for (const [h, size] of extraHashes) {
        const nextSize = Math.max(0, Number(size) || 0);
        const prev = effective.get(h) ?? 0;
        if (!effective.has(h) || nextSize > prev) effective.set(h, nextSize);
      }
    }
    let total = 0;
    for (const s of effective.values()) total += s;
    return total;
  }

  function clientIp(req) {
    return req.socket?.remoteAddress || 'unknown';
  }

  function checkAuthRateLimit(kind, req, username = '') {
    if (!authRateLimitEnabled) return null;
    const ip = clientIp(req);
    if (kind === 'register') {
      const ipHit = authLimiter.check(`reg:ip:${ip}`, 10, 10 * 60_000);
      if (!ipHit.allowed) return ipHit;
      return null;
    }
    const ipHit = authLimiter.check(`login:ip:${ip}`, 20, 5 * 60_000);
    if (!ipHit.allowed) return ipHit;
    if (username) {
      const userHit = authLimiter.check(`login:user:${username}`, 10, 5 * 60_000);
      if (!userHit.allowed) return userHit;
    }
    return null;
  }

  function authenticate(req) {
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(auth.trim());
    if (!m) return null;
    const tokenHash = sha256(m[1]);
    loadUsers();
    const username = usersCache?.tokenIndex.get(tokenHash);
    return username ? { username, tokenHash } : null;
  }

  function appendTokenImmutable(users, username, device) {
    const user = users[username];
    if (!user) return null;
    const raw = randomBytes(32).toString('hex');
    const now = Date.now();
    const nextTokens = [
      ...(user.tokens ?? []),
      { tokenHash: sha256(raw), device: String(device ?? '').slice(0, 64), createdAt: now, lastSeen: now },
    ].slice(-MAX_TOKENS_PER_USER);
    const nextUsers = { ...users, [username]: { ...user, tokens: nextTokens } };
    saveUsers(nextUsers);
    return raw;
  }

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    try {
      // GET /api/health
      if (req.method === 'GET' && path === '/api/health') {
        return await sendJson(res, 200, { ok: true, allowRegister, inviteRequired: !!inviteCode });
      }

      // POST /api/auth/register
      if (req.method === 'POST' && path === '/api/auth/register') {
        if (!allowRegister) return await sendJson(res, 403, { error: '当前服务器已关闭新用户注册' });
        const limited = checkAuthRateLimit('register', req);
        if (limited) {
          return await sendJson(
            res,
            429,
            { error: '注册尝试过于频繁，请稍后再试' },
            null,
            { 'Retry-After': String(limited.retryAfterSec) },
          );
        }
        const body = await readJsonBody(req, 16 * 1024);
        const username = String(body.username ?? '').trim().toLowerCase();
        const password = String(body.password ?? '');
        if (!USERNAME_RE.test(username)) {
          return await sendJson(res, 400, { error: '用户名需为 3–32 位小写字母、数字或 ._-' });
        }
        if (password.length < 6 || password.length > 128) {
          return await sendJson(res, 400, { error: '密码长度需在 6–128 位之间' });
        }
        if (inviteCode && !timingSafeEqualStr(String(body.inviteCode ?? '').trim(), inviteCode)) {
          return await sendJson(res, 403, { error: '邀请码不正确' });
        }
        // Compute scrypt OUTSIDE the global users.json lock
        const { salt, hash } = await hashPassword(password);
        const created = await withUsersLock(() => {
          const users = loadUsers();
          if (users[username]) return null;
          const nextUsers = {
            ...users,
            [username]: { username, salt, hash, createdAt: Date.now(), tokens: [] },
          };
          const token = appendTokenImmutable(nextUsers, username, body.device);
          return token;
        });
        if (!created) return await sendJson(res, 409, { error: '该用户名已被注册' });
        return await sendJson(res, 201, { username, token: created, ...proxyHint });
      }

      // POST /api/auth/login
      if (req.method === 'POST' && path === '/api/auth/login') {
        const body = await readJsonBody(req, 16 * 1024);
        const username = String(body.username ?? '').trim().toLowerCase();
        const password = String(body.password ?? '');
        const limited = checkAuthRateLimit('login', req, username);
        if (limited) {
          return await sendJson(
            res,
            429,
            { error: '登录尝试过于频繁，请稍后再试' },
            null,
            { 'Retry-After': String(limited.retryAfterSec) },
          );
        }
        const snapUsers = loadUsers();
        const snapUser = snapUsers[username];
        if (!snapUser || !(await verifyPassword(password, snapUser.salt, snapUser.hash))) {
          return await sendJson(res, 401, { error: '用户名或密码错误' });
        }
        const token = await withUsersLock(() => {
          const users = loadUsers();
          if (!users[username]) return null;
          return appendTokenImmutable(users, username, body.device);
        });
        if (!token) return await sendJson(res, 401, { error: '用户名或密码错误' });
        return await sendJson(res, 200, { username, token, ...proxyHint });
      }

      // Authenticated endpoints below
      const session = authenticate(req);
      if (!session) return await sendJson(res, 401, { error: '未登录或登录已失效，请重新登录' });

      // POST /api/auth/logout
      if (req.method === 'POST' && path === '/api/auth/logout') {
        await withUsersLock(() => {
          const users = loadUsers();
          const user = users[session.username];
          if (user) {
            const nextUsers = {
              ...users,
              [session.username]: {
                ...user,
                tokens: (user.tokens ?? []).filter((t) => t.tokenHash !== session.tokenHash),
              },
            };
            saveUsers(nextUsers);
          }
        });
        return await sendJson(res, 200, { ok: true });
      }

      // GET /api/auth/me
      if (req.method === 'GET' && path === '/api/auth/me') {
        const st = loadState(session.username);
        return await sendJson(res, 200, {
          username: session.username,
          revision: st.revision,
          updatedAt: st.updatedAt,
          stats: {
            docs: Object.keys(st.docs).length,
            notes: Object.keys(st.notes).length,
            translations: Object.keys(st.translations).length,
          },
          storage: {
            usedBytes: calcUserStorageBytes(st),
            quotaBytes: maxUserStorageBytes,
          },
        });
      }

      // GET /api/connector/collections — lightweight folder list for browser extension
      if (req.method === 'GET' && path === '/api/connector/collections') {
        const st = loadState(session.username);
        const collections = Object.values(st.collections ?? {}).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        return await sendJson(res, 200, { username: session.username, collections });
      }

      // POST /api/connector/save — save a paper (metadata + optional base64 PDF) directly from browser extension
      if (req.method === 'POST' && path === '/api/connector/save') {
        const body = await readJsonBody(req, maxSyncBytes);
        const rawMeta = body?.meta && typeof body.meta === 'object' ? body.meta : {};
        const title = String(rawMeta.title ?? '').trim() || '未命名文献';
        const tags = [...new Set((Array.isArray(body?.tags) ? body.tags : []).map((t) => String(t).trim()).filter(Boolean))];
        const collectionId = typeof body?.collectionId === 'string' && body.collectionId.trim() ? body.collectionId.trim() : null;
        const pdfBase64 = typeof body?.pdfBase64 === 'string' && body.pdfBase64.length > 0 ? body.pdfBase64 : null;

        let pdfBuf = null;
        let pdfHash = '';
        let safePdfName = '';
        if (pdfBase64) {
          const buf = Buffer.from(pdfBase64, 'base64');
          if (buf.length > maxPdfBytes) return await sendJson(res, 413, { error: 'PDF 文件超过单文件上限' });
          if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
            pdfBuf = buf;
            pdfHash = createHash('sha256').update(buf).digest('hex');
            safePdfName = String(body?.pdfFileName ?? '').trim() || `${title.slice(0, 60).replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
          }
        }

        const normTitle = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');
        const incomingDoi = typeof rawMeta.doi === 'string' ? rawMeta.doi.trim().toLowerCase() : '';
        const incomingArxiv = typeof rawMeta.arxivId === 'string' ? rawMeta.arxivId.trim().toLowerCase().replace(/v\d+$/, '') : '';
        const incomingTitleNorm = title.length > 8 ? normTitle(title) : '';

        const saved = await withUserLock(session.username, () => {
          const cur = ensureRevs(loadState(session.username));
          if (pdfBuf && maxUserStorageBytes > 0) {
            const extra = new Map([[pdfHash, pdfBuf.length]]);
            const projected = calcUserStorageBytes(cur, extra) + getReserved(session.username);
            if (projected > maxUserStorageBytes) {
              return { quotaExceeded: true };
            }
          }
          let pdfInfo = null;
          if (pdfBuf) {
            const targetFile = blobPath(pdfHash);
            if (!existsSync(targetFile)) {
              const tmp = `${targetFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
              try {
                writeFileSync(tmp, pdfBuf);
                renameSync(tmp, targetFile);
              } catch (e) {
                try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
                throw e;
              }
            }
            pdfInfo = { hash: pdfHash, size: pdfBuf.length, fileName: safePdfName };
          }
          const st = {
            ...cur,
            docs: { ...(cur.docs ?? {}) },
            revs: { ...cur.revs, docs: { ...(cur.revs.docs ?? {}) } },
          };
          const now = Date.now();
          // Find existing active duplicate
          const existing = Object.values(st.docs ?? {}).find((d) => {
            if (!d || d.deletedAt) return false;
            if (pdfInfo && d.hash && d.hash === pdfInfo.hash) return true;
            if (incomingDoi && d.meta?.doi?.toLowerCase() === incomingDoi) return true;
            if (incomingArxiv && d.meta?.arxivId?.toLowerCase().replace(/v\d+$/, '') === incomingArxiv) return true;
            if (incomingTitleNorm && normTitle(d.meta?.title || d.title) === incomingTitleNorm) return true;
            return false;
          });

          const cleanMeta = {
            title,
            authors: Array.isArray(rawMeta.authors) ? rawMeta.authors : [],
            type: rawMeta.type || 'article',
            ...(rawMeta.year ? { year: Number(rawMeta.year) || undefined } : {}),
            ...(rawMeta.venue ? { venue: String(rawMeta.venue) } : {}),
            ...(rawMeta.volume ? { volume: String(rawMeta.volume) } : {}),
            ...(rawMeta.issue ? { issue: String(rawMeta.issue) } : {}),
            ...(rawMeta.pages ? { pages: String(rawMeta.pages) } : {}),
            ...(rawMeta.publisher ? { publisher: String(rawMeta.publisher) } : {}),
            ...(rawMeta.doi ? { doi: String(rawMeta.doi) } : {}),
            ...(rawMeta.arxivId ? { arxivId: String(rawMeta.arxivId) } : {}),
            ...(rawMeta.url ? { url: String(rawMeta.url) } : {}),
            ...(rawMeta.abstract ? { abstract: String(rawMeta.abstract) } : {}),
            ...(rawMeta.language ? { language: String(rawMeta.language) } : {}),
          };

          let doc;
          let duplicate = false;
          if (existing) {
            duplicate = true;
            const mergedMeta = {
              ...existing.meta,
              ...cleanMeta,
              authors: existing.meta?.authors?.length ? existing.meta.authors : cleanMeta.authors,
            };
            doc = {
              ...existing,
              title: mergedMeta.title || existing.title,
              meta: mergedMeta,
              tags: [...new Set([...(existing.tags ?? []), ...tags])],
              collectionIds: collectionId && !(existing.collectionIds ?? []).includes(collectionId)
                ? [...(existing.collectionIds ?? []), collectionId]
                : (existing.collectionIds ?? []),
              ...(pdfInfo && !existing.hasPdf ? { hasPdf: true, hash: pdfInfo.hash, size: pdfInfo.size, fileName: pdfInfo.fileName } : {}),
              updatedAt: now,
            };
          } else {
            const id = `${now.toString(36)}-${randomBytes(8).toString('hex')}`;
            doc = {
              id,
              title,
              fileName: pdfInfo?.fileName ?? '',
              size: pdfInfo?.size ?? 0,
              pageCount: 0,
              addedAt: now,
              lastOpenedAt: 0,
              lastPage: 0,
              hash: pdfInfo?.hash ?? '',
              meta: cleanMeta,
              metaSource: 'manual',
              tags,
              collectionIds: collectionId ? [collectionId] : [],
              starred: false,
              status: 'unread',
              hasPdf: !!pdfInfo,
              updatedAt: now,
            };
          }

          st.docs[doc.id] = doc;
          st.revision = (st.revision ?? 0) + 1;
          st.revs.docs[doc.id] = st.revision;
          st.updatedAt = now;
          saveState(session.username, st);
          return { ok: true, docId: doc.id, title: doc.title, duplicate, hasPdf: doc.hasPdf, revision: st.revision };
        });
        if (saved?.quotaExceeded) {
          return await sendJson(res, 413, { error: '已超出当前账号存储配额上限', code: 'QUOTA_EXCEEDED' });
        }
        return await sendJson(res, 200, saved, req);
      }

      // POST /api/sync/merge
      if (req.method === 'POST' && path === '/api/sync/merge') {
        const payload = await readJsonBody(req, maxSyncBytes);
        const baseRev = Number(payload.baseRevision ?? 0) || 0;
        const result = await withUserLock(session.username, () => {
          const cur = loadState(session.username);
          const prevDocCount = Object.keys(cur.docs ?? {}).length;
          const hadRevs = !!(cur.revs && typeof cur.revsInitRev === 'number');
          const { state: merged, changed } = mergeStates(cur, payload);
          if (changed && maxUserStorageBytes > 0) {
            const curBytes = calcUserStorageBytes(cur);
            const mergedBytes = calcUserStorageBytes(merged);
            if (mergedBytes > curBytes && mergedBytes + getReserved(session.username) > maxUserStorageBytes) {
              return { quotaExceeded: true };
            }
          }
          if (changed) {
            saveState(session.username, merged);
            if (Object.keys(merged.docs ?? {}).length < prevDocCount || Object.keys(payload?.deleted?.docs ?? {}).length > 0) {
              scheduleGc();
            }
          }
          const neededHashes = new Set();
          for (const d of Object.values(merged.docs)) {
            if (d?.hasPdf && typeof d.hash === 'string' && HASH_RE.test(d.hash) && !existsSync(blobPath(d.hash))) {
              neededHashes.add(d.hash);
            }
          }
          const canDelta = hadRevs && baseRev > 0 && baseRev <= merged.revision && baseRev >= (merged.revsInitRev ?? 0);
          if (canDelta && baseRev === merged.revision) {
            return { mode: 'unchanged', revision: merged.revision, updatedAt: merged.updatedAt, missingBlobs: [...neededHashes], ...proxyHint };
          }
          if (canDelta) {
            return {
              mode: 'delta',
              revision: merged.revision,
              updatedAt: merged.updatedAt,
              state: sliceSince(merged, baseRev),
              missingBlobs: [...neededHashes],
              ...proxyHint,
            };
          }
          return {
            mode: 'full',
            revision: merged.revision,
            updatedAt: merged.updatedAt,
            state: publicState(merged),
            missingBlobs: [...neededHashes],
            ...proxyHint,
          };
        });
        if (result?.quotaExceeded) {
          return await sendJson(res, 413, { error: '已超出当前账号存储配额上限', code: 'QUOTA_EXCEEDED' });
        }
        return await sendJson(res, 200, result, req);
      }

      // Blob endpoints: /api/blobs/:sha256
      const blobMatch = /^\/api\/blobs\/([0-9a-f]{64})$/.exec(path);
      if (blobMatch) {
        const hash = blobMatch[1];
        const file = blobPath(hash);

        if (req.method === 'HEAD') {
          const owned = userOwnedHashes(loadState(session.username)).has(hash);
          res.writeHead(owned && existsSync(file) ? 200 : 404, corsHeaders());
          res.end();
          return;
        }

        if (req.method === 'PUT') {
          const declared = Math.max(0, Number(req.headers['content-length'] ?? 0) || 0);
          if (declared > maxPdfBytes) return await sendJson(res, 413, { error: 'PDF 文件超过单文件上限' });

          const ownerState = loadState(session.username);
          const ownedMap = userOwnedHashes(ownerState);
          if (!ownedMap.has(hash)) {
            req.resume();
            return await sendJson(res, 403, { error: '无权上传未关联到当前账号文献的文件' });
          }

          let reserved = 0;
          if (maxUserStorageBytes > 0) {
            const check = await withUserLock(session.username, () => {
              const st = loadState(session.username);
              const existingSize = existsSync(file) ? statSync(file).size : 0;
              if (existingSize > 0) return { ok: true };
              const declaredHere = userOwnedHashes(st).get(hash) ?? 0;
              const delta = Math.max(0, declared - declaredHere);
              const projected = calcUserStorageBytes(st) + delta + getReserved(session.username);
              if (projected > maxUserStorageBytes) return { ok: false };
              if (delta > 0) {
                addReserved(session.username, delta);
                reserved = delta;
              }
              return { ok: true };
            });
            if (!check.ok) {
              req.resume();
              return await sendJson(res, 413, { error: '已超出当前账号存储配额上限', code: 'QUOTA_EXCEEDED' });
            }
          }

          try {
            if (existsSync(file)) {
              req.resume();
              return await sendJson(res, 200, { ok: true, existed: true });
            }
            const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
            const ws = createWriteStream(tmp);
            let streamErr = null;
            ws.on('error', (err) => {
              streamErr = err;
            });
            const hasher = createHash('sha256');
            let size = 0;
            let headBytes = Buffer.alloc(0);
            const cleanupTmp = () => {
              ws.destroy();
              try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
            };
            try {
              for await (const chunk of req) {
                if (streamErr) throw streamErr;
                size += chunk.length;
                if (size > maxPdfBytes) {
                  const err = new Error('PDF 文件超过单文件上限');
                  err.status = 413;
                  throw err;
                }
                if (headBytes.length < 5) headBytes = Buffer.concat([headBytes, chunk]).subarray(0, 5);
                hasher.update(chunk);
                if (!ws.write(chunk)) {
                  await new Promise((resolveDrain, rejectDrain) => {
                    const onDrain = () => {
                      ws.off('error', onError);
                      ws.off('close', onClose);
                      resolveDrain();
                    };
                    const onError = (err) => {
                      ws.off('drain', onDrain);
                      ws.off('close', onClose);
                      rejectDrain(err);
                    };
                    const onClose = () => {
                      ws.off('drain', onDrain);
                      ws.off('error', onError);
                      rejectDrain(streamErr || new Error('写入流意外关闭'));
                    };
                    ws.once('drain', onDrain);
                    ws.once('error', onError);
                    ws.once('close', onClose);
                  });
                }
              }
              if (streamErr) throw streamErr;
              await new Promise((resolveDone, rejectDone) => {
                ws.once('error', rejectDone);
                ws.end(() => {
                  ws.off('error', rejectDone);
                  if (streamErr) rejectDone(streamErr);
                  else resolveDone();
                });
              });
              if (headBytes.toString('ascii') !== '%PDF-') {
                cleanupTmp();
                return await sendJson(res, 400, { error: '上传文件不是有效的 PDF' });
              }
              const actual = hasher.digest('hex');
              if (actual !== hash) {
                cleanupTmp();
                return await sendJson(res, 400, { error: 'PDF 校验哈希不匹配' });
              }
              if (maxUserStorageBytes > 0) {
                const finalCheck = await withUserLock(session.username, () => {
                  if (existsSync(file)) return true;
                  const st = loadState(session.username);
                  const declaredHere = userOwnedHashes(st).get(hash) ?? 0;
                  const delta = Math.max(0, size - declaredHere);
                  const otherReserved = Math.max(0, getReserved(session.username) - reserved);
                  if (calcUserStorageBytes(st) + delta + otherReserved > maxUserStorageBytes) {
                    return false;
                  }
                  renameSync(tmp, file);
                  return true;
                });
                if (!finalCheck) {
                  cleanupTmp();
                  return await sendJson(res, 413, { error: '已超出当前账号存储配额上限', code: 'QUOTA_EXCEEDED' });
                }
                if (existsSync(tmp)) cleanupTmp();
              } else {
                renameSync(tmp, file);
              }
              return await sendJson(res, 201, { ok: true, size });
            } catch (e) {
              cleanupTmp();
              throw e;
            }
          } finally {
            releaseReserved(session.username, reserved);
          }
        }

        if (req.method === 'GET') {
          // Enforce per-user ownership: user must have an active doc referencing this hash
          const st = loadState(session.username);
          if (!userOwnedHashes(st).has(hash)) return await sendJson(res, 403, { error: '无权访问该文件' });
          if (!existsSync(file)) return await sendJson(res, 404, { error: '文件尚未上传到云端' });
          const fileStat = await stat(file);
          res.writeHead(200, {
            ...corsHeaders(),
            'Content-Type': 'application/pdf',
            'Content-Length': String(fileStat.size),
            'Cache-Control': 'private, max-age=31536000, immutable',
          });
          createReadStream(file).pipe(res);
          return;
        }
      }

      await sendJson(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e?.status ?? 500;
      if (!res.headersSent) await sendJson(res, status, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  server.setInviteCode = (next) => {
    inviteCode = String(next ?? '').trim();
  };
  server.on('close', () => {
    serverClosed = true;
    if (gcTimer) clearTimeout(gcTimer);
    clearTimeout(startupGc);
    clearInterval(periodicGc);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT) || 8788;
  const server = createSyncServer();
  server.listen(port, host, () => {
    console.log(`PaperBridge sync server listening on http://${host}:${port} (data: ${resolve(process.env.SYNC_DATA_DIR ?? './sync-data')})`);
  });
}
