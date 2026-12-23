// db.mjs integrity regressions, against a throwaway database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpDir } from './scratch.mjs';

const dbPath = path.join(tmpDir('webscout-dbtest-'), 'test.db');
process.env.WEBSCOUT_DB_PATH = dbPath;

// A database from before the search index became contentless.
const old = new DatabaseSync(dbPath);
old.exec("CREATE VIRTUAL TABLE actions_fts USING fts5(type, error, params_text, result_text, tokenize='trigram')");
old.close();

const db = await import('./db.mjs');
after(() => { db.closeDb(); fs.rmSync(path.dirname(dbPath), { recursive: true, force: true }); });

const raw = (fn) => { const c = new DatabaseSync(dbPath); try { return fn(c); } finally { c.close(); } };
const longAgo = '2000-01-01T00:00:00.000Z';
const log = (sessionId, type, params, result) => db.logAction({ sessionId, type, params, result, ok: true, error: null, startedAt: longAgo, endedAt: longAgo });
const session = db.startSession({ goal: 'audit' }).id;

test('array rows survive a snapshot round trip', () => {
  const shared = 'x'.repeat(200);
  const rows = [[shared, 1], [shared, 2], [shared, 3], [shared, 4]];
  const snap = db.saveSnapshot({ sessionId: session, stores: { s: { rows, keyPath: null } } });
  assert.deepEqual(db.getSnapshot(snap.id).stores.s.rows, rows);
});

test('one refused capture entry does not drop the rest of its batch', () => {
  const good = { level: 'error', message: 'kept', at: longAgo };
  assert.partialDeepStrictEqual(db.insertConsoleEntries(session, 'default', [good, { level: 'info', message: 'refused', at: longAgo }, null]), { inserted: 1, skipped: 2 });
  assert.deepEqual(db.listConsoleEntries(session).map((e) => e.message), ['kept']);
  assert.equal(raw((c) => c.prepare("SELECT COUNT(*) AS n FROM text_blobs WHERE text = 'refused'").get().n), 0);
});

test('search index is rebuilt contentless and still matches', () => {
  log(session, 'dom.click', { selector: '#needle-button' }, { ok: true });
  assert.match(raw((c) => c.prepare("SELECT sql FROM sqlite_master WHERE name = 'actions_fts'").get().sql), /contentless_delete/);
  assert.equal(db.searchActions('needle-button').length, 1);
});

test('running token total follows logging, delivery and another writer', () => {
  const fresh = () => Math.round(db.getActionCostReport(session).byType.reduce((n, t) => n + t.deliveredBytes + t.paramsBytes, 0) / db.CHARS_PER_TOKEN_ESTIMATE);
  db.getSessionTokensSoFar(session);
  const id = log(session, 'idb.dump', { store: 's' }, { rows: 'y'.repeat(4000) });
  assert.equal(db.getSessionTokensSoFar(session), fresh());
  db.setActionDelivered(id, 8);
  assert.equal(db.getSessionTokensSoFar(session), fresh());
  raw((c) => c.prepare('UPDATE actions SET delivered_bytes = 40000 WHERE id = ?').run(id));
  assert.equal(db.getSessionTokensSoFar(session), fresh());
});

test('session meta can be read from a given id', () => {
  const all = db.listSessionActionMeta(session);
  assert.deepEqual(db.listSessionActionMeta(session, { afterId: all[0].id }).map((r) => r.id), all.slice(1).map((r) => r.id));
});

test('capture retention keeps golden and still-referenced snapshots', () => {
  db.endSession(session);
  const active = db.startSession({ goal: 'newer' }).id;
  const rows = (n) => ({ s: { rows: [{ id: n, text: `row-${n}` }] } });
  const golden = db.saveSnapshot({ sessionId: session, stores: rows(1), goldenName: 'base' });
  const doomed = db.saveSnapshot({ sessionId: session, stores: rows(2) });
  const baseline = db.saveSnapshot({ sessionId: session, stores: rows(3) });
  const later = db.saveSnapshot({ sessionId: active, stores: rows(4) });
  db.saveDiff({ sessionId: active, fromId: baseline.id, toId: later.id, summary: {}, diff: {} });
  raw((c) => c.prepare('UPDATE state_snapshots SET taken_at = ? WHERE session_id = ?').run(longAgo, session));

  const dry = db.pruneOldCaptures({ days: 30 });
  assert.equal(db.getSnapshot(doomed.id).stores.s.rows.length, 1);
  const done = db.pruneOldCaptures({ days: 30, dryRun: false });
  assert.equal(done.snapshots, dry.snapshots);
  assert.equal(done.consoleEntries, 1);
  assert.throws(() => db.getSnapshot(doomed.id), /no such snapshot/);
  assert.deepEqual(db.getSnapshot(golden.id).stores.s.rows, rows(1).s.rows);
  assert.deepEqual(db.getSnapshot(baseline.id).stores.s.rows, rows(3).s.rows);
  assert.deepEqual(db.listConsoleEntries(session), []);
  assert.equal(raw((c) => c.prepare("SELECT COUNT(*) AS n FROM snapshot_rows WHERE json LIKE '%row-2%'").get().n), 0);
  assert.ok(db.vacuumDatabase().bytesAfter > 0);
  assert.throws(() => db.pruneOldCaptures({ days: 1 }), />= 30/);
});

test('failed network and console queries run', () => {
  db.listFailedNetEntries();
  db.listFailedConsoleEntries();
});
