'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { importXtream } = require('../xtream');

test('Xtream imports approved live, movie and series records and rejects redirects', async (t) => {
  process.env.XTREAM_ORIGIN = 'https://provider.example';
  t.after(() => { delete process.env.XTREAM_ORIGIN; });
  const input = { username: 'distribution', password: 'fixture_only' };
  let stored;
  const db = {
    async query(_sql, [payload]) {
      stored = JSON.parse(payload);
      return { rowCount: stored.length };
    }
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, 'https://provider.example');
    assert.equal(options.redirect, 'error');
    assert.equal(url.searchParams.get('username'), input.username);
    if (url.searchParams.get('action') === 'get_series_info') {
      assert.equal(url.searchParams.get('series_id'), '21');
      return Response.json({ episodes: { 1: [{ id: '321', container_extension: 'mp4', title: 'Fixture' }] } });
    }
    return Response.json([
      { stream_id: 123, name: 'Fixture', container_extension: 'mp4' },
      { stream_id: '../invalid', name: 'Invalid' }
    ]);
  });
  assert.deepEqual(await importXtream(db, { ...input, kind: 'live' }), { accepted: 1 });
  assert.match(stored[0].url, /\/live\/distribution\/fixture_only\/123\.m3u8$/);
  assert.deepEqual(await importXtream(db, { ...input, kind: 'movie' }), { accepted: 1 });
  assert.match(stored[0].url, /\/movie\/distribution\/fixture_only\/123\.mp4$/);
  assert.deepEqual(await importXtream(db, { ...input, kind: 'series', seriesId: '21' }), { accepted: 1 });
  assert.match(stored[0].url, /\/series\/distribution\/fixture_only\/321\.mp4$/);
  await assert.rejects(importXtream(db, { ...input, kind: 'live', username: '..' }), { status: 400 });
  fetch.mock.mockImplementationOnce(async () => { throw new TypeError('redirect'); });
  await assert.rejects(importXtream(db, { ...input, kind: 'live' }), { status: 502 });
});
