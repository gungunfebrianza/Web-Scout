// flaky-sweep.mjs's summarizeRun: pulls failing test names and run-tests.mjs leak lines out of a run's output,
// and importing the module must not start a sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeRun } from './flaky-sweep.mjs';
import { isIgnoredLeak, formatLeakNames, splitRealTempGain } from './leak-ignore.mjs';
import { tmpDir, MARKER } from './scratch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('isIgnoredLeak is per-platform: PowerShell probe ignored on win32 only', () => {
  assert.equal(isIgnoredLeak('__PSScriptPolicyTest_abc.ps1', 'win32'), true);
  assert.equal(isIgnoredLeak('__PSScriptPolicyTest_abc.ps1', 'linux'), false);
  assert.equal(isIgnoredLeak('msedge_x', 'linux'), false);
  assert.equal(isIgnoredLeak('node-compile-cache', 'linux'), true);
  assert.equal(isIgnoredLeak('wl-abc', 'win32'), false);
});

test('formatLeakNames caps at 20 and reports the rest', () => {
  const names = Array.from({ length: 23 }, (_, i) => 'n' + i);
  const s = formatLeakNames(names);
  assert.ok(s.endsWith('+3 more') && s.includes('n19') && !s.includes('n20'));
  assert.equal(formatLeakNames(['a', 'b']), 'a, b');
});

test('summarizeRun extracts failing test names and leak report lines', () => {
  const out = [
    'TAP version 13', 'ok 1 - fine', 'not ok 2 - broken thing # TODO', '    not ok 1 - nested bad', 'not ok 2 - broken thing',
    '--- stderr ---',
    'run-tests: stopped 2 detached helper process(es) the tests left running (leak - fix them).',
    'run-tests: leaked: wl-abc, webscout-profile-1',
    'run-tests: 2 scratch entries left in the private root (tests that leaked - fix them); 0 orphan browser(s) killed',
    'run-tests: FAIL - the run leaked (entries left in its private root).',
  ].join('\r\n');
  const s = summarizeRun(out);
  assert.deepEqual(s.failed, ['broken thing', 'nested bad']);
  assert.equal(s.leaks.length, 4);
  assert.ok(s.leaks.some((l) => l.includes('wl-abc, webscout-profile-1')));
});

test('summarizeRun on a clean run is empty (a zero-entry summary line is not a leak)', () => {
  assert.deepEqual(summarizeRun('ok 1 - a\nrun-tests: 0 scratch entries left in the private root; 0 orphan browser(s) killed'), { failed: [], leaks: [] });
  assert.deepEqual(summarizeRun(undefined), { failed: [], leaks: [] });
});

test('splitRealTempGain: a live owner not stamped with this run is foreign; the run\'s own dirs and dead owners are leaks', () => {
  const markers = {
    '/t/webscout-crv-tab-profile-8791': { pid: 10, runRoot: null }, // operator's tab, alive
    '/t/webscout-browser-profile-other': { pid: 11, runRoot: '/t/webscout-testroot-OTHER' }, // another suite's, alive
    '/t/webscout-browser-profile-ours': { pid: 12, runRoot: '/t/webscout-testroot-ME' }, // the run's, alive: still a leak
    '/t/webscout-crv-tab-profile-9000': { pid: 99, runRoot: null }, // owner dead
  };
  const deps = {
    readMarker: (d) => markers[d] ?? null, isAlive: (pid) => pid < 50, same: (a, b) => a === b,
    inUse: (d) => d === '/t/webscout-crv-tab-profile-headed',
  };
  const r = splitRealTempGain(['webscout-crv-tab-profile-8791', 'webscout-browser-profile-other', 'webscout-browser-profile-ours', 'webscout-crv-tab-profile-9000', 'webscout-crv-tab-profile-headed', 'webscout-crv-tab-profile-gone'], '/t/', '/t/webscout-testroot-ME', deps);
  assert.deepEqual(r.foreign, ['webscout-crv-tab-profile-8791', 'webscout-browser-profile-other', 'webscout-crv-tab-profile-headed']);
  assert.deepEqual(r.leaked, ['webscout-browser-profile-ours', 'webscout-crv-tab-profile-9000', 'webscout-crv-tab-profile-gone']);
});

test('run-tests: a CRV tab profile a live browser outside the run creates meanwhile is reported, not counted as the run\'s leak', () => {
  const outer = tmpDir('webscout-test-runtests-');
  const fixture = path.join(outer, 'fixture.test.mjs');
  // Stands in for "crv launch" run by an operator while the suite runs: a marked profile in the real temp dir,
  // owned by a live process (this test) and made outside the run (no runRoot).
  fs.writeFileSync(fixture, `
    import { test } from 'node:test';
    import fs from 'node:fs';
    import path from 'node:path';
    const d = path.join(process.env.OUTER_TMP, 'webscout-crv-tab-profile-' + process.pid);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, ${JSON.stringify(MARKER)}), JSON.stringify({ pid: Number(process.env.FOREIGN_OWNER), createdAt: Date.now(), runRoot: null }));
    test('ok', () => {});
  `);
  const r = spawnSync(process.execPath, [path.join(here, 'run-tests.mjs'), fixture], {
    cwd: here, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer, OUTER_TMP: outer, FOREIGN_OWNER: String(process.pid), NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /real temp gained 0 web-scout dir\(s\); not counted: 1 owned by a live browser started outside the run \(webscout-crv-tab-profile-\d+\)/);
});
