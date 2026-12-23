// Web-scout persistence - node:sqlite wrapper (no npm dependency, matches
// this repo's zero-dependency tooling convention). Single source of truth
// for sessions/actions/state snapshots/diffs/Q&A - everything the relay
// records survives a relay restart or a tab reload, closing the "lost on
// restart" gap this tool's own README previously named.
//
// WAL mode is not needed for in-process correctness (DatabaseSync is
// synchronous/single-threaded, so there is no genuine concurrent-writer
// race inside this one Node process) - it's set anyway so an external
// SQLite viewer can safely read webscout.db while the relay is running,
// mirroring backend/database.py's own convention for the same reason.

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { frictionKeyFor, PAGE_TYPES } from './friction.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// WEBSCOUT_DB_PATH overrides the default location - lets a real deployment
// relocate the DB, and lets db.mjs.test.mjs point at a throwaway file
// instead of the real webscout.db (must be set before this module is
// imported, since the DB opens at module-evaluation time below).
const DB_PATH = process.env.WEBSCOUT_DB_PATH || path.join(__dirname, 'webscout.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA temp_store = MEMORY');
db.exec('PRAGMA cache_size = -16000');
db.exec('PRAGMA mmap_size = 67108864');

let inTxDepth = 0;
function withImmediateTx(fn) {
  if (inTxDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  inTxDepth += 1;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
    throw err;
  } finally {
    inTxDepth -= 1;
  }
}

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  goal        TEXT NOT NULL,
  context     TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  started_at  TEXT NOT NULL,
  ended_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_active
  ON sessions(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS actions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES sessions(id),
  type         TEXT NOT NULL,
  params_json  TEXT,
  result_json  TEXT,
  ok           INTEGER NOT NULL CHECK (ok IN (0,1)),
  error        TEXT,
  started_at   TEXT NOT NULL,
  ended_at     TEXT NOT NULL,
  duration_ms  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_session ON actions(session_id, id);

CREATE TABLE IF NOT EXISTS state_snapshots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES sessions(id),
  action_id    INTEGER REFERENCES actions(id),
  taken_at     TEXT NOT NULL,
  counts_json  TEXT NOT NULL,
  stores_json  TEXT NOT NULL,
  byte_size    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_session ON state_snapshots(session_id, id);

CREATE TABLE IF NOT EXISTS state_diffs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        INTEGER NOT NULL REFERENCES sessions(id),
  action_id         INTEGER REFERENCES actions(id),
  snapshot_from_id  INTEGER NOT NULL REFERENCES state_snapshots(id),
  snapshot_to_id    INTEGER NOT NULL REFERENCES state_snapshots(id),
  computed_at       TEXT NOT NULL,
  summary_json      TEXT NOT NULL,
  diff_json         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_diffs_session ON state_diffs(session_id, id);

CREATE TABLE IF NOT EXISTS qa_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES sessions(id),
  action_id    INTEGER REFERENCES actions(id),
  question     TEXT NOT NULL,
  context_json TEXT NOT NULL,
  answer       TEXT,
  error        TEXT,
  asked_at     TEXT NOT NULL,
  answered_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_qa_session ON qa_log(session_id, id);

CREATE TABLE IF NOT EXISTS console_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES sessions(id),
  agent_name   TEXT NOT NULL,
  level        TEXT NOT NULL CHECK (level IN ('error','warn','uncaught','unhandledrejection')),
  message      TEXT NOT NULL,
  stack        TEXT,
  occurred_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_console_session ON console_entries(session_id, id);

CREATE TABLE IF NOT EXISTS macros (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  name               TEXT NOT NULL UNIQUE,
  source_session_id  INTEGER REFERENCES sessions(id),
  steps_json         TEXT NOT NULL,
  created_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS verity_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES sessions(id),
  label        TEXT,
  passed       INTEGER,
  step_count   INTEGER NOT NULL DEFAULT 0,
  passed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  result_json  TEXT NOT NULL,
  imported_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verity_session ON verity_runs(session_id, id);

CREATE TABLE IF NOT EXISTS net_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL REFERENCES sessions(id),
  agent_name   TEXT NOT NULL,
  via          TEXT NOT NULL CHECK (via IN ('fetch','xhr')),
  method       TEXT NOT NULL,
  url          TEXT,
  status       INTEGER,
  error        TEXT,
  started_at   TEXT NOT NULL,
  ended_at     TEXT NOT NULL,
  occurred_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_net_session ON net_entries(session_id, id);

-- Operator-declared "this selector is fixed as of <resolved_at>" (see friction.mjs): friction
-- analytics ignores failures at or before that instant, so a fixed selector stops ranking
-- on its cumulative-forever history. key is friction.mjs's frictionKey (type family + normalized selector).
CREATE TABLE IF NOT EXISTS friction_resolutions (
  key          TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  selector     TEXT NOT NULL,
  note         TEXT,
  resolved_at  TEXT NOT NULL
);

-- Operator-declared "stop telling me about this target until <until>": the warning goes quiet without claiming the
-- cause is fixed (that is friction_resolutions). Expires by itself.
CREATE TABLE IF NOT EXISTS friction_snoozes (
  key         TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  selector    TEXT NOT NULL,
  note        TEXT,
  until       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- The "already said" half of friction awareness, kept so a relay restart under a live session
-- does not make it re-warn from scratch. kind 'warn': key is a friction key, at_live/count are the
-- tracker's warnState. kind 'announce': a one-shot live note (key is "<sub-kind>|<key>").
CREATE TABLE IF NOT EXISTS friction_session_state (
  session_id  INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  at_live     INTEGER NOT NULL DEFAULT 0,
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, kind, key)
);
`);

// Migrations onto tables that pre-date this column - node:sqlite's bundled
// SQLite does NOT support `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
// (confirmed: throws `near "EXISTS": syntax error` on this build), so
// existence is checked via PRAGMA table_info first. table/column names are
// string-interpolated below because SQLite cannot bind them as `?`
// parameters in DDL - safe here because both are always internal constants
// defined in this file, never user input.
function ensureColumn(table, column, ddl) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

ensureColumn('sessions', 'strict_crv', 'strict_crv INTEGER NOT NULL DEFAULT 0');
// Scopes every strict-crv auto-snapshot (before/after each dom.click/fill/
// eval/idb.put/idb.delete) to a given store list, same as the manual
// `idb snapshot --stores` form - without this, strict-crv always snapshots
// the WHOLE db, which times out (SNAPSHOT_TIMEOUT_MS, 60s) against a
// real-size production IndexedDB (confirmed live: this is what actually
// forced abandoning --strict-crv mid-session in a real CRV run).
ensureColumn('sessions', 'strict_crv_stores', 'strict_crv_stores TEXT');
ensureColumn('sessions', 'tags', 'tags TEXT');
ensureColumn('actions', 'agent_name', "agent_name TEXT NOT NULL DEFAULT 'default'");
// The page origin the dispatching agent was connected from when the action ran, and a coarse
// error class (timeout / not-found / detached / ...) - friction awareness scopes a selector's
// failure history by origin (the same `#submit` on another site is a different selector) and
// picks remediation by class. NULL on rows recorded before these columns existed.
ensureColumn('actions', 'origin', 'origin TEXT');
ensureColumn('actions', 'error_class', 'error_class TEXT');
// friction.mjs's frictionKey for the action's target (selector or store), '' when it has none.
// Indexed so the pre-action warn asks "what do we know about THIS target" with one lookup instead
// of carrying a snapshot of every risky selector taken at session start (see backfillSelectorKeys
// near the friction functions for rows that pre-date the column).
ensureColumn('actions', 'selector_key', 'selector_key TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_actions_selector_key ON actions(selector_key, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_actions_type_ok ON actions(type, ok)');
ensureColumn('state_snapshots', 'agent_name', "agent_name TEXT NOT NULL DEFAULT 'default'");
// Golden regression baseline - a snapshot tagged with a name here can be
// diffed against by ANY future session (not just two ids within the same
// session), so "did this later phase touch anything an earlier phase
// already proved untouched" is a name lookup instead of hunting down an old
// snapshot id. No uniqueness constraint - re-tagging the same name just
// means the latest-by-id wins (see getGoldenSnapshot), so re-baselining
// never requires a migration or a delete first.
ensureColumn('state_snapshots', 'golden_name', 'golden_name TEXT');
// Optional cost cap declared at `session start --token-budget N` - purely
// advisory (nothing here blocks a command from running over it), read by
// the CLI ("session end"/"session show"/"token-report") and the dashboard's
// Token cost panel to render a burn-rate bar and print a warning once the
// session's own estTokens total crosses it. NULL means no budget declared.
ensureColumn('sessions', 'token_budget', 'token_budget INTEGER');
// `session start --lean`: reads in this session are shaped by default (rows as tables, repeats
// as pointers/deltas, large bodies as their shape) instead of only when a call asks. NULL/0 = off.
ensureColumn('sessions', 'lean', 'lean INTEGER');
// `session start --auto-recover`: every click/fill/wait in the session behaves as if it passed --try-recovery.
ensureColumn('sessions', 'auto_recover', 'auto_recover INTEGER');
// `session start --strict-crv --crv-compact`: the auto before/after/diff block's own reply
// includes a sampled preview of what changed (same shape "idb verify"'s pass branch already
// uses) instead of only counts - sparing the separate `GET /state/diffs/:id` full-body fetch a
// caller otherwise makes by hand to see what a count alone did not explain. Off by default (NULL)
// so an existing strict-crv session's reply shape never changes underneath it.
ensureColumn('sessions', 'strict_crv_compact', 'strict_crv_compact INTEGER');
// Best-effort context recorded at "session start" - never enforced as a lock (this tool's
// own explicit non-goal is "no authorization boundary between agents sharing one relay"),
// only surfaced in the "a session is already active" conflict error below so the next
// caller can make an informed choice instead of guessing whether ending it is safe.
ensureColumn('sessions', 'agent_name', 'agent_name TEXT');
// The origin the session's own agent was connected from at "session start" - see
// relay.mjs's dispatchTracked/guardDispatchOrigin, which refuses a later command dispatched
// while that SAME agent name is connected from a DIFFERENT origin. NULL (no agent connected
// yet when the session started, or a pre-this-round tab that sends no origin) never blocks.
ensureColumn('sessions', 'pinned_origin', 'pinned_origin TEXT');
// "session start --allow-remote" opt-out for guardDispatchOrigin's non-local mutation guard -
// off (NULL/0) by default so a stray tab on a real/production site can never receive a
// synthetic write by accident (the actual incident this guards against - see docs/web-scout-roadmap.md's V38 entry).
ensureColumn('sessions', 'allow_remote', 'allow_remote INTEGER');
// Content-addressed dedup for actions.result_json (see result_blobs table
// below) - NULL means this row's result was byte-identical to an earlier
// one already stored in result_blobs, so this row's own result_json is left
// NULL and the real content is fetched by hash instead (resolveResultJson).
// NULL on a pre-migration row (or a row whose result was never deduped)
// simply means "read result_json directly", same as always.
ensureColumn('actions', 'result_hash', 'result_hash TEXT');
// What the CALLER was actually handed for this action, when that is less than the logged
// result (a peek, a table, a delta or a pointer replaced the body). NULL means "the full
// result was delivered" - every older row, and every read that was not shaped. The logged
// result stays complete; every token total below reads delivered_bytes first, so there is
// one number for "what did this session put in front of the agent".
ensureColumn('actions', 'delivered_bytes', 'delivered_bytes INTEGER');
// Content-addressed dedup for actions.params_json (see params_blobs table
// below) - same NULL-means-look-it-up-by-hash convention as result_hash
// above.
ensureColumn('actions', 'params_hash', 'params_hash TEXT');
// Why the agent ran this action, in the agent's own words. Never written by the relay's command
// path (a call carries no reasoning); filled after the fact from the agent's transcript (see
// intent-import.mjs), so it costs the agent no tokens. intent_source says where the text came
// from ('transcript' = the narration just before the call, 'transcript-thinking' = a reasoning
// block when there was no narration); intent_call is the transcript tool-call id, shared by
// every action a single call produced (a strict-CRV click logs four).
ensureColumn('actions', 'intent', 'intent TEXT');
ensureColumn('actions', 'intent_source', 'intent_source TEXT');
ensureColumn('actions', 'intent_call', 'intent_call TEXT');
// Content hash of a snapshot's own stores_json - lets a diff be recognized
// as "identical content to a diff already computed" across DIFFERENT
// snapshot ids (every idb.snapshot takes a fresh id even when nothing
// changed), which a snapshot-id-based cache never could.
ensureColumn('state_snapshots', 'content_hash', 'content_hash TEXT');
// Set when a diff was served from the cache (see findCachedDiff) instead of
// freshly computed - points at the diff id whose summary_json/diff_json was
// reused. NULL for a genuinely fresh computation.
ensureColumn('state_diffs', 'served_from_diff_id', 'served_from_diff_id INTEGER');
// Historical-average estTokens for a macro's own steps, stamped once at
// record/update time (see estimateStepsTokenCost) - "macro list" can then
// show every saved macro's cost with zero live query, instead of asking
// before every single "macro run".
ensureColumn('macros', 'steps_cost_est', 'steps_cost_est INTEGER');
// How many consecutive-duplicate steps compactMacroSteps removed at
// record/update time - 0 for a macro with no such noise.
ensureColumn('macros', 'compacted_steps_removed', 'compacted_steps_removed INTEGER NOT NULL DEFAULT 0');
// How many steps templatizeMacroSteps folded into a template entry at
// record/update time (group size minus the one template row that replaces
// it) - 0 for a macro with no near-duplicate run worth templating.
ensureColumn('macros', 'templated_steps_removed', 'templated_steps_removed INTEGER NOT NULL DEFAULT 0');
// Content-addressed dedup for the two highest-volume never-pruned tables -
// see text_blobs below.
ensureColumn('console_entries', 'message_hash', 'message_hash TEXT');
ensureColumn('console_entries', 'stack_hash', 'stack_hash TEXT');
ensureColumn('net_entries', 'url_hash', 'url_hash TEXT');
// Optional response-body preview (see "net capture" / net.setBodyCapture in
// inject.js) - off by default (both columns NULL on every pre-existing and
// most real rows), captured only for entries whose URL matched an
// operator-armed substring filter. Interned via the same text_blobs
// mechanism as url/console message/stack - a repeatedly-polled endpoint's
// body is real, confirmed-live-repeated content (an AI-review round trip
// polled several times while awaiting a result). body_truncated says
// whether NET_BODY_CAPTURE_LIMIT (inject.js) actually cut anything.
ensureColumn('net_entries', 'body_preview_hash', 'body_preview_hash TEXT');
ensureColumn('net_entries', 'body_truncated', 'body_truncated INTEGER');
// Scopes a snapshot to a subset of rows per store (same exact-equality
// semantics as idb.dump's own --where) - metadata only, never affects
// content_hash/dedup (computed off the actual captured stores either way).
// A partial (where-scoped) snapshot proves less than a full one: diff/
// restore against it only ever reflect the filtered subset, never the whole
// store - callers should treat `where` on a snapshot's own result as a flag
// to read the rest of that result more carefully, not silently assume a
// full-store baseline.
ensureColumn('state_snapshots', 'where_json', 'where_json TEXT');
// verity_runs.result_json is NOT NULL, same '' sentinel as console_entries.
// message below - reuses result_blobs (already generic hash->JSON content
// storage, no reason for a THIRD table when the mechanism is identical).
ensureColumn('verity_runs', 'result_hash', 'result_hash TEXT');
// state_diffs.diff_json is NOT NULL - same '' sentinel, reuses result_blobs
// (see saveDiff below). Was the one JSON blob in this whole file with zero
// content-addressing despite the golden-diff CACHE already existing - a
// cache hit still wrote the full diff_json again, every time.
ensureColumn('state_diffs', 'diff_hash', 'diff_hash TEXT');
// Points at the ORIGINAL state_snapshots row whose stores_json (the
// row-hash reference list, not the rows themselves - those already dedup
// via snapshot_rows) this row's own stores_json was byte-identical to. NULL
// for a genuinely fresh/first-seen snapshot content. See saveSnapshot.
ensureColumn('state_snapshots', 'served_from_snapshot_id', 'served_from_snapshot_id INTEGER');

// ---------- content-addressed result storage ----------
//
// Many action results are byte-identical to an earlier call in the SAME
// session (idb.dump of an unchanged store, dom.query of a static element -
// findRedundantCalls above already proves this happens for real) or even
// across DIFFERENT sessions (the same fixture store dumped in CRV round
// after CRV round). Instead of storing a full physical copy of that JSON on
// every single actions row, store it once here (keyed by its own sha256)
// and have logAction point at it by hash - ref_count tracks how many
// actions rows share it, so getResultDedupSavings can report real bytes
// never physically duplicated on disk, not just a hypothetical estimate.
db.exec(`
CREATE TABLE IF NOT EXISTS result_blobs (
  hash          TEXT PRIMARY KEY,
  json          TEXT NOT NULL,
  byte_length   INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  ref_count     INTEGER NOT NULL DEFAULT 0
);
`);
const stmtGetResultBlob = db.prepare('SELECT json FROM result_blobs WHERE hash = ?');
const stmtUpsertResultBlob = db.prepare(`
  INSERT INTO result_blobs (hash, json, byte_length, first_seen_at, ref_count)
  VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1
  RETURNING ref_count
`);

// Called once per logged action/diff/verity with a result - atomically
// upserts into result_blobs (safe under concurrent multi-process writers)
// and lets the parent row store only the hash sentinel instead of doubling
// disk usage on first occurrence.
function internResult(resultJson) {
  const hash = crypto.createHash('sha256').update(resultJson).digest('hex');
  const row = stmtUpsertResultBlob.get(hash, resultJson, resultJson.length, new Date().toISOString());
  return { hash, dedup: (row?.ref_count ?? 1) > 1 };
}

// Read-side counterpart to internResult - a row's own result_json is the
// answer when present; a NULL result_json with a result_hash means "look it
// up in result_blobs instead" (deduped). Never throws on a missing blob
// (shouldn't happen short of manual DB surgery) - just returns null, same
// as a row with no result at all.
function resolveResultJson(resultJson, resultHash) {
  if (resultJson !== null && resultJson !== undefined) return resultJson;
  if (!resultHash) return null;
  return stmtGetResultBlob.get(resultHash)?.json ?? null;
}

const stmtResultDedupSavings = db.prepare(
  'SELECT COUNT(*) AS uniqueBlobs, SUM(ref_count) AS totalReferences, SUM(byte_length) AS uniqueBytes, SUM((ref_count - 1) * byte_length) AS bytesSaved FROM result_blobs',
);
export function getResultDedupSavings() {
  const row = stmtResultDedupSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return {
    uniqueBlobs: row.uniqueBlobs || 0,
    totalReferences: row.totalReferences || 0,
    uniqueBytes: row.uniqueBytes || 0,
    bytesSaved,
    estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE),
  };
}

// ---------- content-addressed PARAMS storage ----------
//
// result_blobs above dedups actions.result_json; actions.params_json was the
// one asymmetric gap left in that pattern - the very field
// findRepeatedActionLoops/redundancyKey already group calls BY (same type +
// same params = a loop/redundant-call candidate) was still stored as a full
// physical copy on every single row, even for the tight-polling-loop shape
// those detectors exist to find (the same params string, repeated verbatim,
// dozens of times in a row). Same intern-on-write/resolve-on-read/ref_count
// shape as result_blobs, own table since the two are logically distinct
// content domains even though the mechanism is identical.
db.exec(`
CREATE TABLE IF NOT EXISTS params_blobs (
  hash          TEXT PRIMARY KEY,
  json          TEXT NOT NULL,
  byte_length   INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  ref_count     INTEGER NOT NULL DEFAULT 0
);
`);
const stmtGetParamsBlob = db.prepare('SELECT json FROM params_blobs WHERE hash = ?');
const stmtUpsertParamsBlob = db.prepare(`
  INSERT INTO params_blobs (hash, json, byte_length, first_seen_at, ref_count)
  VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1
  RETURNING ref_count
`);

function internParams(paramsJson) {
  const hash = crypto.createHash('sha256').update(paramsJson).digest('hex');
  const row = stmtUpsertParamsBlob.get(hash, paramsJson, paramsJson.length, new Date().toISOString());
  return { hash, dedup: (row?.ref_count ?? 1) > 1 };
}

function resolveParamsJson(paramsJson, paramsHash) {
  if (paramsJson !== null && paramsJson !== undefined) return paramsJson;
  if (!paramsHash) return null;
  return stmtGetParamsBlob.get(paramsHash)?.json ?? null;
}

// ---------- generic content-addressed TEXT storage ----------
//
// console_entries/net_entries are explicitly NOT pruned (see their own
// section below) and net_entries alone already holds 60K+ real rows - the
// one place in this whole file with meaningful volume and ZERO dedup of any
// kind until now. A noisy page logging the same warning hundreds of times,
// or the same endpoint failing on every poll, pays full message/url bytes
// on every single occurrence. Same intern-on-write/resolve-on-read/
// ref_count shape as result_blobs/params_blobs, generic (plain text, not
// JSON) since a console message or a URL is not itself a JSON value.
db.exec(`
CREATE TABLE IF NOT EXISTS text_blobs (
  hash          TEXT PRIMARY KEY,
  text          TEXT NOT NULL,
  byte_length   INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  ref_count     INTEGER NOT NULL DEFAULT 0
);
`);
const stmtGetTextBlob = db.prepare('SELECT text FROM text_blobs WHERE hash = ?');
const stmtUpsertTextBlob = db.prepare(`
  INSERT INTO text_blobs (hash, text, byte_length, first_seen_at, ref_count)
  VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1
  RETURNING ref_count
`);

function internText(text) {
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const row = stmtUpsertTextBlob.get(hash, text, text.length, new Date().toISOString());
  return { hash, dedup: (row?.ref_count ?? 1) > 1 };
}

// console_entries.message is NOT NULL (pre-existing schema, real production
// rows) - rebuilding that table just to allow NULL is a needless-risk table
// rewrite against 60K+ live net_entries-scale data, so a deduped message is
// stored as '' (empty string, satisfies NOT NULL) instead of NULL, resolved
// back via the hash exactly like a NULL sentinel would be. A genuinely empty
// console message is not a realistic case (nothing meaningful to log); even
// if it happened, resolving '' as "look it up" still returns the correct
// (also empty) interned text, so there is no real ambiguity.
function resolveTextEmptySentinel(text, hash) {
  if (text !== '') return text;
  if (!hash) return text;
  return stmtGetTextBlob.get(hash)?.text ?? text;
}

// net_entries.url and console_entries.stack are already nullable columns -
// real NULL sentinel, same convention as result_hash/params_hash.
function resolveTextNullSentinel(text, hash) {
  if (text !== null && text !== undefined) return text;
  if (!hash) return null;
  return stmtGetTextBlob.get(hash)?.text ?? null;
}

const stmtTextDedupSavings = db.prepare(
  'SELECT COUNT(*) AS uniqueBlobs, SUM(ref_count) AS totalReferences, SUM(byte_length) AS uniqueBytes, SUM((ref_count - 1) * byte_length) AS bytesSaved FROM text_blobs',
);
export function getTextDedupSavings() {
  const row = stmtTextDedupSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return {
    uniqueBlobs: row.uniqueBlobs || 0,
    totalReferences: row.totalReferences || 0,
    uniqueBytes: row.uniqueBytes || 0,
    bytesSaved,
    estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE),
  };
}

const stmtParamsDedupSavings = db.prepare(
  'SELECT COUNT(*) AS uniqueBlobs, SUM(ref_count) AS totalReferences, SUM(byte_length) AS uniqueBytes, SUM((ref_count - 1) * byte_length) AS bytesSaved FROM params_blobs',
);
export function getParamsDedupSavings() {
  const row = stmtParamsDedupSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return {
    uniqueBlobs: row.uniqueBlobs || 0,
    totalReferences: row.totalReferences || 0,
    uniqueBytes: row.uniqueBytes || 0,
    bytesSaved,
    estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE),
  };
}

// ---------- content-addressed snapshot ROW storage ----------
//
// result_blobs above dedups a whole action result; a snapshot's stores_json
// is its own separate large blob and was still stored FULL on every single
// idb.snapshot, even though most rows in a real store don't change between
// two consecutive snapshots (idb.snapshot is confirmed the #1 all-time cost
// offender even with --since scoping it to changed stores only - the
// UNCHANGED rows inside a "changed" store were still paying full storage
// every time). This interns at ROW granularity instead: each row's own JSON
// is hashed and stored once; a snapshot keeps only an ordered list of row
// hashes per store. Deliberately content-only (no store+key in the hash) -
// two different stores holding byte-identical rows (e.g. two empty-ish
// config rows) legitimately share one physical copy.
db.exec(`
CREATE TABLE IF NOT EXISTS snapshot_rows (
  hash          TEXT PRIMARY KEY,
  json          TEXT NOT NULL,
  byte_length   INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  ref_count     INTEGER NOT NULL DEFAULT 0
);
`);
const stmtGetSnapshotRow = db.prepare('SELECT json FROM snapshot_rows WHERE hash = ?');
const stmtUpsertSnapshotRow = db.prepare(`
  INSERT INTO snapshot_rows (hash, json, byte_length, first_seen_at, ref_count)
  VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1
`);

function internSnapshotRow(rowJson) {
  const hash = crypto.createHash('sha256').update(rowJson).digest('hex');
  stmtUpsertSnapshotRow.run(hash, rowJson, rowJson.length, new Date().toISOString());
  return hash;
}

function resolveSnapshotRowsBatch(hashes) {
  const map = new Map();
  const unique = [...new Set(hashes)];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = db.prepare(`SELECT hash, json FROM snapshot_rows WHERE hash IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
    for (const r of rows) map.set(r.hash, r.json);
  }
  return map;
}

// A pre-migration snapshot's stores_json is still the FULL legacy shape
// ({storeName: {rows:[...]}}) - only a new row's stores_json is the compact
// {storeName: {rowHashes:[...], keyPath?, dict?}} refs shape.
function resolveStores(storesJson) {
  if (!storesJson) return {};
  const parsed = JSON.parse(storesJson);
  const allHashes = [];
  for (const entry of Object.values(parsed)) {
    if (entry && Array.isArray(entry.rowHashes)) allHashes.push(...entry.rowHashes);
  }
  const byHash = allHashes.length ? resolveSnapshotRowsBatch(allHashes) : new Map();
  const stores = {};
  for (const [name, entry] of Object.entries(parsed)) {
    if (entry && Array.isArray(entry.rowHashes)) {
      const rawRows = entry.rowHashes.map((h) => {
        const raw = byHash.get(h);
        if (raw === undefined) throw new Error(`missing snapshot row blob for hash ${h}`);
        return JSON.parse(raw);
      });
      const resolved = { rows: expandColumnDictionary(rawRows, entry.dict || null) };
      if (Object.prototype.hasOwnProperty.call(entry, 'keyPath')) resolved.keyPath = entry.keyPath;
      if (entry.format !== undefined) resolved.format = entry.format;
      stores[name] = resolved;
    } else {
      stores[name] = entry;
    }
  }
  return stores;
}

const stmtSnapshotRowDedupSavings = db.prepare(
  'SELECT COUNT(*) AS uniqueRows, SUM(ref_count) AS totalReferences, SUM(byte_length) AS uniqueBytes, SUM((ref_count - 1) * byte_length) AS bytesSaved FROM snapshot_rows',
);
export function getSnapshotRowDedupSavings() {
  const row = stmtSnapshotRowDedupSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return {
    uniqueRows: row.uniqueRows || 0,
    totalReferences: row.totalReferences || 0,
    uniqueBytes: row.uniqueBytes || 0,
    bytesSaved,
    estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE),
  };
}

// ---------- columnar field-dictionary compaction (pre-row-hash pass) ----------
//
// snapshot_rows above dedups a WHOLE row repeating across snapshots/stores -
// it does nothing for a field VALUE repeating across ROWS of the SAME store
// in one single snapshot (e.g. 500 rows all sharing status:'active'), since
// that repetition is present even the FIRST time a store is ever
// snapshotted, before row-hash dedup has a second occurrence to catch. This
// is a pre-pass applied BEFORE internSnapshotRow: any field whose value
// repeats across >= COLUMN_DICT_MIN_REPEATS rows of the same store is
// factored into a small per-store dictionary, and each row keeps only a
// {$dictRef: index} in that field's place - so the interned row's own JSON
// (and its hash) is smaller too, compounding with row-hash dedup instead of
// competing with it.
const COLUMN_DICT_MIN_REPEATS = 2;

function hasDictSentinelShape(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, '$d');
}

function buildColumnDictionary(rows) {
  // The rebuild below goes through Object.entries, which would turn an array row into {"0":..} on the way back.
  if (rows.some((r) => Array.isArray(r))) return null;
  const valueCounts = new Map(); // field -> Map(JSON value -> count)
  const sentinelFields = new Set(); // never dict-encode a field that naturally holds a {$d: ...} object
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined) continue;
      if (hasDictSentinelShape(v)) { sentinelFields.add(k); continue; }
      let m = valueCounts.get(k);
      if (!m) { m = new Map(); valueCounts.set(k, m); }
      const vj = JSON.stringify(v);
      if (vj === undefined) continue;
      m.set(vj, (m.get(vj) || 0) + 1);
    }
  }
  const candidateFields = new Set(
    [...valueCounts.entries()]
      .filter(([k, m]) => !sentinelFields.has(k) && [...m.values()].some((c) => c >= COLUMN_DICT_MIN_REPEATS))
      .map(([k]) => k),
  );
  if (!candidateFields.size) return null;
  const dict = {};
  const indexOf = {};
  for (const field of candidateFields) {
    // Only encode repeated values (>= COLUMN_DICT_MIN_REPEATS) and sort deterministically so
    // dict indices stay stable across snapshots, preserving snapshot_rows dedup.
    const rawKeys = [...valueCounts.get(field).entries()]
      .filter(([, count]) => count >= COLUMN_DICT_MIN_REPEATS)
      .map(([vj]) => vj)
      .sort();
    if (!rawKeys.length) continue;
    dict[field] = rawKeys.map((vj) => JSON.parse(vj));
    indexOf[field] = new Map(rawKeys.map((vj, i) => [vj, i]));
  }
  const encodedFields = new Set(Object.keys(dict));
  if (!encodedFields.size) return null;
  const compactRows = rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined) continue;
      if (encodedFields.has(k)) {
        const idx = indexOf[k].get(JSON.stringify(v));
        out[k] = idx !== undefined ? { $d: idx } : v;
      } else {
        out[k] = v;
      }
    }
    return out;
  });
  const rawBytes = JSON.stringify(rows).length;
  const compactRowsJson = JSON.stringify(compactRows);
  const compactBytes = compactRowsJson.length + JSON.stringify(dict).length;
  if (compactBytes >= rawBytes) return null;
  return { dict, rows: compactRows, bytesSaved: rawBytes - compactBytes };
}

function expandColumnDictionary(rows, dict) {
  if (!dict) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
      if (Object.prototype.hasOwnProperty.call(dict, k) && Array.isArray(dict[k]) && hasDictSentinelShape(v) && typeof v.$d === 'number' && Object.keys(v).length === 1) {
        out[k] = dict[k][v.$d];
      } else {
        out[k] = v;
      }
    }
    return out;
  });
}

db.exec(`
CREATE TABLE IF NOT EXISTS column_dict_savings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  bytes_saved INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO column_dict_savings (id, bytes_saved) VALUES (1, 0);
`);
const stmtBumpColumnDictSavings = db.prepare('UPDATE column_dict_savings SET bytes_saved = bytes_saved + ? WHERE id = 1');
const stmtGetColumnDictSavings = db.prepare('SELECT bytes_saved FROM column_dict_savings WHERE id = 1');

export function getColumnDictSavings() {
  const bytesSaved = stmtGetColumnDictSavings.get()?.bytes_saved || 0;
  return { bytesSaved, estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE) };
}

// The relay's same-session read cache used to count its hits in process
// memory, so every relay restart zeroed the savings shown on the dashboard -
// and `relay restart` now makes restarts routine. Persisted here instead
// (same single-row counter shape as column_dict_savings above).
db.exec(`
CREATE TABLE IF NOT EXISTS read_cache_savings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  hits        INTEGER NOT NULL DEFAULT 0,
  bytes_saved INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO read_cache_savings (id, hits, bytes_saved) VALUES (1, 0, 0);
`);
const stmtBumpReadCacheSavings = db.prepare('UPDATE read_cache_savings SET hits = hits + 1, bytes_saved = bytes_saved + ? WHERE id = 1');
const stmtGetReadCacheSavings = db.prepare('SELECT hits, bytes_saved FROM read_cache_savings WHERE id = 1');

export function bumpReadCacheSavings(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  stmtBumpReadCacheSavings.run(n);
  bumpSavingsDaily('readCache', n);
}

export function getReadCacheSavings() {
  const row = stmtGetReadCacheSavings.get();
  const bytesSaved = row?.bytes_saved || 0;
  return { hits: row?.hits || 0, bytesSaved, estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE) };
}

// Per-day buckets of the two saving kinds that only exist at runtime - a read
// answered from the relay cache, and a scoped read that returned less than the
// unscoped call would have. Storage-dedup ledgers cannot be bucketed (they are
// derived from ref counts, not events), so the trend covers delivery only.
// `bytes` for 'scopedReads' is bytes NOT delivered; for 'readCache' it is the
// bytes of a hit (still delivered, only the page round trip was skipped).
db.exec(`
CREATE TABLE IF NOT EXISTS savings_daily (
  day   TEXT NOT NULL,
  key   TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);
`);
const stmtBumpSavingsDaily = db.prepare(`
  INSERT INTO savings_daily (day, key, calls, bytes) VALUES (?, ?, 1, ?)
  ON CONFLICT (day, key) DO UPDATE SET calls = calls + 1, bytes = bytes + excluded.bytes
`);
const stmtSavingsDailyTotal = db.prepare('SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(bytes), 0) AS bytes FROM savings_daily WHERE key = ?');
const stmtSavingsDailyRange = db.prepare('SELECT day, key, calls, bytes FROM savings_daily WHERE day >= ? ORDER BY day');
const stmtDeliveredPerDay = db.prepare(`
  SELECT substr(a.started_at, 1, 10) AS day, COUNT(*) AS calls,
         SUM(COALESCE(a.delivered_bytes, LENGTH(a.result_json), (SELECT byte_length FROM result_blobs WHERE hash = a.result_hash), 0)) AS bytes
  FROM actions a WHERE a.started_at >= ? GROUP BY day ORDER BY day
`);

export function bumpSavingsDaily(key, bytes) {
  stmtBumpSavingsDaily.run(new Date().toISOString().slice(0, 10), key, Math.max(0, Number(bytes) || 0));
}

// One row per (day, kind): the LAST value seen that day. The storage-dedup
// ledgers are derived from ref counts, not events, so they cannot be bucketed
// like savings_daily; instead the running total is sampled (token-report, session
// end, a periodic timer) and the trend shows the day-to-day delta.
db.exec(`
CREATE TABLE IF NOT EXISTS savings_snapshots (
  day   TEXT NOT NULL,
  kind  TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
);
`);
const stmtSnapshotUpsert = db.prepare(`
  INSERT INTO savings_snapshots (day, kind, bytes) VALUES (?, ?, ?)
  ON CONFLICT (day, kind) DO UPDATE SET bytes = excluded.bytes
`);
const stmtSnapshotsByKind = db.prepare('SELECT day, bytes FROM savings_snapshots WHERE kind = ? ORDER BY day');
// Golden-diff cache hits (see getGoldenDiffCacheSavings below) only ever had a lifetime total -
// the trend below plots every other mechanism per day, so this one gets the same treatment
// instead of staying invisible between polls of the cumulative stat tile.
const stmtGoldenDiffPerDay = db.prepare(`
  SELECT date(sd.computed_at) AS day, COUNT(*) AS hits, SUM(rb.byte_length) AS bytes
  FROM state_diffs sd JOIN result_blobs rb ON sd.diff_hash = rb.hash
  WHERE sd.served_from_diff_id IS NOT NULL AND sd.computed_at >= ?
  GROUP BY day
`);

export function snapshotSavings(kind, bytes) {
  stmtSnapshotUpsert.run(new Date().toISOString().slice(0, 10), kind, Math.max(0, Math.round(Number(bytes) || 0)));
}

const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

// How well scoping is working for the caller, not just how many bytes it left
// out. A scoped read followed by the same read unscoped means the scoping did
// not answer the question (the avoided bytes were then spent after all), and an
// outline followed by the same selector with --full means the outline was not
// enough. All counts are per relay lifetime summed over days (savings_daily).
export function getReadStrategyStats() {
  const total = (key) => stmtSavingsDailyTotal.get(key);
  const scoped = total('scopedReads');
  const reRead = total('reReadAfterScoped');
  const outline = total('outline');
  const outlineOld = total('outlineOldDefault');
  const full = total('outlineFollowFull');
  const drill = total('outlineFollowDrill');
  const pointer = total('unchangedPointer');
  const delta = total('deltaRead');
  const peek = total('peek');
  const guard = total('guardedPeek');
  const table = total('tabular');
  const peekFull = total('peekThenFull');
  const peekNarrow = total('peekThenNarrowed');
  const pointerFull = total('pointerThenFull');
  const pointerNarrow = total('pointerThenNarrowed');
  const deltaFull = total('deltaThenFull');
  const deltaNarrow = total('deltaThenNarrowed');
  const hintScope = total('hintScope');
  const hintReuse = total('hintReuse');
  const hintAdopted = total('hintAdopted');
  const hintBytes = total('hintBytes');
  const plain = total('readPlain');
  const explicit = total('readExplicit');
  const lean = total('readLean');
  const peekCalls = peek.calls + guard.calls;
  // Bytes each shaping mode kept off the caller's screen. A peek only defers the body, and a
  // pointer/delta only asks the caller to trust what it already holds: when the same target then
  // came back as a raw full read, that trust (or the peek) did not hold and those bytes were
  // spent after all, so they are taken back out of each mode's own saving.
  const grossPeekBytes = peek.bytes + guard.bytes;
  const netBytesSaved = Math.max(0, pointer.bytes - pointerFull.bytes) + Math.max(0, delta.bytes - deltaFull.bytes) + table.bytes + Math.max(0, grossPeekBytes - peekFull.bytes);
  return {
    shaping: {
      pointer: {
        calls: pointer.calls, bytesSaved: pointer.bytes, bytesSpentAfterwards: pointerFull.bytes,
        followedByFull: pointerFull.calls, followedByNarrowed: pointerNarrow.calls,
        fullRatePct: pct(pointerFull.calls, pointer.calls), narrowedRatePct: pct(pointerNarrow.calls, pointer.calls),
      },
      delta: {
        calls: delta.calls, bytesSaved: delta.bytes, bytesSpentAfterwards: deltaFull.bytes,
        followedByFull: deltaFull.calls, followedByNarrowed: deltaNarrow.calls,
        fullRatePct: pct(deltaFull.calls, delta.calls), narrowedRatePct: pct(deltaNarrow.calls, delta.calls),
      },
      table: { calls: table.calls, bytesSaved: table.bytes },
      peek: {
        calls: peekCalls, guardedCalls: guard.calls, grossBytesSaved: grossPeekBytes, bytesSpentAfterwards: peekFull.bytes,
        followedByFull: peekFull.calls, followedByNarrowed: peekNarrow.calls,
        fullRatePct: pct(peekFull.calls, peekCalls), narrowedRatePct: pct(peekNarrow.calls, peekCalls),
      },
      netBytesSaved,
    },
    // Who chose the shaping on cacheable reads: the caller (explicit flags), the session (lean), or
    // nobody. plain bytes are what flowed unshaped - the size of the opportunity a lean session takes.
    adoption: {
      reads: plain.calls + explicit.calls + lean.calls,
      plain: { calls: plain.calls, deliveredBytes: plain.bytes },
      explicit: { calls: explicit.calls, deliveredBytes: explicit.bytes },
      lean: { calls: lean.calls, deliveredBytes: lean.bytes },
      explicitRatePct: pct(explicit.calls, plain.calls + explicit.calls + lean.calls),
      leanRatePct: pct(lean.calls, plain.calls + explicit.calls + lean.calls),
    },
    // A hint costs the bytes it is written in and pays back only on the call that follows it:
    // adoptedBytesSaved is what those adopting calls kept off the screen (first-order - later
    // calls that keep using the flag are not attributed to the hint).
    hints: {
      scope: hintScope.calls, reuse: hintReuse.calls, adopted: hintAdopted.calls,
      adoptedRatePct: pct(hintAdopted.calls, hintScope.calls + hintReuse.calls),
      sentBytes: hintBytes.bytes,
      adoptedBytesSaved: hintAdopted.bytes,
      netBytes: hintAdopted.bytes - hintBytes.bytes,
    },
    reRead: { scopedCalls: scoped.calls, reReads: reRead.calls, reReadBytes: reRead.bytes, ratePct: pct(reRead.calls, scoped.calls) },
    outline: {
      calls: outline.calls,
      deliveredBytes: outline.bytes,
      oldDefaultBytes: outlineOld.bytes,
      netBytesVsOldDefault: outlineOld.bytes - outline.bytes,
      followedByFull: full.calls,
      followedByDrillIn: drill.calls,
      fullRatePct: pct(full.calls, outline.calls),
      drillRatePct: pct(drill.calls, outline.calls),
    },
  };
}

// Does "help all" (~16k tokens) still get called, against the sliced forms it exists to
// replace? Bumped by the CLI itself (relay.mjs's POST /help-used, cli.mjs's noteHelpUsage) -
// help is served locally from usage.txt and never otherwise reaches the relay.
export function getHelpUsage() {
  const all = stmtSavingsDailyTotal.get('helpAll').calls;
  const sliced = stmtSavingsDailyTotal.get('helpSliced').calls;
  return { all, sliced, allRatePct: pct(all, all + sliced) };
}

export function getScopedReadSavings() {
  const row = stmtSavingsDailyTotal.get('scopedReads');
  return { calls: row.calls, bytesSaved: row.bytes, estTokensSaved: Math.round(row.bytes / CHARS_PER_TOKEN_ESTIMATE) };
}

// Is the read strategy improving? Per day: what callers were actually handed
// (delivered), what scoped reads left out (avoided), and how much of the
// would-have-been total that is. Days with no activity are omitted.
const SHAPING_SAVING_KEYS = new Set(['unchangedPointer', 'deltaRead', 'tabular', 'peek', 'guardedPeek']);

export function getSavingsTrend(days = 14) {
  const since = new Date(Date.now() - (Math.max(1, days) - 1) * 86400000).toISOString().slice(0, 10);
  const byDay = new Map();
  const slot = (day) => {
    if (!byDay.has(day)) byDay.set(day, { day, calls: 0, deliveredBytes: 0, scopedCalls: 0, avoidedBytes: 0, cacheHits: 0, cacheBytes: 0, reReads: 0, shapedBytes: 0, storageBytesSaved: null, storageDeltaBytes: null, goldenHits: 0, goldenBytes: 0 });
    return byDay.get(day);
  };
  for (const r of stmtDeliveredPerDay.all(`${since}T00:00:00`)) { const s = slot(r.day); s.calls = r.calls; s.deliveredBytes = r.bytes || 0; }
  for (const r of stmtSavingsDailyRange.all(since)) {
    const s = slot(r.day);
    if (r.key === 'scopedReads') { s.scopedCalls = r.calls; s.avoidedBytes = r.bytes; }
    if (r.key === 'readCache') { s.cacheHits = r.calls; s.cacheBytes = r.bytes; }
    if (r.key === 'reReadAfterScoped') s.reReads = r.calls;
    if (SHAPING_SAVING_KEYS.has(r.key)) s.shapedBytes += r.bytes;
    if (r.key === 'peekThenFull' || r.key === 'pointerThenFull' || r.key === 'deltaThenFull') s.shapedBytes -= r.bytes;
  }
  let previousStorage = null;
  for (const r of stmtSnapshotsByKind.all('storage')) {
    if (r.day >= since) { const s = slot(r.day); s.storageBytesSaved = r.bytes; s.storageDeltaBytes = previousStorage === null ? null : r.bytes - previousStorage; }
    previousStorage = r.bytes;
  }
  for (const r of stmtGoldenDiffPerDay.all(`${since}T00:00:00`)) { const s = slot(r.day); s.goldenHits = r.hits; s.goldenBytes = r.bytes || 0; }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((s) => {
    s.shapedBytes = Math.max(0, s.shapedBytes);
    const wouldHave = s.deliveredBytes + s.avoidedBytes;
    return {
      ...s,
      deliveredTokens: Math.round(s.deliveredBytes / CHARS_PER_TOKEN_ESTIMATE),
      avoidedTokens: Math.round(s.avoidedBytes / CHARS_PER_TOKEN_ESTIMATE),
      avoidedPct: wouldHave ? Math.round((s.avoidedBytes / wouldHave) * 1000) / 10 : 0,
      goldenTokens: Math.round(s.goldenBytes / CHARS_PER_TOKEN_ESTIMATE),
    };
  });
}

// ---------- sessions ----------

const stmtInsertSession = db.prepare('INSERT INTO sessions (goal, context, status, started_at, strict_crv, strict_crv_stores, tags, token_budget, lean, strict_crv_compact, agent_name, pinned_origin, allow_remote, auto_recover) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
const stmtGetCurrentSession = db.prepare("SELECT * FROM sessions WHERE status = 'active' LIMIT 1");
const stmtGetSession = db.prepare('SELECT * FROM sessions WHERE id = ?');
const stmtEndSession = db.prepare("UPDATE sessions SET status = 'ended', ended_at = ? WHERE id = ? AND status = 'active'");
const stmtListSessions = db.prepare('SELECT * FROM sessions ORDER BY id DESC');

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function hydrateSession(row) {
  if (!row) return row;
  return {
    ...row,
    strict_crv: !!row.strict_crv,
    strict_crv_compact: !!row.strict_crv_compact,
    lean: !!row.lean,
    auto_recover: !!row.auto_recover,
    strict_crv_stores: safeJsonParse(row.strict_crv_stores, null),
    tags: safeJsonParse(row.tags, []),
    allow_remote: !!row.allow_remote,
  };
}

// Closes the SQLite handle cleanly (flushes stats & truncates WAL).
export function closeDb() {
  try { db.exec('PRAGMA optimize'); } catch { /* ignore */ }
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
  db.close();
}

export function getCurrentSession() {
  return hydrateSession(stmtGetCurrentSession.get() ?? null);
}

// Minutes/hours-ago phrasing for the conflict error below - short enough not
// to need a real duration-formatting dependency (this tool's zero-npm-deps
// convention), precise enough to tell "started 40 seconds ago, probably still
// in flight" from "started 6 hours ago, probably abandoned".
function agoPhrase(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'unknown time ago';
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'under a minute ago';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
}

// Fractional minutes since an ISO timestamp, or null when it cannot be trusted (unparseable, or
// in the future from clock skew) - callers treat null as "not provably old", never as "old".
function minutesSince(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms / 60000 : null;
}

// `ifStaleMin` (opt-in, see "session start --if-stale-min"): a conflicting active session at least
// that many minutes old is ended first, and the reply carries `autoEndedSession` naming what was
// ended. Younger than that - or of unknown age - still refuses exactly as without the flag: a session
// that started recently is probably still in flight, so this fails closed instead of guessing it was
// abandoned. Omitted = the pre-existing behavior, byte for byte.
export function startSession({ goal, context, strictCrv, strictCrvStores, tags, tokenBudget, lean, strictCrvCompact, pinnedOrigin, agentName, allowRemote, autoRecover, ifStaleMin }) {
  if (!goal || typeof goal !== 'string' || !goal.trim()) {
    throw new Error('a non-empty goal is required to start a session');
  }
  if (ifStaleMin !== undefined && ifStaleMin !== null && !(Number.isFinite(ifStaleMin) && ifStaleMin >= 0)) {
    throw new Error('ifStaleMin must be a number of minutes >= 0');
  }
  return withImmediateTx(() => {
    let autoEndedSession;
    let existing = getCurrentSession();
    if (existing && ifStaleMin !== undefined && ifStaleMin !== null) {
      const ageMin = minutesSince(existing.started_at);
      if (ageMin !== null && ageMin >= ifStaleMin) {
        endSession(existing.id);
        autoEndedSession = { id: existing.id, goal: existing.goal, agent: existing.agent_name ?? null, startedAt: existing.started_at, ageMin: Math.round(ageMin * 10) / 10, reason: `auto-ended by "session start --if-stale-min ${ifStaleMin}": it was ${Math.round(ageMin * 10) / 10}m old, at or past the threshold` };
        existing = null;
      }
    }
    if (existing) {
      const who = existing.agent_name ? `, agent '${existing.agent_name}'` : '';
      const staleNote = ifStaleMin !== undefined && ifStaleMin !== null ? ` (younger than --if-stale-min ${ifStaleMin}, so treated as still in flight and left alone)` : '';
      throw new Error(`a session is already active (id ${existing.id}: "${existing.goal}"${who}, started ${agoPhrase(existing.started_at)})${staleNote} - end it first with "session end", or keep using it`);
    }
    const startedAt = new Date().toISOString();
    const storesJson = Array.isArray(strictCrvStores) && strictCrvStores.length ? JSON.stringify(strictCrvStores) : null;
    const info = stmtInsertSession.run(goal, context ?? null, 'active', startedAt, strictCrv ? 1 : 0, storesJson, JSON.stringify(tags ?? []), Number.isFinite(tokenBudget) ? Number(tokenBudget) : null, lean ? 1 : 0, strictCrvCompact ? 1 : 0, agentName ?? null, pinnedOrigin ?? null, allowRemote ? 1 : 0, autoRecover ? 1 : 0);
    const started = hydrateSession(stmtGetSession.get(Number(info.lastInsertRowid)));
    return autoEndedSession ? { ...started, autoEndedSession } : started;
  });
}

export function endSession(id) {
  const target = id ?? getCurrentSession()?.id;
  if (!target) throw new Error('no active session to end');
  const endedAt = new Date().toISOString();
  const info = stmtEndSession.run(endedAt, target);
  if (info.changes === 0) throw new Error(`session ${target} is not active (already ended, or does not exist)`);
  return hydrateSession(stmtGetSession.get(Number(target)));
}

export function getSession(id) {
  const row = stmtGetSession.get(Number(id));
  if (!row) throw new Error(`no such session: ${id}`);
  return hydrateSession(row);
}

export function listSessions() {
  return stmtListSessions.all().map(hydrateSession);
}

// ---------- actions ----------

const stmtInsertAction = db.prepare(`
  INSERT INTO actions (session_id, type, params_json, params_hash, result_json, result_hash, ok, error, started_at, ended_at, duration_ms, agent_name, origin, error_class, selector_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtListActions = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE a.session_id = ? ORDER BY a.id DESC
`);
const stmtListActionsAsc = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE a.session_id = ? ORDER BY a.id ASC
`);
const stmtListActionsLimit = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE a.session_id = ? ORDER BY a.id DESC LIMIT ?
`);
const stmtGetActionById = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE a.id = ?
`);

// Change feed: ids of action rows whose columns were updated AFTER they were logged (delivered bytes, intent).
// The relay's cached analytics rows re-read exactly these - not "the newest N" - so the cache is exact without
// scanning the table. takeDirtyActionIds() hands the pending ids over and clears them.
const dirtyActionIds = new Set();
let dirtyOverflowed = false;
const MAX_DIRTY_ACTION_IDS = 10000;
function markDirtyActionId(id) {
  if (dirtyActionIds.size >= MAX_DIRTY_ACTION_IDS) {
    dirtyActionIds.clear();
    dirtyOverflowed = true;
    return;
  }
  dirtyActionIds.add(Number(id));
}
export function takeDirtyActionIds() {
  const ids = [...dirtyActionIds];
  dirtyActionIds.clear();
  dirtyOverflowed = false;
  return ids;
}
export function takeDirtyActionState() {
  const ids = [...dirtyActionIds];
  const overflowed = dirtyOverflowed;
  dirtyActionIds.clear();
  dirtyOverflowed = false;
  return { ids, overflowed };
}

// Changes only when ANOTHER connection commits - how in-memory caches notice a second relay on this file.
let stmtDataVersion = null;
export function dataVersion() {
  stmtDataVersion ??= db.prepare('PRAGMA data_version');
  return stmtDataVersion.get().data_version;
}

const stmtSetActionDelivered = db.prepare('UPDATE actions SET delivered_bytes = ? WHERE id = ?');
// Records that the caller was handed `bytes` for this action instead of its full result.
export function setActionDelivered(actionId, bytes) {
  if (actionId === undefined || actionId === null || !Number.isFinite(bytes)) return;
  const before = stmtActionBytes.get(Number(actionId));
  stmtSetActionDelivered.run(Math.max(0, Math.round(bytes)), Number(actionId));
  if (before) addSessionBytes(before.sessionId, stmtActionBytes.get(Number(actionId)).bytes - before.bytes);
  markDirtyActionId(actionId);
}

export function logAction({ sessionId, type, params, result, ok, error, startedAt, endedAt, agentName, origin, errorClass }) {
  const durationMs = new Date(endedAt).getTime() - new Date(startedAt).getTime();
  const resultJson = result === undefined ? null : JSON.stringify(result);
  const paramsJson = params === undefined ? null : JSON.stringify(params);
  const fKey = frictionKeyFor(type, params, origin) ?? '';
  const id = withImmediateTx(() => {
    const resultHash = resultJson !== null ? internResult(resultJson).hash : null;
    const paramsHash = paramsJson !== null ? internParams(paramsJson).hash : null;
    const info = stmtInsertAction.run(
      sessionId, type,
      null, paramsHash,
      null, resultHash,
      ok ? 1 : 0,
      error ?? null,
      startedAt, endedAt, Number.isFinite(durationMs) ? durationMs : 0,
      agentName ?? 'default',
      origin ?? null,
      errorClass ?? null,
      fKey,
    );
    const id = Number(info.lastInsertRowid);
    ftsIndexAction(id, type, error, paramsJson, resultJson);
    return id;
  });
  if (sessionByteTotals.has(Number(sessionId))) addSessionBytes(sessionId, stmtActionBytes.get(id).bytes);
  return id;
}

export function listActions(sessionId, { ascending = false } = {}) {
  const rows = (ascending ? stmtListActionsAsc : stmtListActions).all(Number(sessionId));
  return rows.map((r) => {
    const { _params_json: paramsJson, _result_json: resultJson, ...rest } = r;
    return { ...rest, params: safeJsonParse(paramsJson, null), result: safeJsonParse(resultJson, null) };
  });
}

export function getActionById(actionId) {
  const row = stmtGetActionById.get(Number(actionId));
  if (!row) throw new Error(`no such action: ${actionId}`);
  const { _params_json: paramsJson, _result_json: resultJson, ...rest } = row;
  return { ...rest, params: safeJsonParse(paramsJson, null), result: safeJsonParse(resultJson, null) };
}

// The heaviest rows this table ever holds are a handful of known result
// shapes: dom.screenshot's base64 dataUrl, idb.snapshot's full multi-store
// dump, and net.log's captured-entries array - measured directly against a
// live webscout.db at 50-90KB per row for these three types, dwarfing every
// other action's result. The dashboard actions table re-fetches and
// re-renders this whole list on every refresh, so shipping those bytes
// (and re-parsing them client-side) on every poll/SSE tick is the real
// driver behind a long CRV session's browser tab memory climbing far past
// what's actually needed for a table that shows 5 columns per row. This is
// list-view only - getActionById above still returns the untouched row for
// a caller that explicitly wants one action's full detail (see relay.mjs's
// GET /sessions/:id/actions/:actionId, used by the dashboard's row-expand).
const HEAVY_ACTION_RESULT_REDACTORS = {
  'dom.screenshot': (r) => (r && typeof r === 'object' && r.dataUrl ? { ...r, dataUrl: null, redacted: true } : r),
  'idb.snapshot': (r) => (r && typeof r === 'object' && r.stores ? { ...r, stores: null, redacted: true } : r),
  'net.log': (r) => (r && typeof r === 'object' && Array.isArray(r.entries) ? { ...r, entries: null, entryCount: r.entries.length, redacted: true } : r),
};

export function listActionsSummary(sessionId, { limit } = {}) {
  const lim = Number.isFinite(limit) && limit > 0 ? Number(limit) : -1;
  const rows = stmtListActionsLimit.all(Number(sessionId), lim);
  return rows.map((r) => {
    const { _params_json: paramsJson, _result_json: resultJson, ...rest } = r;
    const result = safeJsonParse(resultJson, null);
    const redact = HEAVY_ACTION_RESULT_REDACTORS[rest.type];
    return {
      ...rest,
      params: safeJsonParse(paramsJson, null),
      result: redact ? redact(result) : result,
    };
  });
}

const stmtListActionsForViz = db.prepare(`
  SELECT a.id, a.session_id, a.type, COALESCE(a.params_json, pb.json) AS params_json, a.params_hash, a.result_hash, a.ok, a.error,
         a.started_at, a.ended_at, a.duration_ms, a.agent_name, a.intent, a.intent_source, a.intent_call,
         COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) AS bytes
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_hash = rb.hash
  WHERE a.session_id = ? ORDER BY a.id DESC LIMIT ?
`);
export function listActionsForViz(sessionId, { limit } = {}) {
  const lim = Number.isFinite(limit) && limit > 0 ? Number(limit) : -1;
  const rows = stmtListActionsForViz.all(Number(sessionId), lim).reverse();
  return rows.map((r) => {
    const { params_json: paramsJson, ...rest } = r;
    return { ...rest, params: safeJsonParse(paramsJson, null) };
  });
}

// Route/page FSM support: the only navigation signal this tool captures is dom.click's own
// hrefBefore/href (see inject.js) - not worth a dedicated column, so this reads the small set of
// successful click results and pulls just those two fields out, unlike listActionsForViz's promise
// of never touching a result body. Bounded by how many clicks a session logs, not by its total rows.
const stmtListClicks = db.prepare(`
  SELECT id, started_at, agent_name, result_json, result_hash
  FROM actions WHERE session_id = ? AND type = 'dom.click' AND ok = 1 ORDER BY id ASC
`);
export function listClickNavigations(sessionId) {
  return stmtListClicks.all(Number(sessionId)).map((r) => {
    let result = null;
    try {
      const json = resolveResultJson(r.result_json, r.result_hash);
      result = json ? JSON.parse(json) : null;
    } catch { /* a damaged result blob just means this click carries no navigation info */ }
    return {
      id: r.id, startedAt: r.started_at, agentName: r.agent_name,
      hrefChanged: !!result?.hrefChanged, hrefBefore: result?.hrefBefore ?? null, href: result?.href ?? null,
    };
  });
}

const stmtSetActionIntent = db.prepare('UPDATE actions SET intent = ?, intent_source = ?, intent_call = ? WHERE id = ? AND session_id = ?');
const INTENT_MAX_CHARS = 600;
// Stores each item's `text` as the why for its action. Idempotent - re-importing the same
// transcript rewrites the same rows - and scoped to the session, so a stray id from another
// session's transcript match can never be labelled here. Returns how many rows were written.
export function setActionIntents(sessionId, items) {
  return withImmediateTx(() => {
    let written = 0;
    for (const item of items ?? []) {
      const text = typeof item?.text === 'string' ? item.text.trim().slice(0, INTENT_MAX_CHARS) : '';
      if (!text || !Number.isFinite(Number(item.actionId))) continue;
      const info = stmtSetActionIntent.run(text, item.source ?? 'transcript', item.callId ?? null, Number(item.actionId), Number(sessionId));
      written += Number(info.changes);
      if (info.changes) markDirtyActionId(item.actionId);
    }
    return written;
  });
}

// ---------- action token-cost report ----------
//
// Every action's full result_json is already stored (logAction above) -
// this is the same substrate a coding agent's own token spend comes from,
// since printResult/session-report put that exact JSON on stdout for it to
// read. A pure SQL aggregate (SUM(LENGTH(...)) GROUP BY type) never
// materializes the actual row content in Node, so running this report costs
// nothing close to what it's measuring - unlike fetching listActions(full)
// and summing client-side, which would re-pay the very bytes being audited.
// LEFT JOIN result_blobs so a deduped row's LOGICAL size (what a caller
// would actually receive/print - identical whether physically stored once
// or N times) is still counted accurately, even though internResult above
// only physically stores it once.
const stmtActionCostByType = db.prepare(`
  SELECT a.type AS type,
    COUNT(*) AS calls,
    SUM(COALESCE(LENGTH(a.result_json), rb.byte_length, 0)) AS resultBytes,
    SUM(COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0)) AS deliveredBytes,
    SUM(COALESCE(LENGTH(a.params_json), pb.byte_length, 0)) AS paramsBytes
  FROM actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash
    LEFT JOIN params_blobs pb ON a.params_hash = pb.hash
  WHERE a.session_id = ? GROUP BY a.type ORDER BY deliveredBytes DESC
`);
const stmtActionCostByTypeAll = db.prepare(`
  SELECT a.type AS type,
    COUNT(*) AS calls,
    SUM(COALESCE(LENGTH(a.result_json), rb.byte_length, 0)) AS resultBytes,
    SUM(COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0)) AS deliveredBytes,
    SUM(COALESCE(LENGTH(a.params_json), pb.byte_length, 0)) AS paramsBytes
  FROM actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash
    LEFT JOIN params_blobs pb ON a.params_hash = pb.hash
  GROUP BY a.type ORDER BY deliveredBytes DESC
`);
// chars/4 - the commonly-cited rough proxy for English/JSON-ish text tokens,
// not a real tokenizer. Good enough to RANK command types against each
// other and spot the outliers; never treat as an exact bill.
export const CHARS_PER_TOKEN_ESTIMATE = 4;

// resultBytes is what was LOGGED (the full result); deliveredBytes is what the caller was
// handed, and estTokens follows delivered - a peeked read costs the peek, not the body.
function toActionCostRow(r) {
  const resultBytes = r.resultBytes || 0;
  const deliveredBytes = r.deliveredBytes ?? resultBytes;
  const paramsBytes = r.paramsBytes || 0;
  return {
    type: r.type,
    calls: r.calls,
    resultBytes,
    deliveredBytes,
    withheldBytes: Math.max(0, resultBytes - deliveredBytes),
    paramsBytes,
    avgResultBytes: r.calls ? Math.round(resultBytes / r.calls) : 0,
    estTokens: Math.round((deliveredBytes + paramsBytes) / CHARS_PER_TOKEN_ESTIMATE),
  };
}

// Cheap single-row running total for the ACTIVE session, read after every
// command completes (see relay.mjs's generic response wrapper) so an
// operator sees cumulative cost build up call-by-call instead of only
// discovering the total after the fact via "token-report" - confirmed real
// gap: a 278K-token idb.snapshot surfaced only in a post-hoc audit, well
// after the CRV session that paid for it was already over. Same
// COALESCE(result_json, blob)/chars-per-4 estimate as getActionCostReport,
// just SUMmed with no GROUP BY - one aggregate row, not one per type.
const ACTION_BYTES_SQL = `COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) + COALESCE(LENGTH(a.params_json), pb.byte_length, 0)`;
const ACTION_BYTES_FROM = `actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash
    LEFT JOIN params_blobs pb ON a.params_hash = pb.hash`;
const stmtSessionTokensSoFar = db.prepare(`SELECT SUM(${ACTION_BYTES_SQL}) AS totalBytes FROM ${ACTION_BYTES_FROM} WHERE a.session_id = ?`);
const stmtActionBytes = db.prepare(`SELECT a.session_id AS sessionId, ${ACTION_BYTES_SQL} AS bytes FROM ${ACTION_BYTES_FROM} WHERE a.id = ?`);
// Read on every reply, so it is a running total: summed once per session, then moved by this process's own
// writes. Another connection's commit (PRAGMA data_version) or a prune drops it.
const sessionByteTotals = new Map();
let byteTotalsVersion = null;
export function getSessionTokensSoFar(sessionId) {
  const version = dataVersion();
  if (version !== byteTotalsVersion) { sessionByteTotals.clear(); byteTotalsVersion = version; }
  const id = Number(sessionId);
  let total = sessionByteTotals.get(id);
  if (total === undefined) {
    total = stmtSessionTokensSoFar.get(id)?.totalBytes || 0;
    sessionByteTotals.set(id, total);
  }
  return Math.round(total / CHARS_PER_TOKEN_ESTIMATE);
}
function addSessionBytes(sessionId, delta) {
  const total = sessionByteTotals.get(Number(sessionId));
  if (total !== undefined) sessionByteTotals.set(Number(sessionId), total + delta);
}

export function getActionCostReport(sessionId) {
  const rows = (sessionId !== undefined && sessionId !== null
    ? stmtActionCostByType.all(Number(sessionId))
    : stmtActionCostByTypeAll.all()
  ).map(toActionCostRow);
  return {
    scope: sessionId !== undefined && sessionId !== null ? { sessionId: Number(sessionId) } : { allSessions: true },
    byType: rows,
    totalCalls: rows.reduce((sum, r) => sum + r.calls, 0),
    totalEstTokens: rows.reduce((sum, r) => sum + r.estTokens, 0),
  };
}

// ---------- repeated-call loop detection ----------
//
// Reads type/params_json/started_at only - never result_json - so spotting
// a real polling loop (the confirmed "eval 1+1 while waiting for boot"
// shape) never itself pays the cost of the heavy results those calls may
// have returned. Consecutive same-type+same-params calls within
// REPEAT_WINDOW_MS of each other count as one loop; a run of 3+ is reported
// (2 identical calls minutes apart is ordinary re-checking, not a loop).
const stmtActionSequence = db.prepare('SELECT type, params_json, params_hash, started_at FROM actions WHERE session_id = ? ORDER BY id ASC');
const REPEAT_WINDOW_MS = 5000;
const REPEAT_MIN_RUN = 3;

export function findRepeatedActionLoops(sessionId) {
  const rows = stmtActionSequence.all(Number(sessionId));
  const loops = [];
  let run = null;
  const flush = () => { if (run && run.count >= REPEAT_MIN_RUN) loops.push({ type: run.type, params: run.params, count: run.count, firstAt: run.firstAt, lastAt: run.lastAt }); };
  for (const r of rows) {
    // params_hash (when set) IS the identity of the params content - same
    // hash means byte-identical params whether or not this particular row
    // was the one that got deduped, so it's a strictly cheaper AND equally
    // correct loop-detection key than the raw JSON string used to be.
    // Falls back to the raw string only for a pre-migration row with no
    // params_hash yet.
    const key = `${r.type}::${r.params_hash ?? r.params_json ?? ''}`;
    const t = new Date(r.started_at).getTime();
    if (run && run.key === key && Number.isFinite(t) && t - run.lastT <= REPEAT_WINDOW_MS) {
      run.count += 1;
      run.lastT = t;
      run.lastAt = r.started_at;
    } else {
      flush();
      const paramsJson = resolveParamsJson(r.params_json, r.params_hash);
      run = { key, type: r.type, params: safeJsonParse(paramsJson, null), count: 1, firstAt: r.started_at, lastAt: r.started_at, lastT: t };
    }
  }
  flush();
  return loops;
}

// ---------- redundant read-call detection ----------
//
// A distinct waste shape from the repeated-loop detector above: not a tight
// poll (same call 3+ times within 5s), but two of the SAME read call (same
// type + same target - store for idb.dump, selector for dom.query) spaced
// minutes apart in the same session, whose RESULT never actually changed in
// between - "did I already know this" re-checking, the exact case the
// same-session read-result cache (relay.mjs's readResultCache) now also
// short-circuits going forward. This function looks BACKWARD at what
// already happened (useful even for a session that predates that cache, or
// ran with mutating commands the cache correctly treats as invalidating).
// Only two read types worth this (idb.dump/dom.query are the #1 and #3
// all-time cost offenders per getActionCostReport) - net.log/console.log
// are inherently append-only ring buffers where "same result twice" is not
// a meaningful redundancy signal.
const REDUNDANCY_CHECK_TYPES = new Set(['idb.dump', 'dom.query']);
const stmtActionsForRedundancy = db.prepare(
  "SELECT id, type, params_json, params_hash, result_json, result_hash, started_at FROM actions WHERE session_id = ? AND type IN ('idb.dump','dom.query') ORDER BY id ASC",
);

function redundancyKey(type, paramsJson) {
  if (!paramsJson) return '';
  try {
    const p = JSON.parse(paramsJson);
    if (type === 'idb.dump') return p.store ?? '';
    if (type === 'dom.query') return p.selector ?? '';
  } catch { /* fall through to the raw string below */ }
  return paramsJson;
}

function hashResultJson(resultJson) {
  return crypto.createHash('sha256').update(resultJson ?? '').digest('hex');
}

export function findRedundantCalls(sessionId) {
  const rows = stmtActionsForRedundancy.all(Number(sessionId));
  const lastByKey = new Map(); // `${type}::${key}` -> { hash, actionId, at }
  const redundant = [];
  for (const r of rows) {
    // params_json is NULL for a deduped row (see params_blobs) - resolve it
    // first so redundancyKey still sees the real store/selector, not a
    // blank target.
    const paramsJson = resolveParamsJson(r.params_json, r.params_hash);
    const target = redundancyKey(r.type, paramsJson);
    const key = `${r.type}::${target}`;
    // result_hash is already computed once at write time (logAction's
    // internResult) - reuse it directly instead of re-hashing the full
    // result content here. Only a pre-migration row (result_hash NULL,
    // result_json still the full legacy content) falls back to hashing.
    // Pruned actions have both result_hash and result_json set to NULL; skip them so
    // they are never hashed to sha256('') and falsely flagged as redundant repeats.
    if (!r.result_hash && r.result_json == null) continue;
    const hash = r.result_hash || hashResultJson(r.result_json);
    const prev = lastByKey.get(key);
    if (prev && prev.hash === hash) {
      redundant.push({ type: r.type, target, actionId: r.id, repeatsActionId: prev.actionId, at: r.started_at });
    }
    lastByKey.set(key, { hash, actionId: r.id, at: r.started_at });
  }
  return redundant;
}

// ---------- token cost by target (store/selector), not just by type ----------
//
// getActionCostReport groups by TYPE only - "idb.dump costs 90K tokens
// total" doesn't say WHICH store. Reuses redundancyKey (above) to extract
// the same store/selector target findRedundantCalls already keys on, so a
// caller sees "store X dumped 40x, 90K tokens" instead of having to guess
// which store inside "idb.dump" is the actual hotspot. Byte lengths only
// (LENGTH(...) in SQL) - never fetches full result_json here, same
// no-re-paying-the-bytes-being-measured discipline as getActionCostReport.
const stmtActionsForTargetCost = db.prepare(
  "SELECT a.type AS type, COALESCE(a.params_json, pb.json) AS params_json, COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) AS resultBytes, COALESCE(LENGTH(a.params_json), pb.byte_length, 0) AS paramsBytes FROM actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash LEFT JOIN params_blobs pb ON a.params_hash = pb.hash WHERE a.session_id = ? AND a.type IN ('idb.dump','dom.query') ORDER BY a.id ASC",
);
const stmtActionsForTargetCostAll = db.prepare(
  "SELECT a.type AS type, COALESCE(a.params_json, pb.json) AS params_json, COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) AS resultBytes, COALESCE(LENGTH(a.params_json), pb.byte_length, 0) AS paramsBytes FROM actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash LEFT JOIN params_blobs pb ON a.params_hash = pb.hash WHERE a.type IN ('idb.dump','dom.query') ORDER BY a.id ASC",
);

export function getActionCostByTarget(sessionId) {
  const rows = sessionId !== undefined && sessionId !== null
    ? stmtActionsForTargetCost.all(Number(sessionId))
    : stmtActionsForTargetCostAll.all();
  const byTarget = new Map(); // `${type}::${target}` -> accumulator
  for (const r of rows) {
    // params_json here is already resolved via the pb JOIN above (SQL-side,
    // no need for resolveParamsJson in JS).
    const target = redundancyKey(r.type, r.params_json);
    const key = `${r.type}::${target}`;
    const cur = byTarget.get(key) || { type: r.type, target, calls: 0, resultBytes: 0, paramsBytes: 0 };
    cur.calls += 1;
    cur.resultBytes += r.resultBytes;
    cur.paramsBytes += r.paramsBytes;
    byTarget.set(key, cur);
  }
  return [...byTarget.values()]
    .map((r) => {
      const estTokens = Math.round((r.resultBytes + r.paramsBytes) / CHARS_PER_TOKEN_ESTIMATE);
      return {
        ...r,
        avgResultBytes: r.calls ? Math.round(r.resultBytes / r.calls) : 0,
        estTokens,
        avgEstTokens: r.calls ? Math.round(estTokens / r.calls) : 0,
      };
    })
    .sort((a, b) => b.estTokens - a.estTokens);
}

// A "biggest single target" in getActionCostByTarget above is often big BECAUSE it keeps
// failing and getting retried, not just because it's naturally verbose - but that table has
// no failure signal of its own to say so. All-time, same type set (idb.dump/dom.query) and
// same redundancyKey grouping so a caller can join on `${type}::${target}` directly. Capped
// at 10 error strings per target (joined into one match call by the caller) - a known-issue
// signature either matches within the first handful of repeats or it doesn't.
const stmtActionFailuresForTarget = db.prepare(
  "SELECT a.type AS type, COALESCE(a.params_json, pb.json) AS params_json, a.error AS error FROM actions a LEFT JOIN params_blobs pb ON a.params_hash = pb.hash WHERE a.type IN ('idb.dump','dom.query') AND a.ok = 0 ORDER BY a.id ASC",
);
// byType (getActionCostReport) covers every dispatchable type, not just idb.dump/dom.query -
// a failing eval/net.log/console.log/idb.put/timeout.verify loop drives up its own spend row
// exactly the same way, but stmtActionFailuresForTarget above can't see it (no meaningful
// target to group on for those types via redundancyKey). Grouped by type ALONE so it can join
// on report.byType's own key, same 10-error cap and same all-time scope as the target version.
const stmtActionFailuresForType = db.prepare(
  "SELECT type, error FROM actions WHERE ok = 0 ORDER BY id ASC",
);
export function getActionFailureTextsByType() {
  const byType = new Map(); // type -> error text[]
  for (const r of stmtActionFailuresForType.all()) {
    if (!r.error) continue;
    const list = byType.get(r.type) ?? [];
    if (list.length < 10) list.push(r.error);
    byType.set(r.type, list);
  }
  return byType;
}

export function getActionFailureTextsByTarget() {
  const byTarget = new Map(); // `${type}::${target}` -> error text[]
  for (const r of stmtActionFailuresForTarget.all()) {
    if (!r.error) continue;
    const target = redundancyKey(r.type, r.params_json);
    const key = `${r.type}::${target}`;
    const list = byTarget.get(key) ?? [];
    if (list.length < 10) list.push(r.error);
    byTarget.set(key, list);
  }
  return byTarget;
}

// ---------- token cost by macro (which CRV phase actually cost what) ----------
//
// getActionCostReport groups by command TYPE across the whole session -
// "idb.snapshot cost 90K tokens total" doesn't say which macro/CRV phase
// those calls belonged to. Every macro-replayed action is logged with
// params.macroId (see the macro replay route) - group on that instead, and
// bucket everything else (ad-hoc, non-macro calls) under macroId: null so
// the totals still foot to getActionCostReport's own totalEstTokens for the
// same session.
const stmtActionsForMacroCost = db.prepare(
  "SELECT COALESCE(a.params_json, pb.json) AS params_json, COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) AS resultBytes, COALESCE(LENGTH(a.params_json), pb.byte_length, 0) AS paramsBytes FROM actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash LEFT JOIN params_blobs pb ON a.params_hash = pb.hash WHERE a.session_id = ? ORDER BY a.id ASC",
);

export function getActionCostByMacro(sessionId) {
  const rows = stmtActionsForMacroCost.all(Number(sessionId));
  const byMacro = new Map(); // macroId (or null) -> accumulator
  for (const r of rows) {
    let macroId = null;
    if (r.params_json) {
      try { macroId = JSON.parse(r.params_json)?.macroId ?? null; } catch { /* leave as null */ }
    }
    const cur = byMacro.get(macroId) || { macroId, calls: 0, resultBytes: 0, paramsBytes: 0 };
    cur.calls += 1;
    cur.resultBytes += r.resultBytes;
    cur.paramsBytes += r.paramsBytes;
    byMacro.set(macroId, cur);
  }
  return [...byMacro.values()]
    .map((r) => {
      const macro = r.macroId !== null ? stmtGetMacro.get(Number(r.macroId)) : null;
      return {
        macroId: r.macroId,
        macroName: macro ? macro.name : r.macroId === null ? '(ad-hoc, not part of a macro replay)' : `(deleted macro #${r.macroId})`,
        calls: r.calls,
        estTokens: Math.round((r.resultBytes + r.paramsBytes) / CHARS_PER_TOKEN_ESTIMATE),
      };
    })
    .sort((a, b) => b.estTokens - a.estTokens);
}

// ---------- token cost by narrated intent (which REASON cost the most) ----------
//
// byType/byTarget/byMacro all rank WHAT was called; neither says WHY. intent-import.mjs already
// recovers the agent's own narration from its transcript and writes it onto the actions it
// produced (see the intent/intent_source columns above) - one narrated call's window can cover
// several logged actions (a strict-CRV click logs a before snapshot, the click, an after snapshot
// and a diff, all under one narration), so grouping by the exact intent text collapses those into
// one row, and collapses a repeated verification narration ("checking the save wrote a row") back
// to one line too. Actions with no intent (predates import, or the transcript never covered them)
// bucket under intent: null - same shape as byMacro's null-macroId bucket. Session-scoped only:
// a narrated reason is inherently one session's own words, not a cross-session category.
const stmtActionsForIntentCost = db.prepare(
  "SELECT a.intent AS intent, COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) AS resultBytes, COALESCE(LENGTH(a.params_json), pb.byte_length, 0) AS paramsBytes FROM actions a LEFT JOIN result_blobs rb ON a.result_hash = rb.hash LEFT JOIN params_blobs pb ON a.params_hash = pb.hash WHERE a.session_id = ? ORDER BY a.id ASC",
);

export function getActionCostByIntent(sessionId) {
  const rows = stmtActionsForIntentCost.all(Number(sessionId));
  const byIntent = new Map(); // intent text (or null) -> accumulator
  for (const r of rows) {
    const intent = r.intent || null;
    const cur = byIntent.get(intent) || { intent, calls: 0, resultBytes: 0, paramsBytes: 0 };
    cur.calls += 1;
    cur.resultBytes += r.resultBytes;
    cur.paramsBytes += r.paramsBytes;
    byIntent.set(intent, cur);
  }
  return [...byIntent.values()]
    .map((r) => ({
      intent: r.intent ?? '(no narrated intent - action predates transcript import, or the transcript did not cover it)',
      calls: r.calls,
      estTokens: Math.round((r.resultBytes + r.paramsBytes) / CHARS_PER_TOKEN_ESTIMATE),
    }))
    .sort((a, b) => b.estTokens - a.estTokens);
}

// ---------- token cost trend across sessions sharing a tag ----------
//
// A single session's own token-report (getActionCostReport above) can only
// ever answer "how much did THIS session cost" - it can't say whether a
// repeated shape of work (this project's own round-1/round-2/... CRV
// convention, tracked via session tags) is getting cheaper or more wasteful
// each time it's repeated. One row per session (LEFT JOIN so a session with
// zero actions still appears, at 0 tokens, rather than vanishing) - the
// caller (dashboard) does the tag-matching/grouping client-side, since
// "which tag to trend on" is a per-viewer choice (the currently open
// session's own tags), not something this function should guess.
const stmtSessionTokenTotals = db.prepare(`
  SELECT s.id AS sessionId, s.goal AS goal, s.tags AS tagsJson, s.started_at AS startedAt, s.token_budget AS tokenBudget,
    SUM(COALESCE(a.delivered_bytes, LENGTH(a.result_json), rb.byte_length, 0) + COALESCE(LENGTH(a.params_json), pb.byte_length, 0)) AS totalBytes
  FROM sessions s LEFT JOIN actions a ON a.session_id = s.id LEFT JOIN result_blobs rb ON a.result_hash = rb.hash
    LEFT JOIN params_blobs pb ON a.params_hash = pb.hash
  GROUP BY s.id ORDER BY s.id ASC
`);

export function getSessionTokenTotals() {
  return stmtSessionTokenTotals.all().map((r) => ({
    sessionId: r.sessionId,
    goal: r.goal,
    tags: safeJsonParse(r.tagsJson, []),
    startedAt: r.startedAt,
    tokenBudget: r.tokenBudget ?? null,
    totalEstTokens: Math.round((r.totalBytes || 0) / CHARS_PER_TOKEN_ESTIMATE),
  }));
}

const stmtListAllActions = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
  ORDER BY a.id ASC
`);
const stmtListAllActionsSlim = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json,
         CASE WHEN a.type = 'idb.diff' THEN COALESCE(a.result_json, rb.json) ELSE NULL END AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.type = 'idb.diff' AND a.result_json IS NULL AND a.result_hash = rb.hash
  ORDER BY a.id ASC
`);
const stmtCountActions = db.prepare('SELECT COUNT(*) AS n FROM actions');
export function countActions() { return stmtCountActions.get().n; }
const stmtCountActionsFrom = db.prepare('SELECT COUNT(*) AS n FROM actions WHERE id >= ?');
export function countActionsFrom(minId) { return stmtCountActionsFrom.get(Number(minId) || 0).n; }
const stmtNthNewestActionId = db.prepare('SELECT id FROM actions ORDER BY id DESC LIMIT 1 OFFSET ?');
// The id the newest `n` actions start at (0 = there are no more than n).
export function newestActionsStartId(n) { return stmtNthNewestActionId.get(n - 1)?.id ?? 0; }
const stmtListActionsFromId = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE a.id >= ? ORDER BY a.id ASC
`);
const stmtListActionsFromIdSlim = db.prepare(`
  SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json,
         CASE WHEN a.type = 'idb.diff' THEN COALESCE(a.result_json, rb.json) ELSE NULL END AS _result_json
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.type = 'idb.diff' AND a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE a.id >= ? ORDER BY a.id ASC
`);
export function listAllActionsFrom(minId, { slim = false } = {}) {
  const rows = (slim ? stmtListActionsFromIdSlim : stmtListActionsFromId).all(Number(minId) || 0);
  return hydrateAnalyticsActions(rows, { slim });
}

// The same rows for an explicit id list (the change feed above), in id order.
export function listAllActionsByIds(ids, { slim = false } = {}) {
  const out = [];
  const list = [...new Set((ids ?? []).map(Number).filter(Number.isFinite))];
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const marks = chunk.map(() => '?').join(',');
    const sql = slim
      ? `SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json,
                CASE WHEN a.type = 'idb.diff' THEN COALESCE(a.result_json, rb.json) ELSE NULL END AS _result_json
         FROM actions a
         LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
         LEFT JOIN result_blobs rb ON a.type = 'idb.diff' AND a.result_json IS NULL AND a.result_hash = rb.hash
         WHERE a.id IN (${marks}) ORDER BY a.id ASC`
      : `SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
         FROM actions a
         LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
         LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
         WHERE a.id IN (${marks}) ORDER BY a.id ASC`;
    out.push(...db.prepare(sql).all(...chunk));
  }
  return hydrateAnalyticsActions(out, { slim });
}

export function listAllActions({ slim = false } = {}) {
  return hydrateAnalyticsActions((slim ? stmtListAllActionsSlim : stmtListAllActions).all(), { slim });
}

function hydrateAnalyticsActions(rows, { slim = false } = {}) {
  const actions = [];
  let skipped = 0;
  for (const r of rows) {
    try {
      const { _params_json: paramsJson, _result_json: resultJson, ...rest } = r;
      const result = (slim && rest.type !== 'idb.diff') ? null : (resultJson ? JSON.parse(resultJson) : null);
      const redact = HEAVY_ACTION_RESULT_REDACTORS[rest.type];
      actions.push({
        ...rest,
        params: paramsJson ? JSON.parse(paramsJson) : null,
        result: redact ? redact(result) : result,
      });
    } catch {
      skipped += 1;
    }
  }
  return { actions, skipped };
}

// SQL-side search across sessions/actions without hydrating multi-MB screenshot base64 blobs into JS.
const stmtSearchActions = db.prepare(`
  SELECT s.id AS sessionId, s.goal AS sessionGoal, s.status AS sessionStatus,
         a.id AS actionId, a.type AS type, a.ok AS ok, a.started_at AS startedAt,
         a.error AS error,
         COALESCE(a.params_json, pb.json, '') AS paramsText,
         CASE WHEN a.type = 'dom.screenshot' THEN '' ELSE COALESCE(a.result_json, rb.json, '') END AS resultText
  FROM actions a
  JOIN sessions s ON s.id = a.session_id
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  LEFT JOIN result_blobs rb ON a.type != 'dom.screenshot' AND a.result_json IS NULL AND a.result_hash = rb.hash
  WHERE INSTR(LOWER(a.type), ?) > 0
     OR INSTR(LOWER(COALESCE(a.error, '')), ?) > 0
     OR INSTR(LOWER(COALESCE(a.params_json, pb.json, '')), ?) > 0
     OR (a.type != 'dom.screenshot' AND INSTR(LOWER(COALESCE(a.result_json, rb.json, '')), ?) > 0)
  ORDER BY s.id DESC, a.id DESC
  LIMIT ?
`);
const FTS_TEXT_CAP = 16384;
let ftsEnabled = false;
let ftsBackfilled = false;
let stmtFtsInsert = null;
let stmtFtsDelete = null;
let stmtFtsCount = null;
let stmtSearchActionsFts = null;

try {
  const createFts = `CREATE VIRTUAL TABLE IF NOT EXISTS actions_fts USING fts5(type, error, params_text, result_text, tokenize='trigram', content='', contentless_delete=1)`;
  // An older index stored its own copy of the text. It only ever answers MATCH (rows come from actions), so
  // it is dropped and rebuilt without one; ensureFtsBackfilled() refills it on the first search.
  withImmediateTx(() => {
    const existing = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'actions_fts'").get()?.sql;
    if (existing && !existing.includes('contentless_delete')) db.exec('DROP TABLE actions_fts');
    db.exec(createFts);
  });
  stmtFtsInsert = db.prepare('INSERT OR REPLACE INTO actions_fts (rowid, type, error, params_text, result_text) VALUES (?, ?, ?, ?, ?)');
  stmtFtsDelete = db.prepare('DELETE FROM actions_fts WHERE rowid = ?');
  stmtFtsCount = db.prepare('SELECT COUNT(*) AS n FROM actions_fts');
  stmtSearchActionsFts = db.prepare(`
    SELECT s.id AS sessionId, s.goal AS sessionGoal, s.status AS sessionStatus,
           a.id AS actionId, a.type AS type, a.ok AS ok, a.started_at AS startedAt,
           a.error AS error,
           COALESCE(a.params_json, pb.json, '') AS paramsText,
           CASE WHEN a.type = 'dom.screenshot' THEN '' ELSE COALESCE(a.result_json, rb.json, '') END AS resultText
    FROM actions_fts f
    JOIN actions a ON a.id = f.rowid
    JOIN sessions s ON s.id = a.session_id
    LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
    LEFT JOIN result_blobs rb ON a.type != 'dom.screenshot' AND a.result_json IS NULL AND a.result_hash = rb.hash
    WHERE actions_fts MATCH ?
    ORDER BY s.id DESC, a.id DESC
    LIMIT ?
  `);
  ftsEnabled = true;
} catch {
  ftsEnabled = false;
}

function ftsClip(text) {
  if (!text) return '';
  return text.length > FTS_TEXT_CAP ? text.slice(0, FTS_TEXT_CAP) : text;
}

function ftsIndexAction(id, type, error, paramsJson, resultJson) {
  if (!ftsEnabled) return;
  try {
    stmtFtsInsert.run(
      Number(id),
      type ?? '',
      ftsClip(error ?? ''),
      ftsClip(paramsJson ?? ''),
      type === 'dom.screenshot' ? '' : ftsClip(resultJson ?? ''),
    );
  } catch { /* best-effort index */ }
}

function ensureFtsBackfilled() {
  if (!ftsEnabled || ftsBackfilled) return;
  ftsBackfilled = true;
  try {
    const ftsRows = stmtFtsCount.get()?.n ?? 0;
    const totalActions = countActions();
    if (ftsRows >= totalActions) return;
    const missing = db.prepare(`
      SELECT a.id, a.type, a.error,
             COALESCE(a.params_json, pb.json, '') AS paramsText,
             CASE WHEN a.type = 'dom.screenshot' THEN '' ELSE COALESCE(a.result_json, rb.json, '') END AS resultText
      FROM actions a
      LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
      LEFT JOIN result_blobs rb ON a.type != 'dom.screenshot' AND a.result_json IS NULL AND a.result_hash = rb.hash
      WHERE a.id NOT IN (SELECT rowid FROM actions_fts)
    `).all();
    if (!missing.length) return;
    withImmediateTx(() => {
      for (const r of missing) ftsIndexAction(r.id, r.type, r.error, r.paramsText, r.resultText);
    });
  } catch { /* fallback remains active */ }
}

function formatSearchRow(r, q) {
  const haystack = [r.type, r.paramsText, r.resultText, r.error].filter(Boolean).join(' ');
  const idx = haystack.toLowerCase().indexOf(q);
  const snippet = idx >= 0
    ? haystack.slice(Math.max(0, idx - 40), idx + q.length + 80)
    : haystack.slice(0, 120);
  return {
    sessionId: r.sessionId,
    sessionGoal: r.sessionGoal,
    sessionStatus: r.sessionStatus,
    actionId: r.actionId,
    type: r.type,
    ok: r.ok,
    startedAt: r.startedAt,
    snippet,
  };
}

export function searchActions(query, { limit = 200 } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  if (ftsEnabled && q.length >= 3) {
    ensureFtsBackfilled();
    try {
      const ftsQuery = `"${q.replace(/"/g, '""')}"`;
      return stmtSearchActionsFts.all(ftsQuery, lim).map((r) => formatSearchRow(r, q));
    } catch { /* fall through to INSTR scan */ }
  }
  return stmtSearchActions.all(q, q, q, q, lim).map((r) => formatSearchRow(r, q));
}

// ---------- state snapshots ----------

const stmtInsertSnapshot = db.prepare(`
  INSERT INTO state_snapshots (session_id, action_id, taken_at, counts_json, stores_json, byte_size, agent_name, golden_name, content_hash, served_from_snapshot_id, where_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetSnapshot = db.prepare('SELECT * FROM state_snapshots WHERE id = ?');
// content_hash / served_from_snapshot_id / where_json ride along (cheap columns, no stores blob) so
// the state-machine view can tell "same state again" from "new state" without opening a snapshot.
const stmtListSnapshots = db.prepare('SELECT id, session_id, action_id, taken_at, counts_json, byte_size, agent_name, golden_name, content_hash, served_from_snapshot_id, where_json FROM state_snapshots WHERE session_id = ? ORDER BY id DESC');
const stmtGetGoldenSnapshot = db.prepare('SELECT * FROM state_snapshots WHERE golden_name = ? ORDER BY id DESC LIMIT 1');
// Cross-session by design, same as findCachedDiff below - the exact same
// live-tab state re-snapshotted (a pre/post pair around a no-op action, a
// stability-confirming poll) is a real, observed shape, not hypothetical.
// Only matches an ORIGINAL (served_from_snapshot_id IS NULL) row, same
// no-chaining discipline as findCachedDiff.
const stmtFindSnapshotByContentHash = db.prepare(
  'SELECT id, stores_json FROM state_snapshots WHERE content_hash = ? AND served_from_snapshot_id IS NULL ORDER BY id DESC LIMIT 1',
);

export function saveSnapshot({ sessionId, actionId, stores, agentName, goldenName, where }) {
  const takenAt = new Date().toISOString();
  const whereJson = where && typeof where === 'object' ? JSON.stringify(where) : null;
  const logicalStoresJson = JSON.stringify(stores);
  const contentHash = crypto.createHash('sha256').update(logicalStoresJson).digest('hex');
  const counts = {};
  for (const [name, entry] of Object.entries(stores)) counts[name] = Array.isArray(entry?.rows) ? entry.rows.length : 0;

  return withImmediateTx(() => {
    const existing = stmtFindSnapshotByContentHash.get(contentHash);
    if (existing) {
      const info = stmtInsertSnapshot.run(sessionId, actionId ?? null, takenAt, JSON.stringify(counts), '', logicalStoresJson.length, agentName ?? 'default', goldenName ?? null, contentHash, existing.id, whereJson);
      return { id: Number(info.lastInsertRowid), takenAt, counts, byteSize: logicalStoresJson.length, agentName: agentName ?? 'default', goldenName: goldenName ?? null, contentHash, ...(where ? { where } : {}) };
    }

    const refs = {};
    let columnDictBytesSaved = 0;
    for (const [name, entry] of Object.entries(stores)) {
      const rows = Array.isArray(entry?.rows) ? entry.rows : [];
      const colDict = buildColumnDictionary(rows);
      const rowsForStorage = colDict ? colDict.rows : rows;
      if (colDict) columnDictBytesSaved += colDict.bytesSaved;
      refs[name] = { rowHashes: rowsForStorage.map((row) => internSnapshotRow(JSON.stringify(row))) };
      if (entry && Object.prototype.hasOwnProperty.call(entry, 'keyPath') && entry.keyPath !== undefined) {
        refs[name].keyPath = entry.keyPath;
      }
      if (colDict) refs[name].dict = colDict.dict;
      if (entry?.format !== undefined) refs[name].format = entry.format;
    }
    if (columnDictBytesSaved > 0) stmtBumpColumnDictSavings.run(columnDictBytesSaved);
    const refsJson = JSON.stringify(refs);
    const info = stmtInsertSnapshot.run(sessionId, actionId ?? null, takenAt, JSON.stringify(counts), refsJson, logicalStoresJson.length, agentName ?? 'default', goldenName ?? null, contentHash, null, whereJson);
    return { id: Number(info.lastInsertRowid), takenAt, counts, byteSize: logicalStoresJson.length, agentName: agentName ?? 'default', goldenName: goldenName ?? null, contentHash, ...(where ? { where } : {}) };
  });
}

// Read-side counterpart to the snapshot-level dedup above - a row whose own
// stores_json is '' (served_from_snapshot_id set) fetches the ORIGINAL
// row's stores_json instead. Named distinctly from resolveSnapshotRow above
// (that one resolves a single ROW by hash; this resolves a whole
// SNAPSHOT's reference list by pointer) - different granularity, easy to
// confuse otherwise.
function resolveSnapshotStoresJson(row) {
  if (row.stores_json !== '' || !row.served_from_snapshot_id) return row.stores_json;
  return stmtGetSnapshot.get(row.served_from_snapshot_id)?.stores_json ?? row.stores_json;
}

export function getSnapshot(id) {
  const row = stmtGetSnapshot.get(Number(id));
  if (!row) throw new Error(`no such snapshot: ${id}`);
  return { ...row, counts: JSON.parse(row.counts_json), stores: resolveStores(resolveSnapshotStoresJson(row)), where: row.where_json ? JSON.parse(row.where_json) : undefined };
}

export function listSnapshots(sessionId) {
  return stmtListSnapshots.all(Number(sessionId)).map((r) => ({ ...r, counts: JSON.parse(r.counts_json) }));
}

// Latest-tagged-wins lookup - a golden snapshot is identified by name, not
// id, so callers never need to remember/relay an id across sessions.
export function getGoldenSnapshot(name) {
  const row = stmtGetGoldenSnapshot.get(name);
  if (!row) throw new Error(`no such golden snapshot: ${name}`);
  return { ...row, counts: JSON.parse(row.counts_json), stores: resolveStores(resolveSnapshotStoresJson(row)), where: row.where_json ? JSON.parse(row.where_json) : undefined };
}

const stmtSnapshotDedupSavings = db.prepare(`
  SELECT COUNT(*) AS dedupedCount, SUM(LENGTH(orig.stores_json)) AS bytesSaved
  FROM state_snapshots sd JOIN state_snapshots orig ON sd.served_from_snapshot_id = orig.id
`);
export function getSnapshotDedupSavings() {
  const row = stmtSnapshotDedupSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return { dedupedCount: row.dedupedCount || 0, bytesSaved, estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE) };
}

// ---------- state diffs ----------

const stmtInsertDiff = db.prepare(`
  INSERT INTO state_diffs (session_id, action_id, snapshot_from_id, snapshot_to_id, computed_at, summary_json, diff_json, diff_hash, served_from_diff_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetDiff = db.prepare('SELECT * FROM state_diffs WHERE id = ?');
const stmtListDiffs = db.prepare('SELECT id, session_id, action_id, snapshot_from_id, snapshot_to_id, computed_at, summary_json, served_from_diff_id FROM state_diffs WHERE session_id = ? ORDER BY id DESC');
// Two snapshots with matching content_hash produce the SAME diff no matter
// their own ids - if this exact (fromHash, toHash) pair was already
// diffed, reuse that result instead of recomputing (computeDiff is cheap,
// but the caller - suite run's diff-golden step - paying to receive and
// print an identical multi-KB diff every single re-run is the real waste,
// same shape as findRedundantCalls above but for diffs instead of reads).
const stmtFindDiffByContentHash = db.prepare(`
  SELECT sd.* FROM state_diffs sd
  JOIN state_snapshots sa ON sd.snapshot_from_id = sa.id
  JOIN state_snapshots sb ON sd.snapshot_to_id = sb.id
  WHERE sa.content_hash = ? AND sb.content_hash = ? AND sd.served_from_diff_id IS NULL
  ORDER BY sd.id DESC LIMIT 1
`);

// Read-side counterpart to internResult's '' sentinel (diff_json is NOT
// NULL, same convention as resolveVerityResultJson/resolveTextEmptySentinel
// elsewhere in this file).
function resolveDiffJson(diffJson, diffHash) {
  if (diffJson) return diffJson;
  if (!diffHash) return diffJson;
  return stmtGetResultBlob.get(diffHash)?.json ?? diffJson;
}

export function saveDiff({ sessionId, actionId, fromId, toId, summary, diff, servedFromDiffId }) {
  const computedAt = new Date().toISOString();
  const diffJson = JSON.stringify(diff);
  const summaryJson = JSON.stringify(summary);
  return withImmediateTx(() => {
    const interned = internResult(diffJson);
    const info = stmtInsertDiff.run(sessionId, actionId ?? null, fromId, toId, computedAt, summaryJson, '', interned.hash, servedFromDiffId ?? null);
    return { id: Number(info.lastInsertRowid), computedAt, summary, diff, servedFromDiffId: servedFromDiffId ?? null };
  });
}

// Only matches against an ORIGINAL (non-cached) diff - chains of
// cache-serving-a-cache never happen, so cachedFromDiffId always points at
// a diff that genuinely ran computeDiff.
export function findCachedDiff(fromContentHash, toContentHash) {
  if (!fromContentHash || !toContentHash) return null;
  const row = stmtFindDiffByContentHash.get(fromContentHash, toContentHash);
  if (!row) return null;
  const raw = resolveDiffJson(row.diff_json, row.diff_hash);
  if (!raw) return null;
  return { id: row.id, summary: JSON.parse(row.summary_json), diff: JSON.parse(raw) };
}

const stmtGoldenDiffCacheSavings = db.prepare(`
  SELECT COUNT(*) AS cacheHits, SUM(rb.byte_length) AS bytesSaved
  FROM state_diffs sd JOIN result_blobs rb ON sd.diff_hash = rb.hash
  WHERE sd.served_from_diff_id IS NOT NULL
`);
export function getGoldenDiffCacheSavings() {
  const row = stmtGoldenDiffCacheSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return { cacheHits: row.cacheHits || 0, bytesSaved, estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE) };
}

export function getDiff(id) {
  const row = stmtGetDiff.get(Number(id));
  if (!row) throw new Error(`no such diff: ${id}`);
  const raw = resolveDiffJson(row.diff_json, row.diff_hash);
  return { ...row, summary: JSON.parse(row.summary_json), diff: raw ? JSON.parse(raw) : {} };
}

export function listDiffs(sessionId) {
  return stmtListDiffs.all(Number(sessionId)).map((r) => ({ ...r, summary: JSON.parse(r.summary_json) }));
}

// ---------- Q&A ----------

const stmtInsertQA = db.prepare(`
  INSERT INTO qa_log (session_id, action_id, question, context_json, answer, error, asked_at, answered_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtListQA = db.prepare('SELECT * FROM qa_log WHERE session_id = ? ORDER BY id DESC');

export function saveQA({ sessionId, actionId, question, context, answer, error, askedAt, answeredAt }) {
  const info = stmtInsertQA.run(sessionId, actionId ?? null, question, JSON.stringify(context), answer ?? null, error ?? null, askedAt, answeredAt ?? null);
  return Number(info.lastInsertRowid);
}

export function listQA(sessionId) {
  return stmtListQA.all(Number(sessionId)).map((r) => ({ ...r, context: JSON.parse(r.context_json) }));
}

// ---------- console / network capture ----------
//
// High-frequency, batched from the page (see tools/web-scout/inject.js) -
// each flushed batch is inserted inside ONE transaction, never one INSERT
// per entry (DatabaseSync is synchronous; N autocommit inserts back-to-back
// would block the whole event loop, including concurrent /command HTTP
// handling, for the duration of a bursty page's capture). Unlike actions/
// snapshots, these two tables are NOT pruned - same no-pruning convention,
// but a meaningfully higher volume profile; documented in README.

const stmtInsertConsole = db.prepare(`
  INSERT INTO console_entries (session_id, agent_name, level, message, message_hash, stack, stack_hash, occurred_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtListConsole = db.prepare(`
  SELECT c.*, CASE WHEN c.message = '' AND c.message_hash IS NOT NULL THEN COALESCE(tm.text, c.message) ELSE c.message END AS _message,
         COALESCE(c.stack, ts.text) AS _stack
  FROM console_entries c
  LEFT JOIN text_blobs tm ON c.message = '' AND c.message_hash = tm.hash
  LEFT JOIN text_blobs ts ON c.stack IS NULL AND c.stack_hash = ts.hash
  WHERE c.session_id = ? ORDER BY c.id DESC
`);
const stmtListConsoleLimit = db.prepare(`
  SELECT c.*, CASE WHEN c.message = '' AND c.message_hash IS NOT NULL THEN COALESCE(tm.text, c.message) ELSE c.message END AS _message,
         COALESCE(c.stack, ts.text) AS _stack
  FROM console_entries c
  LEFT JOIN text_blobs tm ON c.message = '' AND c.message_hash = tm.hash
  LEFT JOIN text_blobs ts ON c.stack IS NULL AND c.stack_hash = ts.hash
  WHERE c.session_id = ? ORDER BY c.id DESC LIMIT ?
`);

function hydrateConsoleEntry(r) {
  const { _message, _stack, ...rest } = r;
  return {
    ...rest,
    message: _message !== undefined ? _message : resolveTextEmptySentinel(rest.message, rest.message_hash),
    stack: _stack !== undefined ? _stack : resolveTextNullSentinel(rest.stack, rest.stack_hash),
  };
}

// Each entry gets its own savepoint: a row the schema refuses is dropped alone (text_blobs ref counts
// included), never the rest of the batch.
function insertEachEntry(entries, insertOne) {
  let skipped = 0;
  let error = null;
  withImmediateTx(() => {
    for (const e of entries) {
      db.exec('SAVEPOINT capture_entry');
      try {
        insertOne(e);
      } catch (err) {
        db.exec('ROLLBACK TO capture_entry');
        skipped += 1;
        error ??= err.message;
      }
      db.exec('RELEASE capture_entry');
    }
  });
  return { inserted: entries.length - skipped, skipped, error };
}

export function insertConsoleEntries(sessionId, agentName, entries) {
  return insertEachEntry(entries, (e) => {
      const msgInterned = internText(e.message ?? '');
      const stackHash = e.stack ? internText(e.stack).hash : null;
      stmtInsertConsole.run(sessionId, agentName ?? 'default', e.level, '', msgInterned.hash, null, stackHash, e.at);
  });
}

export function listConsoleEntries(sessionId, { limit } = {}) {
  const lim = Number.isFinite(limit) && limit > 0 ? Number(limit) : -1;
  const rows = lim > 0 ? stmtListConsoleLimit.all(Number(sessionId), lim) : stmtListConsole.all(Number(sessionId));
  return rows.map(hydrateConsoleEntry);
}

// Created here, not with the other indexes below: the two all-session failure queries name them (INDEXED BY),
// which the planner otherwise ignores in favour of a full scan.
db.exec(`
CREATE INDEX IF NOT EXISTS idx_console_failed ON console_entries(session_id, id) WHERE level IN ('error','uncaught','unhandledrejection');
CREATE INDEX IF NOT EXISTS idx_net_failed ON net_entries(session_id, id) WHERE (status IS NOT NULL AND status >= 400) OR error IS NOT NULL;
`);
const stmtListFailedConsole = db.prepare(`
  SELECT c.id, c.session_id, c.level,
         CASE WHEN c.message = '' AND c.message_hash IS NOT NULL THEN COALESCE(tm.text, c.message) ELSE c.message END AS message,
         c.message_hash, c.occurred_at
  FROM console_entries c INDEXED BY idx_console_failed
  LEFT JOIN text_blobs tm ON c.message = '' AND c.message_hash = tm.hash
  WHERE c.level IN ('error','uncaught','unhandledrejection') ORDER BY c.id ASC
`);
const stmtListFailedConsoleForSession = db.prepare(`
  SELECT c.id, c.session_id, c.level,
         CASE WHEN c.message = '' AND c.message_hash IS NOT NULL THEN COALESCE(tm.text, c.message) ELSE c.message END AS message,
         c.message_hash, c.occurred_at
  FROM console_entries c
  LEFT JOIN text_blobs tm ON c.message = '' AND c.message_hash = tm.hash
  WHERE c.session_id = ? AND c.level IN ('error','uncaught','unhandledrejection') ORDER BY c.id ASC
`);
export function listFailedConsoleEntries() {
  return stmtListFailedConsole.all();
}
export function listFailedConsoleEntriesForSession(sessionId) {
  return stmtListFailedConsoleForSession.all(Number(sessionId));
}

const stmtInsertNet = db.prepare(`
  INSERT INTO net_entries (session_id, agent_name, via, method, url, url_hash, status, error, started_at, ended_at, occurred_at, body_preview_hash, body_truncated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtListNet = db.prepare(`
  SELECT n.*, COALESCE(n.url, tu.text) AS _url, tb.text AS _body_preview
  FROM net_entries n
  LEFT JOIN text_blobs tu ON n.url IS NULL AND n.url_hash = tu.hash
  LEFT JOIN text_blobs tb ON n.body_preview_hash IS NOT NULL AND n.body_preview_hash = tb.hash
  WHERE n.session_id = ? ORDER BY n.id DESC
`);
const stmtListNetLimit = db.prepare(`
  SELECT n.*, COALESCE(n.url, tu.text) AS _url, tb.text AS _body_preview
  FROM net_entries n
  LEFT JOIN text_blobs tu ON n.url IS NULL AND n.url_hash = tu.hash
  LEFT JOIN text_blobs tb ON n.body_preview_hash IS NOT NULL AND n.body_preview_hash = tb.hash
  WHERE n.session_id = ? ORDER BY n.id DESC LIMIT ?
`);

function hydrateNetEntry(r) {
  const { _url, _body_preview, ...rest } = r;
  return {
    ...rest,
    url: _url !== undefined ? _url : resolveTextNullSentinel(rest.url, rest.url_hash),
    bodyPreview: _body_preview !== undefined ? (_body_preview ?? null) : (rest.body_preview_hash ? (stmtGetTextBlob.get(rest.body_preview_hash)?.text ?? null) : null),
    bodyTruncated: !!rest.body_truncated,
  };
}

export function insertNetEntries(sessionId, agentName, entries) {
  return insertEachEntry(entries, (e) => {
      const urlHash = e.url ? internText(e.url).hash : null;
      const bodyPreviewHash = typeof e.bodyPreview === 'string' ? internText(e.bodyPreview).hash : null;
      stmtInsertNet.run(sessionId, agentName ?? 'default', e.via, e.method, null, urlHash, e.status ?? null, e.error ?? null, e.startedAt, e.endedAt, e.endedAt, bodyPreviewHash, e.bodyTruncated ? 1 : 0);
  });
}

export function listNetEntries(sessionId, { limit } = {}) {
  const lim = Number.isFinite(limit) && limit > 0 ? Number(limit) : -1;
  const rows = lim > 0 ? stmtListNetLimit.all(Number(sessionId), lim) : stmtListNet.all(Number(sessionId));
  return rows.map(hydrateNetEntry);
}

const stmtListFailedNet = db.prepare(`
  SELECT n.id, n.session_id, n.method, COALESCE(n.url, tu.text) AS url, n.url_hash, n.status, n.error, n.started_at, n.ended_at
  FROM net_entries n INDEXED BY idx_net_failed
  LEFT JOIN text_blobs tu ON n.url IS NULL AND n.url_hash = tu.hash
  WHERE (n.status IS NOT NULL AND n.status >= 400) OR n.error IS NOT NULL ORDER BY n.id ASC
`);
const stmtListFailedNetForSession = db.prepare(`
  SELECT n.id, n.session_id, n.method, COALESCE(n.url, tu.text) AS url, n.url_hash, n.status, n.error, n.started_at, n.ended_at
  FROM net_entries n
  LEFT JOIN text_blobs tu ON n.url IS NULL AND n.url_hash = tu.hash
  WHERE n.session_id = ? AND ((n.status IS NOT NULL AND n.status >= 400) OR n.error IS NOT NULL) ORDER BY n.id ASC
`);
export function listFailedNetEntries() {
  return stmtListFailedNet.all();
}
export function listFailedNetEntriesForSession(sessionId) {
  return stmtListFailedNetForSession.all(Number(sessionId));
}

// ---------- macros (record/replay) ----------
//
// A macro is just a named, saved subset of one session's own already-
// logged actions (see `steps` construction in relay.mjs) - no separate
// recording mechanism, since every dom/idb/eval action is already
// persisted to `actions` the moment it runs.

const stmtInsertMacro = db.prepare('INSERT INTO macros (name, source_session_id, steps_json, created_at, steps_cost_est, compacted_steps_removed, templated_steps_removed) VALUES (?, ?, ?, ?, ?, ?, ?)');
const stmtGetMacro = db.prepare('SELECT * FROM macros WHERE id = ?');
const stmtListMacros = db.prepare('SELECT * FROM macros ORDER BY id DESC');
const stmtDeleteMacro = db.prepare('DELETE FROM macros WHERE id = ?');
const stmtMacrosFromSession = db.prepare('SELECT id, name FROM macros WHERE source_session_id = ? ORDER BY id');

// ---------- content-addressed macro STEP storage ----------
//
// Many macros recorded from different sessions share an identical prefix
// (navigate-to-page, log-in) - each macro previously stored that step's
// full {type,params} JSON in its own steps_json, once per macro. Same
// content-addressing shape as result_blobs/snapshot_rows above, applied one
// level down: a macro's steps_json becomes an ordered array of step-content
// hashes; the actual {type,params} JSON is stored once here regardless of
// how many macros (or how many times within one macro, post-compaction)
// reference it.
db.exec(`
CREATE TABLE IF NOT EXISTS step_blobs (
  hash          TEXT PRIMARY KEY,
  json          TEXT NOT NULL,
  byte_length   INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  ref_count     INTEGER NOT NULL DEFAULT 0
);
`);
const stmtGetStepBlob = db.prepare('SELECT json FROM step_blobs WHERE hash = ?');
const stmtUpsertStepBlob = db.prepare(`
  INSERT INTO step_blobs (hash, json, byte_length, first_seen_at, ref_count)
  VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1
`);
const stmtReleaseStepBlob = db.prepare('UPDATE step_blobs SET ref_count = ref_count - ? WHERE hash = ?');

function internStep(step) {
  const stepJson = JSON.stringify(step);
  const hash = crypto.createHash('sha256').update(stepJson).digest('hex');
  stmtUpsertStepBlob.run(hash, stepJson, stepJson.length, new Date().toISOString());
  return hash;
}

function releaseStepHashes(stepsJson) {
  if (!stepsJson) return;
  let parsed;
  try { parsed = JSON.parse(stepsJson); } catch { return; }
  if (!Array.isArray(parsed) || !parsed.length || typeof parsed[0] !== 'string') return;
  const counts = new Map();
  for (const h of parsed) if (typeof h === 'string') counts.set(h, (counts.get(h) || 0) + 1);
  for (const [h, c] of counts) stmtReleaseStepBlob.run(c, h);
  db.exec('DELETE FROM step_blobs WHERE ref_count <= 0');
}

const stmtStepBlobDedupSavings = db.prepare(
  'SELECT COUNT(*) AS uniqueSteps, SUM(ref_count) AS totalReferences, SUM(byte_length) AS uniqueBytes, SUM((ref_count - 1) * byte_length) AS bytesSaved FROM step_blobs',
);
export function getStepBlobDedupSavings() {
  const row = stmtStepBlobDedupSavings.get();
  const bytesSaved = row.bytesSaved || 0;
  return {
    uniqueSteps: row.uniqueSteps || 0,
    totalReferences: row.totalReferences || 0,
    uniqueBytes: row.uniqueBytes || 0,
    bytesSaved,
    estTokensSaved: Math.round(bytesSaved / CHARS_PER_TOKEN_ESTIMATE),
  };
}

// A pre-migration macro's steps_json is still the full legacy array of
// {type,params} objects; a new row's steps_json is an array of step-content
// hashes (plain strings) - discriminated by the first element's type, same
// legacy-fallback discipline as resolveStores above. expandTemplateSteps
// (below) is applied unconditionally on every read, so templating is
// invisible to every caller (relay routes, cli.mjs, tests) - macro.steps
// always looks like the full, concrete, replayable step list; only the
// on-disk storage/step-blob volume is smaller.
function stepBlobsFor(rows) {
  const hashes = new Set();
  for (const row of rows) {
    const parsed = safeJsonParse(row.steps_json, []);
    if (Array.isArray(parsed)) for (const h of parsed) if (typeof h === 'string') hashes.add(h);
  }
  const list = [...hashes];
  const out = new Map();
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    for (const b of db.prepare(`SELECT hash, json FROM step_blobs WHERE hash IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) out.set(b.hash, b.json);
  }
  return out;
}

function hydrateMacro(row, blobs = stepBlobsFor(row ? [row] : [])) {
  if (!row) return row;
  const parsed = safeJsonParse(row.steps_json, []);
  const stored = Array.isArray(parsed) && parsed.length && typeof parsed[0] === 'string'
    ? parsed.map((hash) => safeJsonParse(blobs.get(hash), null)).filter(Boolean)
    : (Array.isArray(parsed) ? parsed : []);
  return { ...row, steps: expandTemplateSteps(stored) };
}

// ---------- macro step templating (near-duplicate steps) ----------
//
// compactMacroSteps below only removes EXACT consecutive duplicates - a
// fixture-seeding macro (10 idb.put calls differing only by row.id/name)
// gets zero benefit from that, since every step differs by at least one
// value. This groups a run of consecutive same-type, same-param-KEY-shape
// steps into one template entry ({template:true, type, paramsTemplate,
// varyingKeys, values}) once the group is large enough to be worth it -
// expandTemplateSteps reconstructs the original concrete steps from it on
// every read (see hydrateMacro above), so replay behavior is unchanged;
// only the stored/interned step volume shrinks.
const TEMPLATE_MIN_GROUP_SIZE = 3;

function paramShapeKey(step) {
  return `${step.type}|${Object.keys(step.params ?? {}).sort().join(',')}`;
}

export function templatizeMacroSteps(steps) {
  const groups = [];
  let current = null;
  for (const step of steps) {
    const shapeKey = paramShapeKey(step);
    if (current && current.shapeKey === shapeKey) {
      current.items.push(step);
    } else {
      current = { shapeKey, type: step.type, items: [step] };
      groups.push(current);
    }
  }
  const out = [];
  let templated = 0;
  for (const g of groups) {
    if (g.items.length < TEMPLATE_MIN_GROUP_SIZE) {
      out.push(...g.items);
      continue;
    }
    const paramKeys = Object.keys(g.items[0].params ?? {});
    const varyingKeys = paramKeys.filter((k) => {
      const firstJson = JSON.stringify(g.items[0].params?.[k]);
      return g.items.some((it) => JSON.stringify(it.params?.[k]) !== firstJson);
    });
    if (!varyingKeys.length) {
      // Every step in the group is byte-identical - compactMacroSteps
      // already collapses exact consecutive dupes; leave alone rather than
      // build a degenerate zero-variable template.
      out.push(...g.items);
      continue;
    }
    const paramsTemplate = { ...g.items[0].params };
    for (const k of varyingKeys) paramsTemplate[k] = { $var: k };
    out.push({
      template: true,
      type: g.type,
      paramsTemplate,
      varyingKeys,
      values: g.items.map((it) => varyingKeys.map((k) => it.params?.[k])),
    });
    templated += g.items.length - 1; // steps folded into this one template entry
  }
  return { steps: out, templated };
}

// Read-side counterpart - expands every template entry back into its
// original concrete {type,params} steps, in order; a non-template step
// passes through unchanged (also makes this safe to call on an
// already-expanded/legacy steps array, which has no template entries at
// all).
export function expandTemplateSteps(steps) {
  const out = [];
  for (const step of steps) {
    if (!step || !step.template) { out.push(step); continue; }
    for (const values of step.values) {
      const params = { ...step.paramsTemplate };
      step.varyingKeys.forEach((k, i) => { params[k] = values[i]; });
      out.push({ type: step.type, params });
    }
  }
  return out;
}

// Consecutive identical type+params steps are recording noise (a retried
// click, a double-submit) - a macro replay gains nothing from doing the
// same thing twice in a row, and every step it drops is one less thing
// "macro run"'s pre-replay cost estimate has to count and one less action
// logged (and printed) on every future replay. Only COLLAPSES consecutive
// runs, never reorders/merges non-adjacent steps - a step's position can
// matter (e.g. idb.put then idb.patch aren't safely mergeable in general).
function compactMacroSteps(steps) {
  const compacted = [];
  let removed = 0;
  for (const step of steps) {
    const prev = compacted[compacted.length - 1];
    if (prev && prev.type === step.type && JSON.stringify(prev.params ?? {}) === JSON.stringify(step.params ?? {})) {
      removed += 1;
      continue;
    }
    compacted.push(step);
  }
  return { steps: compacted, removed };
}

// Sums each step's own action type's ALL-TIME historical average
// estTokens/call (getActionCostReport's byType, no session filter) - stamped
// once here at record/update time so "macro list" can show every saved
// macro's cost with zero live query (see relay.mjs's steps_cost_est
// passthrough), instead of a caller having to ask before every "macro run".
// Best-effort: a step type with no prior history contributes 0, never
// blocks saving the macro.
function estimateStepsTokenCost(steps) {
  const report = getActionCostReport();
  const avgByType = new Map(report.byType.map((r) => [r.type, r.calls ? r.estTokens / r.calls : 0]));
  return Math.round(steps.reduce((sum, s) => sum + (avgByType.get(s.type) || 0), 0));
}

export function createMacro({ name, sourceSessionId, steps }) {
  const createdAt = new Date().toISOString();
  const { steps: compacted, removed } = compactMacroSteps(steps);
  const costEst = estimateStepsTokenCost(compacted);
  const { steps: templatized, templated } = templatizeMacroSteps(compacted);
  return withImmediateTx(() => {
    const stepHashes = templatized.map(internStep);
    let info;
    try {
      info = stmtInsertMacro.run(name, sourceSessionId ?? null, JSON.stringify(stepHashes), createdAt, costEst, removed, templated);
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) throw new Error(`a macro named "${name}" already exists`);
      throw err;
    }
    return hydrateMacro(stmtGetMacro.get(Number(info.lastInsertRowid)));
  });
}

const stmtUpdateMacroSteps = db.prepare('UPDATE macros SET steps_json = ?, steps_cost_est = ?, compacted_steps_removed = ?, templated_steps_removed = ? WHERE id = ?');

export function updateMacroSteps(id, steps) {
  const { steps: compacted, removed } = compactMacroSteps(steps);
  const costEst = estimateStepsTokenCost(compacted);
  const { steps: templatized, templated } = templatizeMacroSteps(compacted);
  return withImmediateTx(() => {
    const prev = stmtGetMacro.get(Number(id));
    if (!prev) throw new Error(`no such macro: ${id}`);
    const stepHashes = templatized.map(internStep);
    stmtUpdateMacroSteps.run(JSON.stringify(stepHashes), costEst, removed, templated, Number(id));
    releaseStepHashes(prev.steps_json);
    return hydrateMacro(stmtGetMacro.get(Number(id)));
  });
}

export function getMacro(id) {
  const row = stmtGetMacro.get(Number(id));
  if (!row) throw new Error(`no such macro: ${id}`);
  return hydrateMacro(row);
}

export function listMacros() {
  const rows = stmtListMacros.all();
  const blobs = stepBlobsFor(rows);
  return rows.map((row) => hydrateMacro(row, blobs));
}

// [{ id, name }] of the macros recorded from one session - "session end" stops suggesting `macro record`
// once there is one.
export function listMacrosFromSession(sessionId) {
  return stmtMacrosFromSession.all(Number(sessionId)).map((r) => ({ id: r.id, name: r.name }));
}

export function deleteMacro(id) {
  return withImmediateTx(() => {
    const prev = stmtGetMacro.get(Number(id));
    if (!prev) throw new Error(`no such macro: ${id}`);
    stmtDeleteMacro.run(Number(id));
    releaseStepHashes(prev.steps_json);
    return { deleted: true };
  });
}

// ---------- friction resolutions ("mark fixed") ----------

const stmtUpsertFrictionResolution = db.prepare(`
  INSERT INTO friction_resolutions (key, type, selector, note, resolved_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET type = excluded.type, selector = excluded.selector, note = excluded.note, resolved_at = excluded.resolved_at
`);
const stmtListFrictionResolutions = db.prepare('SELECT key, type, selector, note, resolved_at FROM friction_resolutions ORDER BY resolved_at DESC');
const stmtDeleteFrictionResolution = db.prepare('DELETE FROM friction_resolutions WHERE key = ?');

export function markFrictionResolved({ key, type, selector, note, resolvedAt }) {
  const at = resolvedAt ?? new Date().toISOString();
  stmtUpsertFrictionResolution.run(key, type, selector, note ?? null, at);
  return { key, type, selector, note: note ?? null, resolved_at: at };
}

export function listFrictionResolutions() {
  return stmtListFrictionResolutions.all();
}

export function clearFrictionResolved(key) {
  const info = stmtDeleteFrictionResolution.run(key);
  if (info.changes === 0) throw new Error(`no such friction resolution: ${key}`);
  return { cleared: true, key };
}

const stmtGetFrictionResolution = db.prepare('SELECT key, type, selector, note, resolved_at FROM friction_resolutions WHERE key = ?');
export function getFrictionResolution(key) {
  return stmtGetFrictionResolution.get(key) ?? null;
}

// ---------- friction snoozes ----------

const stmtUpsertFrictionSnooze = db.prepare(`
  INSERT INTO friction_snoozes (key, type, selector, note, until, created_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET type = excluded.type, selector = excluded.selector, note = excluded.note, until = excluded.until, created_at = excluded.created_at
`);
const stmtListFrictionSnoozes = db.prepare('SELECT key, type, selector, note, until, created_at FROM friction_snoozes ORDER BY until ASC');
const stmtGetFrictionSnooze = db.prepare('SELECT key, type, selector, note, until, created_at FROM friction_snoozes WHERE key = ?');
const stmtDeleteFrictionSnooze = db.prepare('DELETE FROM friction_snoozes WHERE key = ?');

export function snoozeFriction({ key, type, selector, note, until }) {
  const createdAt = new Date().toISOString();
  stmtUpsertFrictionSnooze.run(key, type, selector, note ?? null, until, createdAt);
  return { key, type, selector, note: note ?? null, until, created_at: createdAt };
}

// Only the snoozes still in force unless includeExpired.
export function listFrictionSnoozes({ includeExpired = false } = {}) {
  const now = new Date().toISOString();
  return stmtListFrictionSnoozes.all().filter((s) => includeExpired || s.until > now);
}

export function getFrictionSnooze(key) {
  const row = stmtGetFrictionSnooze.get(key);
  return row && row.until > new Date().toISOString() ? row : null;
}

export function clearFrictionSnooze(key) {
  const info = stmtDeleteFrictionSnooze.run(key);
  if (info.changes === 0) throw new Error(`no such friction snooze: ${key}`);
  return { cleared: true, key };
}

// ---------- friction lookups (indexed by actions.selector_key) ----------

// Rows written before the column existed have selector_key NULL; compute theirs once. '' means
// "no friction target", so a row is never examined twice. Runs at load, inside one transaction.
function backfillSelectorKeys() {
  const pageTypes = [...PAGE_TYPES].map((t) => `'${t}'`).join(',');
  withImmediateTx(() => {
    const pending = db.prepare(`SELECT id, type, params_json, params_hash, origin FROM actions WHERE selector_key IS NULL OR (selector_key = '' AND type IN (${pageTypes}) AND origin IS NOT NULL AND origin != '')`).all();
    if (!pending.length) return;
    const update = db.prepare('UPDATE actions SET selector_key = ? WHERE id = ?');
    for (const r of pending) {
      let key = '';
      try {
        const json = resolveParamsJson(r.params_json, r.params_hash);
        key = frictionKeyFor(r.type, json ? JSON.parse(json) : null, r.origin) ?? '';
      } catch { /* malformed params - treated as having no target */ }
      update.run(key, r.id);
    }
  });
}
backfillSelectorKeys();

// Performance indexes (idempotent, covers analytics, pruning, dedup, and cost queries).
db.exec(`
CREATE INDEX IF NOT EXISTS idx_actions_started_at ON actions(started_at);
CREATE INDEX IF NOT EXISTS idx_actions_ok_id ON actions(ok, id);
CREATE INDEX IF NOT EXISTS idx_actions_result_hash ON actions(result_hash) WHERE result_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_actions_params_hash ON actions(params_hash) WHERE params_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_state_snapshots_content_hash ON state_snapshots(content_hash) WHERE served_from_snapshot_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_state_snapshots_content_hash_all ON state_snapshots(content_hash);
CREATE INDEX IF NOT EXISTS idx_state_snapshots_golden ON state_snapshots(golden_name, id);
CREATE INDEX IF NOT EXISTS idx_state_snapshots_served ON state_snapshots(served_from_snapshot_id) WHERE served_from_snapshot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_state_snapshots_action ON state_snapshots(action_id) WHERE action_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_state_diffs_pair ON state_diffs(snapshot_from_id, snapshot_to_id);
CREATE INDEX IF NOT EXISTS idx_state_diffs_diff_hash ON state_diffs(diff_hash) WHERE diff_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_state_diffs_served ON state_diffs(served_from_diff_id, computed_at) WHERE served_from_diff_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_state_diffs_action ON state_diffs(action_id) WHERE action_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_verity_runs_result_hash ON verity_runs(result_hash) WHERE result_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_qa_log_action ON qa_log(action_id) WHERE action_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_savings_daily_key ON savings_daily(key, day);
CREATE INDEX IF NOT EXISTS idx_savings_snapshots_kind ON savings_snapshots(kind, day);
`);

// Lean metadata queries for hot-path checks (never hydrate heavy result_json blobs).
const stmtSessionActionMetaAsc = db.prepare(`
  SELECT a.id, a.session_id, a.type, COALESCE(a.params_json, pb.json) AS params_json, a.params_hash, a.ok, a.error,
         a.started_at, a.ended_at, a.duration_ms, a.agent_name, a.origin, a.error_class, a.selector_key
  FROM actions a
  LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
  WHERE a.session_id = ? AND a.id > ? ORDER BY a.id ASC
`);
export function listSessionActionMeta(sessionId, { afterId = 0 } = {}) {
  return stmtSessionActionMetaAsc.all(Number(sessionId), Number(afterId)).map((r) => ({
    ...r,
    params: safeJsonParse(r.params_json, null),
  }));
}

export function listActionsByTypes(types, { limit = 300 } = {}) {
  const list = (types ?? []).filter((t) => typeof t === 'string');
  if (!list.length) return [];
  const marks = list.map(() => '?').join(',');
  const lim = Number.isFinite(limit) && limit > 0 ? Number(limit) : 300;
  const rows = db.prepare(`
    SELECT a.*, COALESCE(a.params_json, pb.json) AS _params_json, COALESCE(a.result_json, rb.json) AS _result_json
    FROM actions a
    LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
    LEFT JOIN result_blobs rb ON a.result_json IS NULL AND a.result_hash = rb.hash
    WHERE a.type IN (${marks}) ORDER BY a.id DESC LIMIT ?
  `).all(...list, lim);
  return rows.map((r) => {
    const { _params_json: paramsJson, _result_json: resultJson, ...rest } = r;
    return { ...rest, params: safeJsonParse(paramsJson, null), result: safeJsonParse(resultJson, null) };
  });
}

function frictionActionRow(r) {
  try {
    const json = resolveParamsJson(r.params_json, r.params_hash);
    return { ...r, params: json ? JSON.parse(json) : null, result: null };
  } catch {
    return null;
  }
}

const stmtKeyRows = db.prepare('SELECT * FROM actions WHERE selector_key = ? AND session_id != ? ORDER BY id ASC');
const stmtDragRows = db.prepare("SELECT * FROM actions WHERE type = 'dom.drag' AND session_id != ? ORDER BY id ASC");
const stmtTypeEverFailed = db.prepare('SELECT 1 AS hit FROM actions WHERE type = ? AND ok = 0 AND session_id != ? LIMIT 1');

// Every earlier-session action aimed at `key` (so the caller overlays THIS session's own live
// counters on top without double counting), plus the full neighbourhood of the most recent
// `recoverySessions` sessions that failed on it - the recovery scan needs the actions AROUND a
// failure, not only the failure itself. Result bodies are not loaded. Chronological.
export function listFrictionKeyHistory(key, { excludeSessionId = -1, recoverySessions = 5 } = {}) {
  let keyRows = stmtKeyRows.all(key, Number(excludeSessionId)).map(frictionActionRow).filter(Boolean);
  // A dom.drag's drop target is indexed under the drag's SOURCE selector only; its history is the drags
  // whose `to` normalizes to this key (few rows, so a type scan is fine).
  if (key.startsWith('dom.drag::')) {
    const seen = new Set(keyRows.map((r) => r.id));
    for (const r of stmtDragRows.all(Number(excludeSessionId))) {
      if (seen.has(r.id)) continue;
      const row = frictionActionRow(r);
      if (row && typeof row.params?.to === 'string' && frictionKeyFor('dom.drag', { selector: row.params.to }, row.origin) === key) keyRows.push(row);
    }
    keyRows.sort((a, b) => a.id - b.id);
  }
  if (!keyRows.length) return [];
  const failedSessions = [];
  for (let i = keyRows.length - 1; i >= 0 && failedSessions.length < recoverySessions; i -= 1) {
    if (!keyRows[i].ok && !failedSessions.includes(keyRows[i].session_id)) failedSessions.push(keyRows[i].session_id);
  }
  const byId = new Map(keyRows.map((r) => [r.id, r]));
  for (const sessionId of failedSessions) {
    for (const r of stmtListActionsAsc.all(sessionId)) if (!byId.has(r.id)) { const row = frictionActionRow(r); if (row) byId.set(r.id, row); }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

// Every earlier-session action of one command type (just the columns the type tally reads), oldest first.
const stmtTypeRows = db.prepare('SELECT id, session_id, type, ok, duration_ms, started_at FROM actions WHERE type = ? AND session_id != ? ORDER BY id ASC');
export function listTypeHistory(type, excludeSessionId = -1) {
  return stmtTypeRows.all(type, Number(excludeSessionId));
}

// Has any session other than `excludeSessionId` ever recorded a failure of this action type?
export function typeEverFailed(type, excludeSessionId = -1) {
  return Boolean(stmtTypeEverFailed.get(type, Number(excludeSessionId)));
}

// ---------- friction per-session "already said" state ----------

const stmtUpsertFrictionState = db.prepare(`
  INSERT INTO friction_session_state (session_id, kind, key, at_live, count) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(session_id, kind, key) DO UPDATE SET at_live = excluded.at_live, count = excluded.count
`);
const stmtListFrictionState = db.prepare('SELECT kind, key, at_live, count FROM friction_session_state WHERE session_id = ?');
const stmtClearFrictionState = db.prepare('DELETE FROM friction_session_state WHERE session_id = ?');

export function saveFrictionWarn(sessionId, key, atLive, count) {
  stmtUpsertFrictionState.run(Number(sessionId), 'warn', key, Number(atLive) || 0, Number(count) || 0);
}

export function saveFrictionAnnounce(sessionId, kind, key) {
  stmtUpsertFrictionState.run(Number(sessionId), 'announce', `${kind}|${key}`, 0, 1);
}

export function listFrictionSessionState(sessionId) {
  const rows = stmtListFrictionState.all(Number(sessionId));
  return {
    warns: rows.filter((r) => r.kind === 'warn').map(({ key, at_live, count }) => ({ key, at_live, count })),
    announces: rows.filter((r) => r.kind === 'announce').map((r) => {
      const i = r.key.indexOf('|');
      return { kind: r.key.slice(0, i), key: r.key.slice(i + 1) };
    }),
  };
}

export function clearFrictionSessionState(sessionId) {
  stmtClearFrictionState.run(Number(sessionId));
}

// ---------- notices: what an agent was told ----------
//
// Every warning/nudge the relay hands back (notices.mjs) is also kept, so "what was this session told, and what
// did it do next" is answerable after the fact (session report, friction notices, the dashboard) instead of
// vanishing with the response header it rode in on. Small rows; pruned with the session history, never alone.

db.exec(`
CREATE TABLE IF NOT EXISTS session_notices (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  at         TEXT NOT NULL,
  kind       TEXT NOT NULL,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  key        TEXT,
  next_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_notices_session ON session_notices(session_id, id);
`);
const stmtInsertNotice = db.prepare('INSERT INTO session_notices (session_id, at, kind, level, message, key, next_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
const stmtNoticesBySession = db.prepare('SELECT * FROM session_notices WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?');
const stmtNoticesAll = db.prepare('SELECT * FROM session_notices WHERE id > ? ORDER BY id ASC LIMIT ?');
const hydrateNotice = (r) => ({ id: r.id, sessionId: r.session_id, at: r.at, kind: r.kind, level: r.level, message: r.message, ...(r.key ? { key: r.key } : {}), next: safeJsonParse(r.next_json, []) });

export function saveNotice(sessionId, notice) {
  const info = stmtInsertNotice.run(Number(sessionId), new Date().toISOString(), notice.kind, notice.level || 'info', notice.message, notice.key ?? null, notice.next?.length ? JSON.stringify(notice.next) : null);
  return Number(info.lastInsertRowid);
}

// sessionId null = every session. sinceId is a cursor: pass the last id seen to get only what is new.
export function listNotices({ sessionId = null, sinceId = 0, limit = 200 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const rows = sessionId === null || sessionId === undefined ? stmtNoticesAll.all(Number(sinceId) || 0, n) : stmtNoticesBySession.all(Number(sessionId), Number(sinceId) || 0, n);
  return rows.map(hydrateNotice);
}

// ---------- retention ----------

const stmtOrphanFrictionState = db.prepare("DELETE FROM friction_session_state WHERE session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')");
// "Already said" state only matters while its session is live. A session that ended through a crash never
// ran clearFrictionSessionState; this sweeps every row whose session is not the active one.
export function pruneOrphanFrictionState() {
  return stmtOrphanFrictionState.run().changes;
}

// Retention for the part of history that is only bulk: the stored result BODY of old actions. The row
// itself (type, params, ok, error, duration, selector_key) stays, so failure history, friction ranking and
// every "mark fixed" resolution are untouched; what goes is the payload nobody re-reads after a few weeks.
// Blob refcounts are released and unreferenced blobs deleted, so the space is really freed. Never touches
// the active session. dryRun reports what would go.
// Notices (what agents were told) of ended sessions older than `days` (>= 7). The live session's are never touched.
db.exec('CREATE INDEX IF NOT EXISTS idx_session_notices_at ON session_notices(at)');
const stmtCountOldNotices = db.prepare("SELECT COUNT(*) AS n FROM session_notices WHERE at < ? AND session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')");
const stmtDeleteOldNotices = db.prepare("DELETE FROM session_notices WHERE at < ? AND session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')");
const stmtGetResultBlobMeta = db.prepare('SELECT byte_length, ref_count FROM result_blobs WHERE hash = ?');
const stmtReleaseResultBlob = db.prepare('UPDATE result_blobs SET ref_count = ref_count - ? WHERE hash = ?');
const stmtReleaseParamsBlob = db.prepare('UPDATE params_blobs SET ref_count = ref_count - ? WHERE hash = ?');

// Cross-table live-reference guard: result_blobs is shared across actions, state_diffs, and verity_runs.
function gcUnreferencedBlobs() {
  db.exec(`
    DELETE FROM result_blobs
    WHERE ref_count <= 0
      AND hash NOT IN (SELECT result_hash FROM actions WHERE result_hash IS NOT NULL)
      AND hash NOT IN (SELECT diff_hash FROM state_diffs WHERE diff_hash IS NOT NULL)
      AND hash NOT IN (SELECT result_hash FROM verity_runs WHERE result_hash IS NOT NULL)
  `);
  db.exec(`
    DELETE FROM params_blobs
    WHERE ref_count <= 0
      AND hash NOT IN (SELECT params_hash FROM actions WHERE params_hash IS NOT NULL)
  `);
}

export function pruneOldNotices({ days, dryRun = true } = {}) {
  const n = Number(days);
  if (!Number.isFinite(n) || n < 7) throw new Error('noticeDays must be a number >= 7');
  const cutoff = new Date(Date.now() - n * 86400000).toISOString();
  if (dryRun) {
    const count = stmtCountOldNotices.get(cutoff).n;
    return { days: n, cutoff, notices: count, dryRun };
  }
  return withImmediateTx(() => {
    const info = stmtDeleteOldNotices.run(cutoff);
    return { days: n, cutoff, notices: Number(info.changes), dryRun };
  });
}

export function pruneOldReadRows({ days, types, dryRun = true } = {}) {
  if (!dryRun) sessionByteTotals.clear();
  const n = Number(days);
  if (!Number.isFinite(n) || n < 90) throw new Error('readDays must be a number >= 90');
  const list = (types ?? []).filter((t) => typeof t === 'string');
  if (!list.length) return { days: n, rows: 0, dryRun, note: 'no read-only types given' };
  const cutoff = new Date(Date.now() - n * 86400000).toISOString();
  const marks = list.map(() => '?').join(',');
  const where = `ok = 1 AND selector_key = '' AND type IN (${marks}) AND started_at < ?
    AND session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')
    AND id NOT IN (SELECT action_id FROM state_snapshots WHERE action_id IS NOT NULL)
    AND id NOT IN (SELECT action_id FROM state_diffs WHERE action_id IS NOT NULL)
    AND id NOT IN (SELECT action_id FROM qa_log WHERE action_id IS NOT NULL)`;
  const args = [...list, cutoff];
  if (dryRun) {
    const count = db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE ${where}`).get(...args).n;
    return { days: n, cutoff, rows: count, dryRun };
  }
  return withImmediateTx(() => {
    const rows = db.prepare(`SELECT id, result_hash, params_hash FROM actions WHERE ${where}`).all(...args);
    const summary = { days: n, cutoff, rows: rows.length, dryRun };
    if (!rows.length) return summary;
    const tally = (key) => { const m = new Map(); for (const r of rows) if (r[key]) m.set(r[key], (m.get(r[key]) || 0) + 1); return m; };
    for (const [hash, refs] of tally('result_hash')) stmtReleaseResultBlob.run(refs, hash);
    for (const [hash, refs] of tally('params_hash')) stmtReleaseParamsBlob.run(refs, hash);
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      db.prepare(`DELETE FROM actions WHERE id IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
      if (ftsEnabled) for (const id of chunk) stmtFtsDelete.run(id);
    }
    gcUnreferencedBlobs();
    return summary;
  });
}

// Old captures of ended sessions: console/net entries, Q&A rows, diffs and snapshots. Opt-in only (nothing
// calls this on its own). Golden snapshots stay, and so does any snapshot that a surviving diff or a
// surviving deduped snapshot still points at.
export function pruneOldCaptures({ days, dryRun = true } = {}) {
  const n = Number(days);
  if (!Number.isFinite(n) || n < 30) throw new Error('captureDays must be a number >= 30');
  const cutoff = new Date(Date.now() - n * 86400000).toISOString();
  const ended = "session_id NOT IN (SELECT id FROM sessions WHERE status = 'active')";
  return withImmediateTx(() => {
    const snapshots = db.prepare('SELECT id, session_id, taken_at, golden_name, served_from_snapshot_id AS origin FROM state_snapshots').all();
    const diffs = db.prepare('SELECT id, session_id, computed_at, snapshot_from_id AS a, snapshot_to_id AS b, diff_hash FROM state_diffs').all();
    const active = new Set(db.prepare("SELECT id FROM sessions WHERE status = 'active'").all().map((r) => r.id));
    const old = (sessionId, at) => !active.has(sessionId) && at < cutoff;
    const doomed = new Set(snapshots.filter((s) => !s.golden_name && old(s.session_id, s.taken_at)).map((s) => s.id));
    // Keeping one snapshot can force keeping another, so repeat until nothing changes.
    for (let changed = true; changed;) {
      changed = false;
      const keep = (id) => { if (doomed.delete(id)) changed = true; };
      for (const d of diffs) if (!old(d.session_id, d.computed_at)) { keep(d.a); keep(d.b); }
      for (const s of snapshots) if (s.origin && !doomed.has(s.id)) keep(s.origin);
    }
    const doomedDiffs = diffs.filter((d) => old(d.session_id, d.computed_at));
    const count = (table, column) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} < ? AND ${ended}`).get(cutoff).n;
    const summary = {
      days: n, cutoff, dryRun,
      snapshots: doomed.size, diffs: doomedDiffs.length,
      consoleEntries: count('console_entries', 'occurred_at'), netEntries: count('net_entries', 'occurred_at'), questions: count('qa_log', 'asked_at'),
    };
    if (dryRun) return summary;
    const diffHashes = new Map();
    for (const d of doomedDiffs) if (d.diff_hash) diffHashes.set(d.diff_hash, (diffHashes.get(d.diff_hash) || 0) + 1);
    const deleteDiff = db.prepare('DELETE FROM state_diffs WHERE id = ?');
    for (const d of doomedDiffs) deleteDiff.run(d.id);
    for (const [hash, refs] of diffHashes) stmtReleaseResultBlob.run(refs, hash);

    const released = new Map();
    const storesOf = db.prepare('SELECT stores_json FROM state_snapshots WHERE id = ?');
    const hashesIn = (json) => Object.values(safeJsonParse(json, null) ?? {}).flatMap((entry) => (Array.isArray(entry?.rowHashes) ? entry.rowHashes : []));
    for (const id of doomed) for (const hash of hashesIn(storesOf.get(id).stores_json)) released.set(hash, (released.get(hash) || 0) + 1);
    const deleteSnapshot = db.prepare('DELETE FROM state_snapshots WHERE id = ?');
    for (const id of doomed) deleteSnapshot.run(id);
    // A row blob goes only when no surviving snapshot names it, whatever its ref_count says.
    const live = new Set();
    for (const s of db.prepare("SELECT stores_json FROM state_snapshots WHERE stores_json != ''").iterate()) for (const hash of hashesIn(s.stores_json)) live.add(hash);
    const releaseRow = db.prepare('UPDATE snapshot_rows SET ref_count = MAX(ref_count - ?, 0) WHERE hash = ?');
    const deleteRow = db.prepare('DELETE FROM snapshot_rows WHERE hash = ?');
    for (const [hash, refs] of released) {
      if (live.has(hash)) releaseRow.run(refs, hash);
      else deleteRow.run(hash);
    }

    db.prepare(`DELETE FROM qa_log WHERE asked_at < ? AND ${ended}`).run(cutoff);
    db.prepare(`DELETE FROM console_entries WHERE occurred_at < ? AND ${ended}`).run(cutoff);
    db.prepare(`DELETE FROM net_entries WHERE occurred_at < ? AND ${ended}`).run(cutoff);
    db.exec(`DELETE FROM text_blobs WHERE hash NOT IN (
      SELECT message_hash FROM console_entries WHERE message_hash IS NOT NULL
      UNION SELECT stack_hash FROM console_entries WHERE stack_hash IS NOT NULL
      UNION SELECT url_hash FROM net_entries WHERE url_hash IS NOT NULL
      UNION SELECT body_preview_hash FROM net_entries WHERE body_preview_hash IS NOT NULL)`);
    gcUnreferencedBlobs();
    return summary;
  });
}

// Deleted pages are only reused, never returned to disk, until the file is rebuilt. Must run outside a transaction.
export function vacuumDatabase() {
  const size = () => db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
  const bytesBefore = size();
  db.exec('VACUUM');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return { bytesBefore, bytesAfter: size() };
}

const stmtSelectPruneResults = db.prepare("SELECT id, result_hash, LENGTH(result_json) AS own FROM actions WHERE started_at < ? AND session_id NOT IN (SELECT id FROM sessions WHERE status = 'active') AND (result_json IS NOT NULL OR result_hash IS NOT NULL)");
export function pruneOldResults({ days, dryRun = true } = {}) {
  if (!dryRun) sessionByteTotals.clear();
  const n = Number(days);
  if (!Number.isFinite(n) || n < 7) throw new Error('days must be a number >= 7 (shorter would delete results from sessions still being worked on)');
  const cutoff = new Date(Date.now() - n * 86400000).toISOString();
  const compute = (rows) => {
    const hashes = new Map();
    let ownBytes = 0;
    for (const r of rows) { ownBytes += r.own || 0; if (r.result_hash) hashes.set(r.result_hash, (hashes.get(r.result_hash) || 0) + 1); }
    let freedBlobBytes = 0;
    for (const [hash, refs] of hashes) { const b = stmtGetResultBlobMeta.get(hash); if (b && b.ref_count - refs <= 0) freedBlobBytes += b.byte_length; }
    return { hashes, bytes: ownBytes + freedBlobBytes };
  };
  if (dryRun) {
    const rows = stmtSelectPruneResults.all(cutoff);
    const { bytes } = compute(rows);
    return { days: n, cutoff, actions: rows.length, bytes, dryRun };
  }
  return withImmediateTx(() => {
    const rows = stmtSelectPruneResults.all(cutoff);
    const { hashes, bytes } = compute(rows);
    const summary = { days: n, cutoff, actions: rows.length, bytes, dryRun };
    if (!rows.length) return summary;
    for (const [hash, refs] of hashes) stmtReleaseResultBlob.run(refs, hash);
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      // Preserve historical token/byte accounting in delivered_bytes BEFORE nulling result_json/result_hash.
      db.prepare(`UPDATE actions SET delivered_bytes = COALESCE(delivered_bytes, LENGTH(result_json), (SELECT byte_length FROM result_blobs WHERE hash = actions.result_hash), 0), result_json = NULL, result_hash = NULL WHERE id IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
      if (ftsEnabled) {
        const refreshed = db.prepare(`
          SELECT a.id, a.type, a.error, COALESCE(a.params_json, pb.json, '') AS paramsText
          FROM actions a
          LEFT JOIN params_blobs pb ON a.params_json IS NULL AND a.params_hash = pb.hash
          WHERE a.id IN (${chunk.map(() => '?').join(',')})
        `).all(...chunk);
        for (const r of refreshed) ftsIndexAction(r.id, r.type, r.error, r.paramsText, '');
      }
    }
    gcUnreferencedBlobs();
    return summary;
  });
}

// ---------- token savings report ----------
//
// Combines every DB-side waste-prevention mechanism's OWN real, measured
// numbers into one place - "how much did these features actually save",
// not a guess. Deliberately three separate real ledgers, not one fabricated
// composite score (same no-composite-score discipline this project's
// cognitive-layer work already applies elsewhere): result-blob dedup
// (physical storage never duplicated), golden-diff cache (bytes never
// re-included in a repeat diff-golden response), macro compaction (steps
// never replayed/logged again). The relay's same-session readResultCache
// (runtime, in-memory, resets on restart) is a FOURTH real savings source
// this function cannot see - it lives in relay.mjs's own process memory,
// not this DB - so relay.mjs merges its own counter in alongside this at
// the route level; this export only ever reports what SQL can prove.
const stmtMacroCompactionTotal = db.prepare('SELECT COALESCE(SUM(compacted_steps_removed), 0) AS totalRemoved FROM macros');
const stmtMacroTemplatingTotal = db.prepare('SELECT COALESCE(SUM(templated_steps_removed), 0) AS totalRemoved FROM macros');

// What each ledger actually measures matters more than the totals. Every
// DB-side ledger below counts bytes that were NOT PHYSICALLY STORED a second
// time on disk ("storage") - none of them shrinks what a calling agent reads
// off stdout, which is what getActionCostReport ranks. Dividing those bytes by
// 4 gives a token-EQUIVALENT (what the same text would cost as tokens), not
// tokens an agent avoided. Kinds:
//   storage   - bytes never stored twice in webscout.db
//   delivery  - bytes never sent back to the caller
//   roundtrip - a page round trip and an action-log row skipped, but the
//               result is still delivered to the caller in full
//   workflow  - steps that never get replayed (a count, no byte figure)
// `countedInTotal:false` rows are shown but excluded from the totals - either
// they overlap a counted row (goldenDiffCache) or have no byte figure.
function buildSavingsLedgers({ resultDedup, paramsDedup, textDedup, goldenDiffCache, macroCompaction, macroTemplating, snapshotRowDedup, snapshotDedup, stepBlobDedup, columnDictCompaction }) {
  const bytesLedger = (key, label, kind, what, data, { uniqueBytes, refs } = {}) => {
    const logicalBytes = uniqueBytes === undefined ? null : uniqueBytes + data.bytesSaved;
    return {
      key, label, kind, what, countedInTotal: true,
      bytesSaved: data.bytesSaved, estTokensSaved: data.estTokensSaved,
      uniqueBytes: uniqueBytes ?? null, logicalBytes,
      reductionPct: logicalBytes ? Math.round((data.bytesSaved / logicalBytes) * 1000) / 10 : null,
      refs: refs ?? null,
    };
  };
  return [
    bytesLedger('resultDedup', 'Action results', 'storage', 'An identical reply (a repeated idb.dump / dom.query / eval result) is stored once and ref-counted.', resultDedup, { uniqueBytes: resultDedup.uniqueBytes, refs: { unique: resultDedup.uniqueBlobs, total: resultDedup.totalReferences, unit: 'results' } }),
    bytesLedger('textDedup', 'Console / network text', 'storage', 'Repeated console messages and network URLs are stored once.', textDedup, { uniqueBytes: textDedup.uniqueBytes, refs: { unique: textDedup.uniqueBlobs, total: textDedup.totalReferences, unit: 'strings' } }),
    bytesLedger('snapshotRowDedup', 'Snapshot rows', 'storage', 'Each IndexedDB row is stored once, however many snapshots contain an unchanged copy.', snapshotRowDedup, { uniqueBytes: snapshotRowDedup.uniqueBytes, refs: { unique: snapshotRowDedup.uniqueRows, total: snapshotRowDedup.totalReferences, unit: 'rows' } }),
    bytesLedger('snapshotDedup', 'Whole snapshots', 'storage', 'A snapshot byte-identical to an earlier one points at it instead of copying it.', snapshotDedup, { refs: { unique: null, total: snapshotDedup.dedupedCount, unit: 'snapshots' } }),
    bytesLedger('paramsDedup', 'Command params', 'storage', 'Repeated command params (a poll loop sends the same ones dozens of times) are stored once.', paramsDedup, { uniqueBytes: paramsDedup.uniqueBytes, refs: { unique: paramsDedup.uniqueBlobs, total: paramsDedup.totalReferences, unit: 'param sets' } }),
    bytesLedger('stepBlobDedup', 'Macro steps', 'storage', 'A step shared by several macros is stored once.', stepBlobDedup, { uniqueBytes: stepBlobDedup.uniqueBytes, refs: { unique: stepBlobDedup.uniqueSteps, total: stepBlobDedup.totalReferences, unit: 'steps' } }),
    bytesLedger('columnDictCompaction', 'Column names', 'storage', 'Column names repeated across every row of a dump are stored in a dictionary.', columnDictCompaction),
    {
      key: 'goldenDiffCache', label: 'Golden-diff cache', kind: 'delivery', countedInTotal: false,
      what: 'A repeat diff-golden between content-identical snapshots is answered with a pointer, not the whole diff body again.',
      bytesSaved: goldenDiffCache.bytesSaved, estTokensSaved: goldenDiffCache.estTokensSaved, uniqueBytes: null, logicalBytes: null, reductionPct: null,
      refs: { unique: null, total: goldenDiffCache.cacheHits, unit: 'cache hits' },
      excludedBecause: 'its bytes are the same blobs Action results already counts - shown, not added, to avoid counting them twice',
    },
    {
      key: 'macroCompaction', label: 'Macro compaction', 'kind': 'workflow', countedInTotal: false,
      what: 'Consecutive duplicate steps (a retried click, a double submit) are dropped when a macro is recorded, so they are never replayed.',
      bytesSaved: 0, estTokensSaved: 0, uniqueBytes: null, logicalBytes: null, reductionPct: null,
      refs: { unique: null, total: macroCompaction.stepsRemoved, unit: 'steps removed' },
      excludedBecause: 'counts steps, not bytes',
    },
    {
      key: 'macroTemplating', label: 'Macro templating', kind: 'workflow', countedInTotal: false,
      what: 'Steps that differ only by a value are stored once as a template.',
      bytesSaved: 0, estTokensSaved: 0, uniqueBytes: null, logicalBytes: null, reductionPct: null,
      refs: { unique: null, total: macroTemplating.stepsRemoved, unit: 'steps removed' },
      excludedBecause: 'counts steps, not bytes',
    },
  ];
}

export function getTokenSavingsReport() {
  const resultDedup = getResultDedupSavings();
  const paramsDedup = getParamsDedupSavings();
  const textDedup = getTextDedupSavings();
  // goldenDiffCache now reuses result_blobs for diff storage (see saveDiff)
  // - its own bytesSaved (per CACHE-HIT ROW) and resultDedup's bytesSaved
  // (per UNIQUE BLOB's ref_count) both real, but overlapping: a diff cache
  // hit's bytes are counted by both. goldenDiffCache is reported on its own
  // (cacheHits is a distinct, non-overlapping metric worth keeping visible)
  // but deliberately excluded from the totals below to avoid double-
  // counting the same physical bytes twice.
  const goldenDiffCache = getGoldenDiffCacheSavings();
  const macroCompaction = { stepsRemoved: stmtMacroCompactionTotal.get().totalRemoved };
  const macroTemplating = { stepsRemoved: stmtMacroTemplatingTotal.get().totalRemoved };
  const snapshotRowDedup = getSnapshotRowDedupSavings();
  const snapshotDedup = getSnapshotDedupSavings();
  const stepBlobDedup = getStepBlobDedupSavings();
  const columnDictCompaction = getColumnDictSavings();
  const totalBytesSaved = resultDedup.bytesSaved + paramsDedup.bytesSaved + textDedup.bytesSaved + snapshotRowDedup.bytesSaved + snapshotDedup.bytesSaved + stepBlobDedup.bytesSaved + columnDictCompaction.bytesSaved;
  const totalEstTokensSaved = resultDedup.estTokensSaved + paramsDedup.estTokensSaved + textDedup.estTokensSaved + snapshotRowDedup.estTokensSaved + snapshotDedup.estTokensSaved + stepBlobDedup.estTokensSaved + columnDictCompaction.estTokensSaved;
  return {
    resultDedup,
    paramsDedup,
    textDedup,
    goldenDiffCache,
    macroCompaction,
    macroTemplating,
    snapshotRowDedup,
    snapshotDedup,
    stepBlobDedup,
    columnDictCompaction,
    totalBytesSaved,
    totalEstTokensSaved,
    ledgers: buildSavingsLedgers({ resultDedup, paramsDedup, textDedup, goldenDiffCache, macroCompaction, macroTemplating, snapshotRowDedup, snapshotDedup, stepBlobDedup, columnDictCompaction }),
    // Every DB ledger above is a storage saving; kept as its own key so a
    // reader never has to know which totals mean what.
    byKind: { storage: { bytesSaved: totalBytesSaved, estTokensSaved: totalEstTokensSaved } },
  };
}

// ---------- Verity UI Relay import ----------
//
// tools/ui-verifier (Verity) has no persistence of its own - a `scenario`
// result JSON is printed to stdout and nowhere else (see its own README).
// This table lets one web-scout session hold both kinds of evidence -
// DOM/IndexedDB truth (this tool) and accessibility-tree truth (Verity) -
// against the same declared goal, instead of two separately-produced
// artifacts a human reconciles by eye. See docs/web-scout-roadmap.md's V6
// entry.

const stmtInsertVerityRun = db.prepare(`
  INSERT INTO verity_runs (session_id, label, passed, step_count, passed_count, failed_count, result_json, result_hash, imported_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtListVerityRuns = db.prepare('SELECT id, session_id, label, passed, step_count, passed_count, failed_count, imported_at FROM verity_runs WHERE session_id = ? ORDER BY id DESC');
const stmtGetVerityRun = db.prepare('SELECT * FROM verity_runs WHERE id = ?');

export function importVerityRun({ sessionId, label, result }) {
  const steps = Array.isArray(result?.steps) ? result.steps : [];
  const passedCount = steps.filter((s) => s?.passed).length;
  const failedCount = steps.length - passedCount;
  const importedAt = new Date().toISOString();
  const resultJson = JSON.stringify(result);
  return withImmediateTx(() => {
    const interned = internResult(resultJson);
    const info = stmtInsertVerityRun.run(
      Number(sessionId), label ?? null,
      result?.passed === undefined ? null : (result.passed ? 1 : 0),
      steps.length, passedCount, failedCount,
      '', interned.hash, importedAt,
    );
    return { ...hydrateVerityRun(stmtGetVerityRun.get(Number(info.lastInsertRowid))) };
  });
}

function resolveVerityResultJson(resultJson, resultHash) {
  if (resultJson) return resultJson;
  if (!resultHash) return resultJson;
  return stmtGetResultBlob.get(resultHash)?.json ?? resultJson;
}

function hydrateVerityRun(row) {
  if (!row) return row;
  const resultJson = resolveVerityResultJson(row.result_json, row.result_hash);
  return { ...row, passed: row.passed === null ? null : !!row.passed, result: resultJson ? JSON.parse(resultJson) : null };
}

export function listVerityRuns(sessionId) {
  return stmtListVerityRuns.all(Number(sessionId)).map((r) => ({ ...r, passed: r.passed === null ? null : !!r.passed }));
}

export function getVerityRun(id) {
  const row = stmtGetVerityRun.get(Number(id));
  if (!row) throw new Error(`no such verity run: ${id}`);
  return hydrateVerityRun(row);
}

const stmtListAllVerityRuns = db.prepare('SELECT id, session_id, label, passed, step_count, passed_count, failed_count, imported_at FROM verity_runs ORDER BY id ASC');

export function listAllVerityRuns() {
  return stmtListAllVerityRuns.all().map((r) => ({ ...r, passed: r.passed === null ? null : !!r.passed }));
}
