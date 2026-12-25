import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createSyncServer, gcOrphanBlobs, gcOrphanBlobsAsync } from './server.mjs';

async function start(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-sync-test-'));
  const server = createSyncServer({ dataDir: dir, env });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    dir,
    close: async () => {
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('auth register/login, LWW + tombstone merge, encrypted settings, and per-user PDF blob isolation', async () => {
  const srv = await start({ INVITE_CODE: 'secret42', PROXY_TOKEN: 'ptok-xyz' });
  try {
    // Health
    const health = await (await fetch(`${srv.base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.inviteRequired, true);

    // Bad invite rejected
    const badReg = await fetch(`${srv.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'password123', inviteCode: 'wrong' }),
    });
    assert.equal(badReg.status, 403);

    // Register alice & bob
    const regA = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'password123', inviteCode: 'secret42', device: 'win' }),
      })
    ).json();
    assert.ok(regA.token);
    assert.equal(regA.proxy?.token, 'ptok-xyz');

    const regB = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'password456', inviteCode: 'secret42', device: 'web' }),
      })
    ).json();
    assert.ok(regB.token);

    // Device 1 pushes a doc + note + encrypted settings
    const pdfBytes = Buffer.from('%PDF-1.4\n%test-pdf-payload\n%%EOF');
    const hash = createHash('sha256').update(pdfBytes).digest('hex');

    const m1 = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docs: { d1: { id: 'd1', title: 'Attention', hasPdf: true, hash, addedAt: 100, updatedAt: 100 } },
          notes: { n1: { id: 'n1', docId: 'd1', quote: 'hello', createdAt: 100 } },
          settings: { updatedAt: 100, encrypted: 'cipher-v1' },
          deleted: {},
        }),
      })
    ).json();
    assert.deepEqual(m1.missingBlobs, [hash]);
    assert.equal(m1.state.docs.d1.title, 'Attention');

    // Upload PDF blob (wrong hash rejected, right hash accepted)
    const badPut = await fetch(`${srv.base}/api/blobs/${hash}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/pdf' },
      body: Buffer.from('%PDF-wrong'),
    });
    assert.equal(badPut.status, 400);

    const goodPut = await fetch(`${srv.base}/api/blobs/${hash}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/pdf' },
      body: pdfBytes,
    });
    assert.equal(goodPut.status, 201);

    // Bob cannot download Alice's PDF blob
    const bobGet = await fetch(`${srv.base}/api/blobs/${hash}`, {
      headers: { Authorization: `Bearer ${regB.token}` },
    });
    assert.equal(bobGet.status, 403);

    // Alice's second device logs in, merges newer edit + deletes note n1
    const loginA2 = await (
      await fetch(`${srv.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'password123', device: 'mac' }),
      })
    ).json();
    assert.ok(loginA2.token);

    const m2 = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginA2.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docs: { d1: { id: 'd1', title: 'Attention Is All You Need', hasPdf: true, hash, addedAt: 100, updatedAt: 200 } },
          notes: {},
          settings: { updatedAt: 50, encrypted: 'older-cipher' },
          deleted: { notes: { n1: 150 } },
        }),
      })
    ).json();
    assert.deepEqual(m2.missingBlobs, []);
    assert.equal(m2.state.docs.d1.title, 'Attention Is All You Need');
    assert.equal(m2.state.notes.n1, undefined); // tombstone won
    assert.equal(m2.state.settings.encrypted, 'cipher-v1'); // newer v1 kept

    // Alice downloads the PDF blob cleanly
    const getPdf = await fetch(`${srv.base}/api/blobs/${hash}`, {
      headers: { Authorization: `Bearer ${loginA2.token}` },
    });
    assert.equal(getPdf.status, 200);
    assert.deepEqual(Buffer.from(await getPdf.arrayBuffer()), pdfBytes);

    // Connector endpoints: save CNKI paper with PDF + list collections
    const connSave = await (
      await fetch(`${srv.base}/api/connector/save`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginA2.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: { title: '知网测试论文标题很长用于去重', authors: [{ family: '李', given: '锋' }], venue: '情报理论与实践', year: 2024, type: 'article' },
          tags: ['知网', 'ChatGPT'],
          collectionId: 'col-ai',
          pdfBase64: pdfBytes.toString('base64'),
          pdfFileName: '知网测试论文_李锋.pdf',
        }),
      })
    ).json();
    assert.equal(connSave.ok, true);
    assert.equal(connSave.hasPdf, true);

    const connCols = await (
      await fetch(`${srv.base}/api/connector/collections`, {
        headers: { Authorization: `Bearer ${loginA2.token}` },
      })
    ).json();
    assert.equal(connCols.username, 'alice');
    assert.ok(Array.isArray(connCols.collections));

    // Incremental delta sync & gzip upload/download
    const fullSnap = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ docs: {}, deleted: {} }),
      })
    ).json();
    const baseRev = fullSnap.revision;
    assert.equal(fullSnap.mode, 'full');

    // Unchanged delta poll returns tiny unchanged response without bumping revision
    const idlePoll = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRevision: baseRev, delta: true, docs: {}, deleted: {} }),
      })
    ).json();
    assert.equal(idlePoll.mode, 'unchanged');
    assert.equal(idlePoll.revision, baseRev);
    assert.equal(idlePoll.state, undefined);

    // Device 2 pushes ONE gzip-compressed ink stroke via delta; Device 1 pulls ONLY that stroke (not existing docs/translations)
    const gzipPayload = gzipSync(
      Buffer.from(
        JSON.stringify({
          baseRevision: baseRev,
          delta: true,
          inks: { ink1: { id: 'ink1', docId: 'd1', pageIndex: 0, layer: 'translated', kind: 'pen', color: '#e11d48', width: 2, points: [[0.1, 0.2, 0.5]], createdAt: 500 } },
          deleted: {},
        }),
      ),
    );
    const d2Push = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginA2.token}`, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
        body: gzipPayload,
      })
    ).json();
    assert.equal(d2Push.mode, 'delta');
    assert.equal(d2Push.revision, baseRev + 1);
    assert.ok(d2Push.state.inks.ink1);
    assert.equal(Object.keys(d2Push.state.docs).length, 0);

    const d1Pull = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRevision: baseRev, delta: true, docs: {}, deleted: {} }),
      })
    ).json();
    assert.equal(d1Pull.mode, 'delta');
    assert.equal(d1Pull.revision, baseRev + 1);
    assert.equal(d1Pull.state.inks.ink1.layer, 'translated');
    assert.equal(Object.keys(d1Pull.state.docs).length, 0);
  } finally {
    await srv.close();
  }
});

test('orphan PDF blob GC preserves shared blobs and deletes unreferenced blobs after permanent deletion', async () => {
  const srv = await start({ BLOB_GC_GRACE_MS: '0', BLOB_GC_DELAY_MS: '20' });
  try {
    const regA = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'usera', password: 'password123' }),
      })
    ).json();
    const regB = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'userb', password: 'password123' }),
      })
    ).json();

    const pdfBytes = Buffer.from('%PDF-1.4\n%shared-blob-for-gc\n%%EOF');
    const hash = createHash('sha256').update(pdfBytes).digest('hex');

    // Both userA and userB reference the same deduplicated PDF hash
    for (const tok of [regA.token, regB.token]) {
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ docs: { d1: { id: 'd1', title: 'Shared', hasPdf: true, hash, addedAt: 100, updatedAt: 100 } }, deleted: {} }),
      });
    }
    const putRes = await fetch(`${srv.base}/api/blobs/${hash}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/pdf' },
      body: pdfBytes,
    });
    assert.equal(putRes.status, 201);

    // UserA permanently deletes d1 -> blob MUST stay because userB still references it
    await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ docs: {}, deleted: { docs: { d1: 200 } } }),
    });
    await new Promise((r) => setTimeout(r, 60));
    const headStillThere = await fetch(`${srv.base}/api/blobs/${hash}`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${regB.token}` },
    });
    assert.equal(headStillThere.status, 200);

    // UserB also permanently deletes d1 -> blob becomes an orphan and auto-GC removes it
    await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ docs: {}, deleted: { docs: { d1: 300 } } }),
    });
    await new Promise((r) => setTimeout(r, 80));
    const headGone = await fetch(`${srv.base}/api/blobs/${hash}`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${regB.token}` },
    });
    assert.equal(headGone.status, 404);
    assert.equal(existsSync(join(srv.dir, 'blobs', hash)), false);
    assert.equal(typeof gcOrphanBlobs, 'function');
  } finally {
    await srv.close();
  }
});

test('auth rate limiting, cross-user blob HEAD/PUT isolation, equal-ts delete-wins, and per-user quota', async () => {
  const srv = await start({ MAX_USER_STORAGE_MB: '0.001' }); // ~1048 bytes quota
  try {
    // 1. Concurrent registrations succeed without losing users under users.json lock
    const regs = await Promise.all(
      ['qalpha', 'qbeta', 'qgamma'].map((username) =>
        fetch(`${srv.base}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'password123' }),
        }).then((r) => r.json()),
      ),
    );
    const [alpha, beta] = regs;
    assert.ok(alpha.token && beta.token && regs[2].token);

    // 2. PUT unreferenced blob rejected with 403; cross-user HEAD returns 404 (no existence oracle)
    const smallPdf = Buffer.from(`%PDF-1.4\n${'x'.repeat(200)}\n%%EOF`);
    const smallHash = createHash('sha256').update(smallPdf).digest('hex');

    const unauthPut = await fetch(`${srv.base}/api/blobs/${smallHash}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/pdf' },
      body: smallPdf,
    });
    assert.equal(unauthPut.status, 403);

    // Alpha registers doc then uploads within quota
    await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docs: { d1: { id: 'd1', title: 'Small', hasPdf: true, hash: smallHash, size: smallPdf.length, addedAt: 100, updatedAt: 100 } },
        deleted: {},
      }),
    });
    const okPut = await fetch(`${srv.base}/api/blobs/${smallHash}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/pdf' },
      body: smallPdf,
    });
    assert.equal(okPut.status, 201);

    // Beta HEAD on alpha's blob returns 404 (isolated)
    const betaHead = await fetch(`${srv.base}/api/blobs/${smallHash}`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${beta.token}` },
    });
    assert.equal(betaHead.status, 404);

    // /api/auth/me exposes storage usage & quota
    const me = await (await fetch(`${srv.base}/api/auth/me`, { headers: { Authorization: `Bearer ${alpha.token}` } })).json();
    assert.equal(me.storage.usedBytes, smallPdf.length);
    assert.ok(me.storage.quotaBytes > 0);

    // 3. Oversized PDF rejected by per-user quota on connector/save and merge
    const bigPdf = Buffer.from(`%PDF-1.4\n${'y'.repeat(1200)}\n%%EOF`);
    const bigHash = createHash('sha256').update(bigPdf).digest('hex');

    const connQuota = await fetch(`${srv.base}/api/connector/save`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta: { title: 'Too Big' }, pdfBase64: bigPdf.toString('base64') }),
    });
    assert.equal(connQuota.status, 413);
    assert.equal((await connQuota.json()).code, 'QUOTA_EXCEEDED');

    const mergeQuota = await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docs: { d2: { id: 'd2', title: 'Big', hasPdf: true, hash: bigHash, size: bigPdf.length, addedAt: 150, updatedAt: 150 } },
        deleted: {},
      }),
    });
    assert.equal(mergeQuota.status, 413);
    assert.equal((await mergeQuota.json()).code, 'QUOTA_EXCEEDED');

    // 4. Equal-timestamp tombstone deterministically beats resurrection
    await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ docs: {}, deleted: { docs: { d1: 100 } } }),
    });
    const afterDel = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${alpha.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docs: { d1: { id: 'd1', title: 'Small', hasPdf: true, hash: smallHash, size: smallPdf.length, addedAt: 100, updatedAt: 100 } },
          deleted: {},
        }),
      })
    ).json();
    assert.equal(afterDel.state.docs.d1, undefined);

    // 5. Login rate limit triggers 429 + Retry-After after 10 attempts for same username
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${srv.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'qalpha', password: 'wrong-password' }),
      });
      if (r.status === 429) {
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true);
  } finally {
    await srv.close();
  }
});

test('ALLOW_REGISTER=0 blocks new signups while keeping health check accurate', async () => {
  const srv = await start({ ALLOW_REGISTER: '0' });
  try {
    const h = await (await fetch(`${srv.base}/api/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.allowRegister, false);

    const reg = await fetch(`${srv.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'stranger', password: 'password123' }),
    });
    assert.equal(reg.status, 403);
  } finally {
    await srv.close();
  }
});

test('in-memory state & auth cache stays consistent across writes and external disk updates', async () => {
  const srv = await start();
  try {
    const reg = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'cacheuser', password: 'password123' }),
      })
    ).json();
    assert.ok(reg.token);

    // Populate state via merge (cached in memory)
    const m1 = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ docs: { d1: { id: 'd1', title: 'Initial', updatedAt: 100 } } }),
      })
    ).json();
    assert.equal(m1.revision, 1);

    // Read via /api/auth/me (served from memory cache)
    const me1 = await (await fetch(`${srv.base}/api/auth/me`, { headers: { Authorization: `Bearer ${reg.token}` } })).json();
    assert.equal(me1.stats.docs, 1);

    // Simulate an external atomic rewrite of the user's state file on disk
    const stateFile = join(srv.dir, 'users', 'cacheuser.json');
    const st = JSON.parse(readFileSync(stateFile, 'utf8'));
    st.docs.d2 = { id: 'd2', title: 'External', updatedAt: 200 };
    st.revision = 2;
    const tmp = `${stateFile}.ext.tmp`;
    writeFileSync(tmp, JSON.stringify(st));
    renameSync(tmp, stateFile);

    // Server must detect inode/size change and reflect external write immediately
    const me2 = await (await fetch(`${srv.base}/api/auth/me`, { headers: { Authorization: `Bearer ${reg.token}` } })).json();
    assert.equal(me2.revision, 2);
    assert.equal(me2.stats.docs, 2);

    // Logout removes token from in-memory tokenIndex immediately
    const out = await fetch(`${srv.base}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.token}` },
    });
    assert.equal(out.status, 200);
    const afterLogout = await fetch(`${srv.base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${reg.token}` },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await srv.close();
  }
});

test('LWW uses updatedAt for notes/glossary and preserves concurrent comment conflict copies', async () => {
  const srv = await start();
  try {
    const reg = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'editor', password: 'password123' }),
      })
    ).json();

    // Base note + glossary entry created at t=100
    const m1 = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notes: { n1: { id: 'n1', docId: 'd1', pageIndex: 0, rects: [], quote: 'q', color: 'yellow', comment: 'initial', createdAt: 100, updatedAt: 100 } },
          glossary: { g1: { id: 'g1', source: 'VLM', target: '视觉模型', scope: 'global', createdAt: 100, updatedAt: 100 } },
        }),
      })
    ).json();
    const baseRev = m1.revision;

    // Device A updates note comment and glossary target at t=200 (keep same createdAt=100)
    const m2 = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseRevision: baseRev,
          delta: true,
          notes: { n1: { id: 'n1', docId: 'd1', pageIndex: 0, rects: [], quote: 'q', color: 'yellow', comment: 'Device A comment', createdAt: 100, updatedAt: 200 } },
          glossary: { g1: { id: 'g1', source: 'VLM', target: '视觉语言模型', scope: 'global', createdAt: 100, updatedAt: 200 } },
        }),
      })
    ).json();
    assert.equal(m2.state.notes.n1.comment, 'Device A comment');
    assert.equal(m2.state.glossary.g1.target, '视觉语言模型');

    // Device B (stale baseRev) concurrently edits the SAME note with a different comment -> conflict copy preserved!
    const m3 = await (
      await fetch(`${srv.base}/api/sync/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseRevision: baseRev,
          delta: true,
          notes: { n1: { id: 'n1', docId: 'd1', pageIndex: 0, rects: [], quote: 'q', color: 'yellow', comment: 'Device B offline comment', createdAt: 100, updatedAt: 180 } },
        }),
      })
    ).json();
    assert.equal(m3.state.notes.n1.comment, 'Device A comment');
    const conflictKey = Object.keys(m3.state.notes).find((k) => k.startsWith('n1-conflict-'));
    assert.ok(conflictKey, 'conflict copy note should be created');
    assert.match(m3.state.notes[conflictKey].comment, /Device B offline comment/);
  } finally {
    await srv.close();
  }
});

test('merge enforces quota on existing-hash size growth and async GC aborts on refVersion change', async () => {
  const srv = await start({ MAX_USER_STORAGE_MB: '0.001' }); // ~1048 bytes quota
  try {
    const reg = await (
      await fetch(`${srv.base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'qgrowth', password: 'password123' }),
      })
    ).json();
    const pdf = Buffer.from(`%PDF-1.4\n${'a'.repeat(280)}\n%%EOF`);
    const h = createHash('sha256').update(pdf).digest('hex');
    const okMerge = await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docs: { d1: { id: 'd1', title: 'Small', hasPdf: true, hash: h, size: pdf.length, addedAt: 10, updatedAt: 10 } },
        deleted: {},
      }),
    });
    assert.equal(okMerge.status, 200);
    const putOk = await fetch(`${srv.base}/api/blobs/${h}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    assert.equal(putOk.status, 201);

    // Growing declared size of existing on-disk hash beyond quota must return 413 QUOTA_EXCEEDED
    const growMerge = await fetch(`${srv.base}/api/sync/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docs: { d1: { id: 'd1', title: 'Grown', hasPdf: true, hash: h, size: 2048, addedAt: 10, updatedAt: 20 } },
        deleted: {},
      }),
    });
    assert.equal(growMerge.status, 413);
    assert.equal((await growMerge.json()).code, 'QUOTA_EXCEEDED');

    // GC must abort and leave orphan file untouched when refVersion changes before deletion
    const orphanHash = 'c'.repeat(64);
    const orphanFile = join(srv.dir, 'blobs', orphanHash);
    writeFileSync(orphanFile, '%PDF-1.4\n%%EOF');
    let ver = 0;
    const gcRes = await gcOrphanBlobsAsync(srv.dir, {
      graceMs: 0,
      getRefVersion: () => ver++,
    });
    assert.equal(gcRes.aborted, true);
    assert.equal(gcRes.removed, 0);
    assert.equal(existsSync(orphanFile), true);
  } finally {
    await srv.close();
  }
});
