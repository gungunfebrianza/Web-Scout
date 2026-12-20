// Regression tests for Wave 1-4 integrity, memory safety, security, coherence, and micro-features.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './scratch.mjs';
import { startTestRelay, connectFakeAgent } from './test-relay.mjs';
import { buildSessionViz, diffCausality, buildRouteMachine } from './session-viz.mjs';
import { buildReportMarkdown } from './report.mjs';
import { parseExpect, evaluateExpectations, diffToExpect, briefRow } from './crv-verify.mjs';
import { buildPrompt } from './ai.mjs';
import { buildRelapses, buildKnownIssueCandidates, buildSelectorFriction, parseSnoozeUntil } from './friction.mjs';
import { errorNotice } from './notices.mjs';
import { buildVerityScenarioStub } from './client.mjs';
import { sizeOf } from './read-shape.mjs';
import { createReadPipeline } from './read-pipeline.mjs';
import { parseUsage, helpTopic } from './help.mjs';

const testRoot = tmpDir('webscout-hc-');
const dbPath = path.join(testRoot, 'test.db');
const scopeDir = path.join(testRoot, 'scope');
const outsideDir = path.join(testRoot, 'outside');
fs.mkdirSync(scopeDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
const repairConfigPath = path.join(testRoot, 'self-repair-config.json');
fs.writeFileSync(repairConfigPath, JSON.stringify({ enabled: false, scopeDir, history: [] }, null, 2));

const calPath = path.join(testRoot, 'token-calibration.json');
process.env.WEBSCOUT_DB_PATH = dbPath;
process.env.WEBSCOUT_REPAIR_CONFIG_PATH = repairConfigPath;
process.env.WEBSCOUT_TOKEN_CALIBRATION = calPath;

const dbApi = await import('./db.mjs');
const repair = await import('./self-repair.mjs');
const tokenEst = await import('./token-estimate.mjs');

after(() => {
  try { dbApi.closeDb(); } catch { /* ignore */ }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('db: snapshot preserves keyPath and column-dict handles literal "$d" keys safely', () => {
  const s = dbApi.startSession({ goal: 'keyPath + $d test', context: 'automated' });
  const stores = {
    orders: {
      keyPath: 'orderId',
      rows: [
        { orderId: 'o1', $d: ['not', 'a', 'dict'], status: 'open', note: 'first' },
        { orderId: 'o2', $d: 'literal', status: 'closed', note: 'second' },
        { orderId: 'o3', $d: null, status: 'open', note: 'third' },
      ],
    },
    plain: {
      rows: [{ id: 1, name: 'a' }],
    },
  };
  const saved = dbApi.saveSnapshot({ sessionId: s.id, stores });
  const loaded = dbApi.getSnapshot(saved.id);
  assert.equal(loaded.stores.orders.keyPath, 'orderId');
  assert.deepEqual(loaded.stores.orders.rows, stores.orders.rows);
  assert.equal(Object.hasOwn(loaded.stores.plain, 'keyPath'), false);
  assert.deepEqual(loaded.stores.plain.rows, stores.plain.rows);
  dbApi.endSession(s.id);
});

test('self-repair: literal "$" replacement does not expand regex tokens and symlinks cannot escape scope', () => {
  const target = path.join(scopeDir, 'app.js');
  const secret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(target, 'const msg = "OLD";\n');
  fs.writeFileSync(secret, 'TOP_SECRET\n');
  const linkPath = path.join(scopeDir, 'escape.txt');
  let linked = false;
  try { fs.symlinkSync(secret, linkPath); linked = true; } catch { /* platform without symlink perms */ }

  repair.setEnabled(true, { by: 'test' });
  repair.applyPatch({ file: target, find: 'OLD', replace: '$& $$ $1' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'const msg = "$& $$ $1";\n');
  if (linked) {
    assert.throws(() => repair.applyPatch({ file: linkPath, find: 'TOP', replace: 'NOPE' }), /outside the configured scope/i);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'TOP_SECRET\n');
  }
});

test('session-viz: diffCausality matches identical cross-session edges despite different action IDs', () => {
  const actionsA = [
    { id: 10, type: 'dom.click', ok: 0, error: 'Element not found', params: { selector: '#save' }, started_at: '2026-01-01T00:00:01Z', duration_ms: 5 },
    { id: 11, type: 'dom.click', ok: 1, params: { selector: '#save-v2' }, started_at: '2026-01-01T00:00:02Z', duration_ms: 5 },
  ];
  const actionsB = [
    { id: 500, type: 'dom.click', ok: 0, error: 'Element not found', params: { selector: '#save' }, started_at: '2026-01-02T00:00:01Z', duration_ms: 5 },
    { id: 501, type: 'dom.click', ok: 1, params: { selector: '#save-v2' }, started_at: '2026-01-02T00:00:02Z', duration_ms: 5 },
  ];
  const d = diffCausality(actionsA, actionsB);
  assert.equal(d.inferred.added.length, 0);
  assert.equal(d.inferred.removed.length, 0);
  assert.ok(d.inferred.kept >= 1, 'identical cross-session causality edge should be matched as kept');
});

test('crv-verify: strict parseExpect validation, briefRow truncation marker, and diffToExpect round-trip', () => {
  assert.throws(() => parseExpect([{ store: 'notes', added: '1' }]), /non-negative integer/);
  assert.throws(() => parseExpect([{ store: 'notes', added: 1.5 }]), /non-negative integer/);
  assert.throws(() => parseExpect([{ store: 'notes', unchanged: true, added: 1 }]), /cannot combine/);
  assert.throws(() => parseExpect([{ store: 'notes', unchanged: 'yes' }]), /boolean/);
  assert.throws(() => parseExpect('notes:+1,notes:+2'), /duplicate expectation/);
  assert.throws(() => parseExpect('notes:~1~2'), /duplicate changed/);

  const big = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, i]));
  assert.equal(briefRow(big).__truncatedKeys, 3);

  const summary = { notes: { added: 1, removed: 0, changed: 2 }, tags: { added: 0, removed: 0, changed: 0 } };
  const diff = { notes: { keyPath: 'id', added: [{ id: 'n1', title: 'hi' }], removed: [], changed: [] } };
  const gen = diffToExpect(summary, diff, { stores: ['notes', 'tags'] });
  assert.equal(gen.expect, 'notes:+1~2,tags:same');
  assert.deepEqual(gen.assertChecks, [{ store: 'notes', where: { id: 'n1' }, count: 1 }]);
  const parsed = parseExpect(gen.expect);
  assert.equal(evaluateExpectations(summary, parsed).passed, true);
});

test('ai: buildPrompt includes compressed viz/errors/intents and does not starve actions behind huge diffs', () => {
  const session = { id: 1, goal: 'verify order save', context: 'automated' };
  const actions = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1, type: 'dom.click', ok: true, params: { selector: `#btn-${i}` }, result: { clicked: true },
    intent: `click button ${i}`, started_at: '2026-01-01T00:00:00Z', duration_ms: 12,
  }));
  const hugeDiffs = Array.from({ length: 15 }, (_, i) => ({
    id: i + 1, snapshot_from_id: 1, snapshot_to_id: 2, computed_at: '2026-01-01T00:00:01Z',
    summary: { orders: { added: 1, removed: 0, changed: 0 } },
    diff: { orders: { added: [{ id: i, payload: 'x'.repeat(3000) }], removed: [], changed: [] } },
  }));
  const { user_prompt } = buildPrompt({
    session, actions, snapshots: [], diffs: hugeDiffs, question: 'what happened?',
    viz: { episodes: [{ id: 1, label: 'save flow', kind: 'mutation', count: 5, failed: 0 }], stateMachine: { insights: ['clean'] }, causality: [], recordedRepairEdges: [] },
    consoleErrors: [{ level: 'error', message: 'BoomError: fail', ts: '2026-01-01T00:00:02Z' }],
    netErrors: [{ method: 'POST', url: '/api/save', status: 500, error: 'HTTP 500' }],
    verityRuns: [{ id: 1, label: 'smoke', passed: 1, pass_count: 3, fail_count: 0 }],
    knownIssues: [{ id: 'ki-1', description: 'known', remediation: 'retry' }],
  });
  const parsed = JSON.parse(user_prompt);
  assert.ok(parsed.actions.length === 5, 'actions must survive even with huge diffs');
  assert.equal(parsed.actions[0].intent, 'click button 4');
  assert.equal(parsed.consoleErrors[0].message, 'BoomError: fail');
  assert.equal(parsed.netErrors[0].status, 500);
  assert.equal(parsed.knownIssues[0].id, 'ki-1');
  assert.ok(user_prompt.length <= 12000);
});

test('friction: buildRelapses tracks macro:: and verity:: resolutions; candidates surface suggestedRetry', () => {
  const resolutions = [
    { key: 'macro::7', type: 'macro', selector: '7', resolved_at: '2026-01-01T00:00:00Z', note: 'fixed step 2' },
    { key: 'verity::checkout', type: 'verity', selector: 'checkout', resolved_at: '2026-01-01T00:00:00Z', note: 'fixed UI' },
  ];
  const actions = [
    { id: 1, session_id: 2, type: 'dom.click', ok: false, error: 'Element not found', params: { macroId: 7, selector: '#buy' }, started_at: '2026-01-02T00:00:00Z' },
  ];
  const verityRuns = [
    { id: 3, session_id: 2, label: 'checkout', passed: 0, fail_count: 1, imported_at: '2026-01-02T00:01:00Z' },
  ];
  const relapses = buildRelapses(resolutions, actions, { verityRuns });
  assert.equal(relapses.length, 2);
  assert.ok(relapses.some((r) => r.key === 'macro::7'));
  assert.ok(relapses.some((r) => r.key === 'verity::checkout'));

  const failActions = Array.from({ length: 4 }, (_, i) => ({
    id: i + 1, session_id: 1, type: 'dom.click', ok: false, error: 'Element not found: #old-save',
    params: { selector: '#old-save' }, started_at: `2026-01-01T00:00:0${i}Z`,
  }));
  const frictionEntries = [{
    targetKind: 'selector', selector: '#old-save',
    recoveries: [{ kind: 'alt-selector', type: 'dom.click', selector: '#new-save', worked: 3, of: 3 }],
  }];
  const cands = buildKnownIssueCandidates(failActions, { frictionEntries });
  assert.equal(cands.length, 1);
  assert.deepEqual(cands[0].suggestedRetry, { type: 'dom.click', params: { selector: '#new-save' } });
});

test('notices + client + read-shape/pipeline edge cases', () => {
  assert.equal(errorNotice({ status: 403, message: 'mutating command refused on non-local origin https://prod.example' })?.key, 'non-local-origin');
  assert.equal(errorNotice({ status: 409, message: 'blocked by WEBSCOUT_RISKY_BLOCK=1; pass ackRisk:true' })?.key, 'risky-blocked');
  assert.equal(errorNotice({ status: 403, message: 'self-repair is disabled on this relay' })?.key, 'repair-disabled');

  const stub = buildVerityScenarioStub({
    id: 1, name: 'click-wait-macro',
    steps: [{ type: 'dom.clickWait', params: { selector: '#go', waitSelector: '#done', text: 'Saved' } }],
  });
  assert.equal(stub.scenario.steps.length, 2);
  assert.equal(stub.scenario.steps[0].action, 'invoke');
  assert.equal(stub.scenario.steps[1].action, 'wait_text_contains');

  assert.equal(sizeOf(undefined), 0);
  const pipe = createReadPipeline({ bump: () => {} });
  const arr = [1, 2, 3];
  const shaped = pipe.shape({ sessionId: 1, type: 'eval', agentName: 'default', params: {}, cacheKey: 'k', full: arr, hit: true, entry: { cachedAt: 'now' }, actionId: 1 });
  assert.deepEqual(shaped.out, [1, 2, 3], 'non-plain cached result must not be spread into an object');
});

test('relay live: CSP headers on /dashboard, diff toExpect, action-scoped crv run witness, macro bisect, manifestPath warning, and extended friction check', async () => {
  const relay = await startTestRelay();
  const baseUrl = `http://127.0.0.1:${relay.port}`;
  let state = {
    rows: [{ id: 1, name: 'a' }],
    consoleEntries: [{ level: 'error', message: 'pre-existing boot error', ts: 1 }],
    netEntries: [{ url: '/api/save', status: 200, ts: 1 }],
    domFound: true, domText: 'Saved OK',
    emitErrorOnClick: false,
    emitNetOnClick: true,
    failSelector: '#broken',
  };
  const tab = await connectFakeAgent(relay.port, {
    'idb.snapshot': () => ({ stores: { notes: { keyPath: 'id', rows: state.rows.map((r) => ({ ...r })) } } }),
    'dom.click': (p) => {
      if (p.selector === state.failSelector) throw new Error(`Element not found: ${p.selector}`);
      state.rows.push({ id: state.rows.length + 1, name: 'new' });
      if (state.emitNetOnClick) state.netEntries.push({ url: '/api/save', status: 200, ts: Date.now() + state.netEntries.length });
      if (state.emitErrorOnClick) state.consoleEntries.push({ level: 'error', message: 'Uncaught TypeError', ts: Date.now() + state.consoleEntries.length });
      return { clicked: true, mutated: true };
    },
    'console.log': () => ({ entries: state.consoleEntries.slice() }),
    'net.log': () => ({ entries: state.netEntries.slice() }),
    'dom.query': (p) => ({ found: state.domFound, matchCount: state.domFound ? 1 : 0, text: state.domText, selector: p.selector }),
  }, { name: 'hc-tab', origin: 'http://127.0.0.1:9999' });

  const api = async (method, p, body) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, headers: r.headers, json: await r.json() };
  };

  try {
    const dash = await fetch(`${baseUrl}/dashboard`);
    assert.equal(dash.status, 200);
    assert.match(dash.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(dash.headers.get('x-content-type-options'), 'nosniff');

    const start = await api('POST', '/sessions', { goal: 'hc relay live', context: 'automated', agent: 'hc-tab', briefing: false });
    assert.equal(start.json.ok, true);
    const sid = start.json.result.id;

    // Action-scoped witness: pre-existing boot error must NOT fail consoleNoErrors when action emits 0 new errors
    const passRun = await api('POST', '/crv/run', {
      agent: 'hc-tab', stores: ['notes'], type: 'dom.click', params: { selector: '#save' }, expect: 'notes:+1',
      witness: { consoleNoErrors: true, netOk: '/api/save', domPresent: '#toast', domText: { selector: '#toast', contains: 'Saved' } },
    });
    assert.equal(passRun.json.ok, true);
    assert.equal(passRun.json.result.passed, true);
    assert.equal(passRun.json.result.witness.passed, true);
    assert.equal(passRun.json.result.witness.checks.length, 4);

    // diff with toExpect: true
    const diffRes = await api('POST', '/state/diff', {
      idA: passRun.json.result.baselineSnapshotId,
      idB: passRun.json.result.afterSnapshotId,
      toExpect: true,
    });
    assert.equal(diffRes.json.ok, true);
    assert.equal(diffRes.json.result.suggestedExpect.expect, 'notes:+1');

    // Action-scoped witness fails when action emits a NEW console error or no NEW /api/save
    state.emitErrorOnClick = true;
    state.emitNetOnClick = false;
    const failRun = await api('POST', '/crv/run', {
      agent: 'hc-tab', stores: ['notes'], type: 'dom.click', params: { selector: '#save' }, expect: 'notes:+1',
      witness: { consoleNoErrors: true, netOk: '/api/save' },
    });
    assert.equal(failRun.json.ok, true);
    assert.equal(failRun.json.result.passed, false);
    assert.equal(failRun.json.result.witness.passed, false);
    assert.equal(failRun.json.result.witness.checks[0].pass, false, 'new console error fails witness');
    assert.equal(failRun.json.result.witness.checks[1].pass, false, 'stale earlier /api/save must not satisfy netOk');

    // macro run --bisect isolates failing step cleanly
    const rec = await api('POST', '/macros', { name: 'bisect-demo', sessionId: sid });
    assert.equal(rec.json.ok, true);
    const mid = rec.json.result.id;
    await api('PUT', `/macros/${mid}/steps`, {
      steps: [
        { type: 'dom.click', params: { selector: '#save' } },
        { type: 'dom.click', params: { selector: '#broken' } },
      ],
    });
    const bisected = await api('POST', `/macros/${mid}/run`, { agent: 'hc-tab', bisect: true });
    assert.equal(bisected.json.ok, true);
    assert.equal(bisected.json.result.bisect.failedStep, 2);
    assert.equal(bisected.json.result.bisect.lastOkStep, 1);
    assert.equal(bisected.json.result.bisect.culprit.type, 'dom.click');

    // extended friction check kinds accepted cleanly
    const chk = await api('GET', '/friction/check?failOn=worsening,review,relapse,macro,verity,host');
    assert.equal(chk.json.ok, true);
    assert.ok(Object.hasOwn(chk.json.result.counts, 'macro'));
    assert.ok(Object.hasOwn(chk.json.result.counts, 'verity'));
    assert.ok(Object.hasOwn(chk.json.result.counts, 'host'));

    // caller-side manifestPath warning on session end
    const mf = path.join(testRoot, 'leftover-manifest.json');
    fs.writeFileSync(mf, JSON.stringify({ entries: [{ store: 'notes', ids: ['tmp-1'] }] }));
    const ended = await api('POST', `/sessions/${sid}/end`, { manifestPath: mf });
    assert.equal(ended.json.ok, true);
    assert.ok(ended.json.result.warnings?.some((w) => w.includes('leftover-manifest.json')));

    // Wave 5 security guards: non-JSON POST -> 415, cross-origin Origin -> 403, primitive JSON -> 400, file:// AI URL -> 400
    const ct415 = await fetch(`${baseUrl}/sessions`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'hi' });
    assert.equal(ct415.status, 415);
    const csrf403 = await fetch(`${baseUrl}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ goal: 'x' }),
    });
    assert.equal(csrf403.status, 403);
    const prim400 = await fetch(`${baseUrl}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([1, 2, 3]),
    });
    assert.equal(prim400.status, 400);
    const badCfg = await api('PUT', '/config', { aiBackendUrl: 'file:///etc/passwd' });
    assert.equal(badCfg.status, 400);

    // Wave 5: GET /friction/check?failOn=verity fails when an imported Verity run has passed: 0
    const verityImp = await api('POST', '/verity/import', {
      sessionId: sid,
      label: 'checkout-gate',
      result: { passed: false, steps: [{ name: 's1', passed: false }] },
    });
    assert.equal(verityImp.json.ok, true);
    const verityChk = await api('GET', '/friction/check?failOn=verity');
    assert.equal(verityChk.json.ok, true);
    assert.equal(verityChk.json.result.ok, false);
    assert.ok(verityChk.json.result.counts.verity >= 1);

    // Wave 7: cleanup validates session existence up front
    const missingCleanup = await api('POST', '/sessions/999999/cleanup', { stores: ['notes'], keysByStore: { notes: ['k1'] } });
    assert.equal(missingCleanup.status, 404);

    // Follow-up: macro delete immediately invalidates analyticsCache (no 30s lag) and /health?fresh=1 succeeds
    const beforeDel = await api('GET', '/analytics');
    assert.equal(beforeDel.json.ok, true);
    const macrosBefore = beforeDel.json.result.totals.macros;
    const delRes = await api('DELETE', `/macros/${mid}`);
    assert.equal(delRes.json.ok, true);
    const afterDel = await api('GET', '/analytics');
    assert.equal(afterDel.json.result.totals.macros, macrosBefore - 1, 'macro deletion immediately invalidates analyticsCache');
    const freshHealth = await api('GET', '/health?fresh=1');
    assert.equal(freshHealth.json.ok, true);
    assert.ok(Array.isArray(freshHealth.json.result.relay.stale_source_files));
  } finally {
    tab.close();
    await relay.stop();
  }
});

test('Wave 5-8: ai buildPrompt accepts real buildSessionViz output, centers on focusActionId/#id, and compacts snapshots', () => {
  const session = { id: 42, goal: 'verify long flow', context: 'automated' };
  const actions = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    type: i === 10 ? 'dom.click' : 'dom.query',
    ok: i === 10 ? 0 : 1,
    error: i === 10 ? 'Element not found: #target-10' : null,
    params: { selector: `#el-${i}` },
    result: i === 10 ? null : { found: true },
    started_at: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 1000).toISOString(),
    duration_ms: 15,
  }));
  const realViz = buildSessionViz({ session, actions, snapshots: [], diffs: [], consoleEntries: [], netEntries: [] });
  const { user_prompt } = buildPrompt({
    session,
    actions,
    snapshots: [{ id: 1, taken_at: '2026-01-01T00:00:00Z', counts: { emptyStore: 0, notes: 1 }, byte_size: 42 }],
    diffs: [],
    question: 'Why did #11 fail?',
    viz: realViz,
    consoleErrors: [{ level: 'error', message: 'Boom', occurred_at: '2026-01-01T00:00:10Z' }],
    verityRuns: [{ id: 1, label: 'smoke', passed: 0, passed_count: 2, failed_count: 1 }],
  });
  const parsed = JSON.parse(user_prompt);
  assert.ok(parsed.actions.some((a) => a.id === 11), 'question referencing #11 must center window around action 11');
  assert.equal(parsed.snapshots[0].counts.notes, 1);
  assert.equal(Object.hasOwn(parsed.snapshots[0].counts, 'emptyStore'), false, 'zero-count stores stripped');
  assert.equal(parsed.consoleErrors[0].ts, '2026-01-01T00:00:10Z');
  assert.equal(parsed.verityRuns[0].failCount, 1);

  const byFocus = JSON.parse(buildPrompt({
    session, actions, snapshots: [], diffs: [], question: 'explain this failure', focusActionId: 5, viz: realViz,
  }).user_prompt);
  assert.ok(byFocus.actions.some((a) => a.id === 5), 'explicit focusActionId must be included in slice');
});

test('Wave 5-7: db pruneOldResults preserves delivered_bytes, findRedundantCalls skips pruned rows, searchActions works', () => {
  const s = dbApi.startSession({ goal: 'prune + search test', context: 'automated' });
  const t0 = '2020-01-01T00:00:00.000Z';
  const t1 = '2020-01-01T00:00:00.010Z';
  const a1 = dbApi.logAction({ sessionId: s.id, type: 'dom.query', params: { selector: '#search-needle-xyz' }, result: { found: true, text: 'hello' }, ok: true, startedAt: t0, endedAt: t1 });
  const a2 = dbApi.logAction({ sessionId: s.id, type: 'dom.query', params: { selector: '#search-needle-xyz' }, result: { found: true, text: 'hello' }, ok: true, startedAt: t0, endedAt: t1 });
  const beforePrune = dbApi.findRedundantCalls(s.id);
  assert.ok(beforePrune.length >= 1);

  // End session so pruneOldResults (which skips active sessions) can prune its 2020-dated rows
  dbApi.endSession(s.id);
  const old = dbApi.pruneOldResults({ days: 7, dryRun: false });
  assert.ok(old.actions >= 2);
  const afterA1 = dbApi.getActionById(a1);
  assert.ok(afterA1.delivered_bytes > 0, 'delivered_bytes backfilled before nulling result');
  assert.equal(dbApi.findRedundantCalls(s.id).length, 0, 'pruned rows must not be counted as redundant duplicates');

  const hits = dbApi.searchActions('search-needle-xyz', { limit: 10 });
  assert.ok(hits.some((h) => h.actionId === a1 && h.sessionId === s.id));
  // Short (<3 char) query falls back cleanly to SQL scan; pruned result text is no longer returned by FTS5
  const shortHits = dbApi.searchActions('xy', { limit: 10 });
  assert.ok(shortHits.some((h) => h.actionId === a1));
  const prunedResultHits = dbApi.searchActions('hello', { limit: 10 });
  assert.equal(prunedResultHits.some((h) => h.actionId === a1), false, 'pruned result text removed from FTS5 index');
});

test('Wave 5-7: friction integrity, notice fix, help boundary, viz route/fs.patch, report verdict/cycles, calibration hot-reload', () => {
  // notices repair-disabled points to PUT /repair/config
  const n = errorNotice({ status: 403, message: 'self-repair is disabled on this relay' });
  assert.ok(n.next.some((st) => st.http === 'PUT /repair/config' && st.body?.enabled === true));

  // parseSnoozeUntil rejects calendar rollover dates
  assert.throws(() => parseSnoozeUntil('2026-02-31'), /must be a span|date/i);

  // self-drag does not double-count, and failed retries do not double-count wastedTokens
  const dragActions = [
    { id: 1, session_id: 1, type: 'dom.drag', ok: false, error: 'Element not found', params: { selector: '#card', to: '#card' }, started_at: '2026-01-01T00:00:00Z' },
    { id: 2, session_id: 1, type: 'dom.drag', ok: false, error: 'Element not found', params: { selector: '#card', to: '#card' }, started_at: '2026-01-01T00:00:05Z' },
  ];
  const sf = buildSelectorFriction(dragActions, { minFails: 2 });
  assert.equal(sf.length, 1);
  assert.equal(sf[0].failCount, 2, 'self-drag should count once per action, not twice');

  // buildRelapses ignores verity runs with passed === null
  const rel = buildRelapses(
    [{ key: 'verity::smoke', type: 'verity', selector: 'smoke', resolved_at: '2026-01-01T00:00:00Z' }],
    [],
    { verityRuns: [{ id: 1, session_id: 1, label: 'smoke', passed: null, imported_at: '2026-01-02T00:00:00Z' }] },
  );
  assert.equal(rel.length, 0);

  // helpTopic boundary: `help dom click` must not include `dom click-wait`
  const parsedUsage = parseUsage('Usage:\n  dom click <sel>     Click element\n  dom click-wait <s>  Click and wait\n');
  const clickHelp = helpTopic(parsedUsage, 'dom', 'click');
  assert.match(clickHelp, /dom click <sel>/);
  assert.doesNotMatch(clickHelp, /dom click-wait/);

  // session-viz: buildRouteMachine preserves query strings and single-counts intermediate nodes
  const rm = buildRouteMachine([
    { id: 1, hrefChanged: true, hrefBefore: 'http://127.0.0.1/app?tab=1', href: 'http://127.0.0.1/app?tab=2' },
    { id: 2, hrefChanged: true, hrefBefore: 'http://127.0.0.1/app?tab=2', href: 'http://127.0.0.1/app?tab=3' },
  ]);
  const tab2 = rm.nodes.find((node) => node.route === '/app?tab=2');
  assert.ok(tab2, 'query string preserved in route machine');
  assert.equal(tab2.visits, 1, 'intermediate route visit counted once');

  // session-viz: fs.patch classified as mutating in buildSessionViz waste/episodes
  const vizPatch = buildSessionViz({
    session: { id: 1, goal: 'repair' },
    actions: [
      { id: 1, type: 'dom.query', ok: 1, params: { selector: '#x' }, result: { found: false }, started_at: '2026-01-01T00:00:00Z' },
      { id: 2, type: 'fs.patch', ok: 1, params: { file: 'a.js' }, result: { patched: true }, started_at: '2026-01-01T00:00:01Z' },
      { id: 3, type: 'dom.query', ok: 1, params: { selector: '#x' }, result: { found: true }, started_at: '2026-01-01T00:00:02Z' },
    ],
    snapshots: [], diffs: [], consoleEntries: [], netEntries: [],
  });
  assert.equal(vizPatch.waste.totals.wastedCalls, 0, 'read after fs.patch must not be flagged as redundant');

  // report.mjs: executive verdict + cycle safety + knownIssue annotation
  const reportActions = [
    { id: 1, type: 'dom.click', ok: 0, error: 'boom', params: { selector: '#x' }, started_at: '2026-01-01T00:00:00Z', duration_ms: 10 },
    { id: 2, type: 'dom.click', ok: 1, params: { selector: '#y' }, started_at: '2026-01-01T00:00:01Z', duration_ms: 10 },
  ];
  const reportViz = buildSessionViz({ session: { id: 7, goal: 'test | pipe' }, actions: reportActions, snapshots: [], diffs: [], consoleEntries: [], netEntries: [] });
  reportViz.causality = { ...reportViz.causality, edges: [{ from: 1, to: 2, kind: 'retry' }, { from: 2, to: 1, kind: 'retry' }] };
  const md = buildReportMarkdown({
    session: { id: 7, goal: 'test | pipe', status: 'ended', started_at: '2026-01-01T00:00:00Z', tags: ['smoke'] },
    actions: reportActions,
    snapshots: [],
    diffs: [],
    console: [{ level: 'error', message: 'TypeError', occurred_at: '2026-01-01T00:00:00Z', knownIssue: { id: 'ki-9' } }],
    net: [],
    viz: reportViz,
  });
  assert.match(md, /Verdict:/);
  assert.match(md, /ki-9/);

  // token-estimate.mjs: hot-reloads calibration file without resetCalibrationCache()
  const v1 = { calibratedAt: new Date().toISOString(), source: 'test-v1', kinds: { json: { ratio: 3.1, low: 2.8, high: 3.4 }, html: { ratio: 3.0, low: 2.7, high: 3.3 }, prose: { ratio: 4.0, low: 3.6, high: 4.4 } } };
  fs.writeFileSync(calPath, JSON.stringify(v1));
  assert.equal(tokenEst.estimatorInfo().kinds.json.ratio, 3.1);
  const v2 = { ...v1, source: 'test-v2-longer', kinds: { ...v1.kinds, json: { ratio: 3.7, low: 3.3, high: 4.1 } } };
  fs.writeFileSync(calPath, JSON.stringify(v2));
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(calPath, future, future);
  assert.equal(tokenEst.estimatorInfo().kinds.json.ratio, 3.7, 'token-estimate hot-reloaded updated calibration file');
});
