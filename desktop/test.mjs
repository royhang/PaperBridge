import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProxyServer } from '../proxy/server.mjs';
import { createSyncServer } from '../sync/server.mjs';
import { createLanController, detectLanAddresses } from './lan-server.mjs';

test('Desktop LAN Share controller serves SPA, Sync API (with auto proxy token), and token-gated Proxy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pb-lan-test-'));
  const webDir = join(root, 'web');
  const dataDir = join(root, 'lan-sync-data');
  const configFile = join(root, 'lan-share.json');
  rmSync(webDir, { recursive: true, force: true });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>PaperBridge LAN</title>');

  const controller = createLanController({
    webDir,
    dataDir,
    configFile,
    createSyncServer,
    createProxyHandler: (token) => {
      const proxySrv = createProxyServer({
        env: { PROXY_TOKEN: token, ALLOWED_HOSTS: '*', ALLOW_ANY_GET: '1', ALLOW_PRIVATE: '0' },
      });
      const handler = (req, res) => proxySrv.emit('request', req, res);
      handler.close = () => proxySrv.close();
      return handler;
    },
  });

  try {
    assert.equal(controller.getStatus().running, false);

    // Pick a free ephemeral-like high port
    const st = await controller.configure({ enabled: true, port: 18787 });
    assert.equal(st.enabled, true);
    assert.equal(st.running, true);
    assert.equal(st.port, 18787);
    assert.equal(st.error, '');
    assert.match(st.inviteCode, /^\d{6}$/);
    const initialInvite = st.inviteCode;
    const base = st.localUrl;

    // 1. Static SPA
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /PaperBridge LAN/);

    // 2. Path traversal blocked
    const travRes = await fetch(`${base}/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(travRes.status, 403);

    // 3. Sync API health requires invite code, does NOT leak invite code publicly
    const apiHealthRes = await fetch(`${base}/api/health`);
    assert.equal(apiHealthRes.status, 200);
    const apiHealthJson = await apiHealthRes.json();
    assert.equal(apiHealthJson.ok, true);
    assert.equal(apiHealthJson.inviteRequired, true);
    assert.equal(apiHealthJson.inviteCode, undefined);

    // Register without or with wrong invite code -> 403
    const noInviteRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'stranger', password: 'password123', device: 'iPadOS' }),
    });
    assert.equal(noInviteRes.status, 403);
    await noInviteRes.text();

    const wrongInvite = initialInvite === '000000' ? '111111' : '000000';
    const badInviteRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'stranger', password: 'password123', inviteCode: wrongInvite, device: 'iPadOS' }),
    });
    assert.equal(badInviteRes.status, 403);
    await badInviteRes.text();

    // Register with valid pairing invite code -> 201 + LAN proxy token
    const regRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ipaduser', password: 'password123', inviteCode: initialInvite, device: 'iPadOS' }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    assert.equal(regJson.username, 'ipaduser');
    assert.ok(regJson.proxy?.token && regJson.proxy.token.length >= 16);

    // 4. Proxy health works, unauthenticated /proxy is rejected, loopback SSRF is blocked even WITH valid token
    const pHealth = await fetch(`${base}/health`);
    assert.equal(pHealth.status, 200);
    await pHealth.text();
    const pDenied = await fetch(`${base}/proxy?url=https://example.com`);
    assert.equal(pDenied.status, 403);
    await pDenied.text();
    const pSsrf = await fetch(`${base}/proxy?url=${encodeURIComponent('http://127.0.0.1:23129/connector/ping')}`, {
      headers: { 'x-proxy-token': regJson.proxy.token },
    });
    assert.equal(pSsrf.status, 403);
    await pSsrf.text();

    // 5. Resetting invite code invalidates old code in-place while keeping existing login working
    const resetSt = await controller.configure({ resetInviteCode: true });
    assert.match(resetSt.inviteCode, /^\d{6}$/);
    assert.notEqual(resetSt.inviteCode, initialInvite);
    const oldCodeRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'seconduser', password: 'password123', inviteCode: initialInvite }),
    });
    assert.equal(oldCodeRes.status, 403);
    await oldCodeRes.text();
    const existingLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ipaduser', password: 'password123' }),
    });
    assert.equal(existingLogin.status, 200);
    await existingLogin.text();

    // 6. Stopping cleanly releases the server
    const stopped = await controller.configure({ enabled: false });
    assert.equal(stopped.running, false);
    assert.equal(stopped.enabled, false);

    // 7. detectLanAddresses returns structured array without 169.254 link-local
    const addrs = detectLanAddresses();
    assert.ok(Array.isArray(addrs));
    for (const a of addrs) {
      assert.ok(!a.address.startsWith('169.254.'));
    }
  } finally {
    await controller.close();
    rmSync(root, { recursive: true, force: true });
  }
});
