'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');

test('V4 migration and account, reseller, device, catalog and API workflows', { timeout: 60_000 }, async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url, 'Set TEST_DATABASE_URL to a disposable PostgreSQL database');
  const db = new Pool({ connectionString: url });
  t.after(() => db.end());
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  await db.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    const cleanup = new Pool({ connectionString: url });
    try { await cleanup.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await cleanup.end(); }
  });
  const target = new URL(url);
  target.searchParams.set('options', '-c search_path=' + schema);
  const fixture = new Pool({ connectionString: target.href });
  t.after(() => fixture.end());

  // Existing production tables and a legacy account/media record must survive startup.
  const { passwordHash } = require('../v4');
  await fixture.query(`
    CREATE TABLE accounts(username text PRIMARY KEY,password text NOT NULL,expires timestamptz NOT NULL,enabled boolean DEFAULT true,admin boolean DEFAULT false);
    CREATE TABLE sessions(token text PRIMARY KEY,username text REFERENCES accounts ON DELETE CASCADE,expires timestamptz);
    CREATE TABLE media(id text PRIMARY KEY,data jsonb NOT NULL);
    INSERT INTO media VALUES ('legacy', '{"id":"legacy","name":"Legacy","type":"أفلام","url":"https://example.org/a.mp4"}');
  `);
  const legacy = { username: 'legacy', password: 'test_legacy_password' };
  await fixture.query("INSERT INTO accounts(username,password,expires) VALUES($1,$2,'2090-01-01')", [
    legacy.username, await passwordHash(legacy.password)
  ]);

  const admin = { username: 'admin', password: 'test_admin_password' };
  const port = process.env.TEST_PORT || '19341';
  const server = spawn(process.execPath, [require.resolve('../server')], {
    env: { ...process.env, PORT: port, DATABASE_URL: target.href, ADMIN_PASSWORD: admin.password, XTREAM_ORIGIN: '' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let errors = '';
  server.stderr.on('data', chunk => { errors += chunk; });
  t.after(() => server.kill());

  const base = 'http://127.0.0.1:' + port;
  async function request(path, { method = 'GET', body, token, status = 200 } = {}) {
    const response = await fetch(base + path, {
      method, headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      }, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + errors);
    return data;
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await fetch(base + '/health').then(r => r.ok).catch(() => false)) break;
    assert.equal(server.exitCode, null, errors);
    await delay(100);
  }
  assert.equal((await request('/health')).version, '4.0.0');
  assert.match(await fetch(base).then(r => r.text()), /id="resellerHome"/);
  await request('/api/v4/report', { status: 401 });

  const login = (body, status = 200) => request('/api/login', { method: 'POST', body, status });
  const { token } = await login(admin);
  const post = (path, body, status = 200) => request(path, { method: 'POST', token, body, status });
  const { token: legacyToken } = await login(legacy);
  assert.equal((await request('/api/catalog', { token: legacyToken }))[0].id, 'legacy');
  await request('/api/accounts', { token: legacyToken, status: 403 });
  await post('/api/v4/notes', { username: legacy.username, phone: '0500000000', notes: 'test' });
  await post('/api/accounts/manage', { username: legacy.username, action: 'renew', days: 30 });
  await post('/api/accounts/manage', { username: legacy.username, action: 'toggle' });
  await request('/api/catalog', { token: legacyToken, status: 401 });
  await post('/api/accounts/manage', { username: legacy.username, action: 'toggle' });
  await post('/api/media', { name: 'Test', type: 'أفلام', url: 'https://example.org/test.mp4' });
  assert.equal((await request('/api/catalog', { token })).length, 2);
  const batch = await post('/api/accounts/batch', { count: 2, hours: 6 });
  assert.equal(batch.length, 2);
  await login(batch[0]);
  await post('/api/accounts/manage', { username: batch[0].username, action: 'delete' });
  await login(batch[0], 401);

  await post('/api/v4/resellers', { name: 'Test Reseller' });
  const [reseller] = await request('/api/v4/resellers', { token });
  await post('/api/v4/plans', { id: 'integration', hours: 4, cost: 3 });
  await post('/api/v4/points', { id: reseller.id, delta: 3 });
  const resellerLogin = { username: 'reseller', password: 'test_reseller_password' };
  await post('/api/v4/reseller-login', { id: reseller.id, ...resellerLogin }, 201);
  const { token: resellerToken } = await login(resellerLogin);
  await request('/api/catalog', { token: resellerToken, status: 403 });
  await request('/api/v4/points', { method: 'POST', token: resellerToken, body: {}, status: 403 });
  const issue = () => fetch(base + '/api/v4/issue', {
    method: 'POST', headers: { Authorization: 'Bearer ' + resellerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ resellerId: 'cannot-override-owner', planId: 'integration', firstUse: true, deviceLimit: 1 })
  });
  const issuance = await Promise.all([issue(), issue()]);
  assert.deepEqual(issuance.map(r => r.status).sort(), [200, 400]);
  const credentials = await issuance.find(r => r.ok).json();
  const own = await request('/api/v4/reseller', { token: resellerToken });
  assert.equal(own.accounts.length, 1);
  assert.equal(own.accounts[0].activated_at, null);
  assert.equal(own.reseller.points, 0);
  assert.deepEqual(own.ledger.map(e => e.delta), [-3, 3]);
  await login(credentials, 400);
  const deviceId = randomUUID();
  const first = await login({ ...credentials, deviceId });
  assert.ok(Date.parse(first.expires) > Date.now() + 3 * 60 * 60 * 1000);
  await login({ ...credentials, deviceId: randomUUID() }, 409);
  const same = await login({ ...credentials, deviceId });
  assert.equal(same.expires, first.expires);
  await request('/api/catalog', { token: first.token, status: 401 });
  await post('/api/v4/devices', { username: credentials.username, revoke: true });
  await request('/api/catalog', { token: same.token, status: 401 });

  const key = await post('/api/v4/keys', { name: 'reporting', scope: 'reports:read' }, 201);
  assert.ok((await request('/api/v4/report', { token: key.key })).active > 0);
  await request('/api/catalog', { token: key.key, status: 403 });
  assert.equal((await request('/api/v4/keys', { token }))[0].key, undefined);
  await request('/api/v4/keys', { method: 'DELETE', body: { id: key.id }, token });
  await request('/api/v4/report', { token: key.key, status: 401 });
  await post('/api/v4/xtream', { username: 'fixture', password: 'fixture', kind: 'live' }, 503);
});
