// inject.js data paths in a real headless browser: snapshot -> restore round-trips every value type,
// batch writes report truthfully, patch never forks a row, and body/console capture stays bounded
// without holding the page up. Skips itself when no Chromium/Edge binary is found.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestRelay, freePort } from './test-relay.mjs';
import { browserSkip, findBrowser, launchBrowser, sleep } from './browser-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const browserPath = findBrowser();
const skip = process.env.WEBSCOUT_TEST_LIVE === '1' ? 'skipped under WEBSCOUT_TEST_LIVE=1 (this test drives its own tab)' : browserSkip();

let relay;
let pageServer;
let page;
let BASE;
const openStreams = new Set();

const api = async (method, route, body) => (await fetch(`${BASE}${route}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })).json();
const command = (type, params) => api('POST', '/command', { type, params });

// Runs `body` with `db` open, in the page.
const inDb = (body) => page.evaluate(`new Promise((resolve, reject) => {
  const req = indexedDB.open('datatest', 1);
  req.onupgradeneeded = () => {
    const d = req.result;
    d.createObjectStore('typed', { keyPath: 'id' });
    d.createObjectStore('loose', { autoIncrement: true });
    d.createObjectStore('uniq', { keyPath: 'id' }).createIndex('name', 'name', { unique: true });
  };
  req.onerror = () => reject(req.error);
  req.onsuccess = async () => { const db = req.result; try { resolve(await (${body})(db)); } catch (e) { reject(e); } finally { db.close(); } };
})`);
const getAll = `(db, store) => new Promise((res) => { const q = db.transaction(store).objectStore(store).getAll(); q.onsuccess = () => res(q.result); })`;

before(async () => {
  if (skip) return;
  relay = await startTestRelay();
  BASE = `http://127.0.0.1:${relay.port}`;
  const inject = fs.readFileSync(path.join(__dirname, 'inject.js'));
  pageServer = http.createServer((req, res) => {
    if (req.url.startsWith('/inject.js')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(inject); return; }
    // A big error body that never ends: the capture cancels its clone, the app's copy stays open.
    if (req.url.startsWith('/endless')) { openStreams.add(res); res.writeHead(500, { 'Content-Type': 'text/plain' }); res.write('e'.repeat(20000)); return; }
    if (req.url.startsWith('/slow-error')) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.write('half '); setTimeout(() => res.end('done'), 600); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>data</title><script src="/inject.js"></script>');
  });
  const port = await freePort();
  await new Promise((resolve) => pageServer.listen(port, '127.0.0.1', resolve));
  page = await launchBrowser(browserPath);
  await page.navigate(`http://127.0.0.1:${port}/?webscout=1&webscout_port=${relay.port}&webscout_db=datatest`);
  for (let i = 0; i < 100; i += 1) {
    if ((await api('GET', '/health')).result.agents_connected?.includes('default')) break;
    await sleep(100);
  }
  await api('POST', '/sessions', { goal: 'inject-data.test.mjs', context: 'automated' });
  await inDb(`() => true`);
});

after(async () => {
  for (const r of openStreams) r.destroy();
  await page?.close();
  await new Promise((resolve) => (pageServer ? pageServer.close(resolve) : resolve()));
  await relay?.stop();
});

test('snapshot -> restore brings back Date, Map, Set, binary, Blob, NaN, BigInt and undefined', { skip }, async () => {
  await inDb(`(db) => new Promise((res) => { const tx = db.transaction('typed', 'readwrite'); tx.objectStore('typed').put({
    id: 1, at: new Date(5000), m: new Map([[1, new Set([new Date(0)])]]), bytes: new Uint8Array([1, 2, 3]), floats: new Float32Array([1.5]),
    blob: new Blob(['hi'], { type: 'text/plain' }), nan: NaN, big: 7n, gone: undefined, re: /a/g, __webscoutType: 'a real field', plain: [1, { a: 'b' }] }); tx.oncomplete = () => res(true); })`);
  const snap = (await api('POST', '/state/snapshot', { stores: ['typed'] })).result;
  await inDb(`(db) => new Promise((res) => { const tx = db.transaction('typed', 'readwrite'); tx.objectStore('typed').clear(); tx.oncomplete = () => res(true); })`);
  const out = await api('POST', '/state/restore', { snapshotId: snap.id });
  assert.deepEqual(out.result.failed, []);
  const got = await inDb(`async (db) => { const [r] = await (${getAll})(db, 'typed'); return {
    at: r.at instanceof Date && r.at.getTime(), map: r.m instanceof Map && [...r.m.get(1)][0].getTime(), bytes: r.bytes instanceof Uint8Array && [...r.bytes], floats: r.floats instanceof Float32Array && r.floats[0],
    blob: r.blob instanceof Blob && await r.blob.text(), nan: Number.isNaN(r.nan), big: typeof r.big, gone: 'gone' in r && r.gone === undefined, re: String(r.re), field: r.__webscoutType, plain: JSON.stringify(r.plain) }; }`);
  assert.deepEqual(got, { at: 5000, map: 0, bytes: [1, 2, 3], floats: 1.5, blob: 'hi', nan: true, big: 'bigint', gone: true, re: '/a/g', field: 'a real field', plain: '[1,{"a":"b"}]' });
});

test('restoring an out-of-line autoIncrement store overwrites its rows instead of duplicating them', { skip }, async () => {
  await inDb(`(db) => new Promise((res) => { const tx = db.transaction('loose', 'readwrite'); const os = tx.objectStore('loose'); os.put({ n: 'one' }); os.put(['two']); tx.oncomplete = () => res(true); })`);
  const snap = (await api('POST', '/state/snapshot', { stores: ['loose'] })).result;
  const out = await api('POST', '/state/restore', { snapshotId: snap.id });
  assert.deepEqual(out.result.failed, []);
  assert.deepEqual(await inDb(`(db) => (${getAll})(db, 'loose')`), [{ n: 'one' }, ['two']]);
});

test('putMany with one constraint violation reports that row and commits the rest', { skip }, async () => {
  const out = await command('idb.putMany', { store: 'uniq', rows: [{ id: 1, name: 'a' }, { id: 2, name: 'a' }, { id: 3, name: 'c' }] });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.result.putCount, 2);
  assert.deepEqual(out.result.failed.map((f) => f.index), [1]);
  assert.deepEqual((await inDb(`(db) => (${getAll})(db, 'uniq')`)).map((r) => r.id), [1, 3]);
});

test('patch refuses to change the key instead of inserting a second row', { skip }, async () => {
  const out = await command('idb.patch', { store: 'uniq', key: 1, patch: { id: 9 } });
  assert.equal(out.ok, false);
  assert.match(out.error, /cannot change the key/);
  assert.deepEqual((await inDb(`(db) => (${getAll})(db, 'uniq')`)).map((r) => r.id), [1, 3]);
});

test('fetch of a large, unfinished error body still resolves', { skip }, async () => {
  const status = await page.evaluate(`Promise.race([fetch('/endless').then((r) => r.status), new Promise((r) => setTimeout(() => r('hung'), 2000))])`);
  assert.equal(status, 500);
});

test('a net read right after a fetch waits for the body still being captured', { skip }, async () => {
  await page.evaluate(`fetch('/slow-error').then(() => true)`);
  const { entries } = (await command('net.log', {})).result;
  assert.equal(entries.at(-1).bodyPreview, 'half done');
});

test('console capture bounds what it keeps of a huge value', { skip }, async () => {
  await page.evaluate(`console.error({ list: new Array(100000).fill('abcdefgh'), tail: 1 }); console.error({ small: [1, undefined, null] }); true`);
  const entries = (await command('console.log', {})).result.entries;
  const [huge, small] = entries.slice(-2);
  assert.ok(huge.message.length < 8300, `kept ${huge.message.length} chars`);
  assert.match(huge.message, /^\{"list":\["abcdefgh",.*\.\.\.\(truncated\)$/);
  assert.equal(small.message, '{"small":[1,null,null]}');
});
