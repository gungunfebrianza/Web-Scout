// Relay integrity regressions, over a real ephemeral relay with a fake in-page agent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { startTestRelay, connectFakeAgent } from './test-relay.mjs';

// The fake agent would steal a real tab's connection on a live relay.
const relay = await startTestRelay({ env: { WEBSCOUT_ALLOWED_ORIGINS: 'http://myapp.test:3000' } });
const skip = relay.live;
let agent;
let dumps = 0;
let datedFormat = 0; // 0 = an agent from before the tagging
const snapshotCalls = [];
const rows = [{ id: 1, kind: 'keep' }, { id: 2, kind: 'seed' }];

async function api(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${relay.port}${path}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  });
  return (await res.json());
}

// The status line a WebSocket upgrade with this Origin gets (no Origin header when undefined).
const upgradeStatus = (origin) => new Promise((resolve, reject) => {
  const socket = net.connect(relay.port, '127.0.0.1', () => {
    socket.write(`GET /agent?name=probe HTTP/1.1\r\nHost: 127.0.0.1:${relay.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${origin ? `Origin: ${origin}\r\n` : ''}\r\n`);
  });
  socket.once('data', (d) => { socket.destroy(); resolve(Number(String(d).split(' ')[1])); });
  socket.once('error', reject);
});

before(async () => {
  if (skip) return;
  agent = await connectFakeAgent(relay.port, {
    'idb.dump': () => { dumps += 1; return { rows: [{ n: dumps }] }; },
    eval: () => { throw new Error('threw after writing'); },
    'idb.snapshot': ({ where, stores }) => {
      snapshotCalls.push(where);
      if (stores?.[0] === 'dated') {
        const at = '2026-01-01T00:00:00.000Z';
        return { stores: { dated: datedFormat ? { keyPath: 'at', format: datedFormat, rows: [{ at: { __webscoutType: 'Date', v: at } }] } : { keyPath: 'at', rows: [{ at }] } } };
      }
      return { stores: { items: { keyPath: 'id', rows: rows.filter((r) => !where || r.kind === where.items?.kind) } } };
    },
  });
  await api('POST', '/sessions', { goal: 'audit regressions' });
});
after(async () => { agent?.close(); await relay.stop(); });

test('only loopback, listed and Origin-less clients can attach as the agent', { skip }, async () => {
  assert.equal(await upgradeStatus('https://evil.example'), 403);
  assert.equal(await upgradeStatus('null'), 403);
  assert.equal(await upgradeStatus('http://localhost.evil.example'), 403);
  assert.equal(await upgradeStatus('http://app.localhost:5173'), 101);
  assert.equal(await upgradeStatus('http://myapp.test:3000'), 101);
  assert.equal(await upgradeStatus(undefined), 101);
});

test('a mutation that fails still invalidates cached reads', { skip }, async () => {
  const dump = () => api('POST', '/command', { type: 'idb.dump', params: { store: 'items' } });
  await dump();
  await dump();
  assert.equal(dumps, 1, 'second read is served from cache');
  assert.equal((await api('POST', '/command', { type: 'eval', params: { code: '1' } })).ok, false);
  await dump();
  assert.equal(dumps, 2);
});

test('cleanup since a filtered snapshot keeps the filter', { skip }, async () => {
  const where = { items: { kind: 'seed' } };
  const base = await api('POST', '/state/snapshot', { stores: ['items'], where });
  assert.ok(base.ok, base.error);
  const session = await api('GET', '/sessions/current');
  const sessionId = session.ok ? session.result.id : 1;
  const plan = await api('POST', `/sessions/${sessionId}/cleanup`, { sinceSnapshotId: base.result.id });
  assert.ok(plan.ok, plan.error);
  assert.deepEqual(snapshotCalls.at(-1), where);
  assert.deepEqual(plan.result.pendingDeletes, []);
});

test('a command that ran is not reported failed when logging it fails', { skip }, async () => {
  const c = new DatabaseSync(relay.env.WEBSCOUT_DB_PATH);
  try {
    c.exec("CREATE TRIGGER refuse_log BEFORE INSERT ON actions WHEN NEW.type = 'dom.click' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const out = await api('POST', '/command', { type: 'dom.click', params: { selector: '#a' } });
    assert.equal(out.ok, true, out.error);
    c.exec('DROP TRIGGER refuse_log');
  } finally { c.close(); }
});

test('cleanup refuses a baseline taken before values were tagged', { skip }, async () => {
  const base = await api('POST', '/state/snapshot', { stores: ['dated'] });
  assert.ok(base.ok, base.error);
  datedFormat = 2;
  const session = await api('GET', '/sessions/current');
  const plan = await api('POST', `/sessions/${session.ok ? session.result.id : 1}/cleanup`, { sinceSnapshotId: base.result.id, confirm: true });
  assert.equal(plan.ok, false);
  assert.match(plan.error, /take a new baseline/i);
});

test('analytics still answers over the windowed cache', { skip }, async () => {
  assert.ok((await api('GET', '/analytics')).ok);
});
