// Scratch dirs (headless-browser profiles, test fixtures) with a guaranteed lifecycle.
//
// Before this, browser-harness.mjs mkdtemp'd a profile under %TEMP% and relied on one
// `child.kill()` + a best-effort rmSync: a crash, Ctrl+C or a browser that outlived its
// parent left ~460 MB profiles and orphan msedge.exe trees behind. Now:
//   - every scratch dir carries an owner marker (pid + start time),
//   - the process tree is killed BEFORE the dir is deleted (Edge locks the profile),
//   - exit / SIGINT / SIGTERM / SIGBREAK run the same cleanup,
//   - sweepStale() reclaims dirs whose owner died without cleaning up (SIGKILL, power loss),
//     and kills orphan browsers whose --user-data-dir is one of those dirs.
// The sweep only ever touches directories whose name starts with one of PREFIXES, never
// follows symlinks/junctions, and only kills a browser whose command line names a dir it
// is about to delete.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Where scratch dirs live. WEBSCOUT_TMPDIR (set by run-tests.mjs) isolates a whole run under
// one private root so a single delete reclaims everything.
export const scratchRoot = () => process.env.WEBSCOUT_TMPDIR || os.tmpdir();
export const MARKER = '.webscout-owner.json';
// Bumped whenever the scratch/harness lifecycle changes in a way an older vendored copy lacks. Stamped into every
// marker and ledger event, so a leaked dir names the copy that made it ("harness 0 / no marker" = a pre-marker copy).
export const HARNESS_VERSION = 3; // 3: Job Object containment, leak gate, slot cap (win-job/browser-slots/browser-reaper)
export const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PREFIXES = [
  'webscout-browser-profile-',
  'webscout-crv-tab-profile-',
  'webscout-net-console-known-issues-',
];
// Not created by this repo (no hits in it); swept only on request.
export const FOREIGN_PREFIXES = ['wl-browser-', 'wl-story-', 'wl-anchor-'];
export const STALE_UNOWNED_MS = 24 * 60 * 60 * 1000;
const BROWSER_NAMES = ['msedge.exe', 'chrome.exe', 'msedge', 'chrome', 'google-chrome', 'chromium', 'microsoft-edge'];

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const warn = (msg) => { try { process.stderr.write(`webscout scratch: ${msg}\n`); } catch { /* stderr closed */ } };

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// Wall-clock start of a live pid (ms epoch), or null when it cannot be read. Only used to
// catch PID reuse for markers old enough that reuse is plausible.
function pidStartTime(pid) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      const t = Date.parse(r.stdout.trim());
      return Number.isFinite(t) ? t : null;
    }
    const r = spawnSync('ps', ['-o', 'etimes=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    const s = Number(r.stdout.trim());
    return Number.isFinite(s) ? Date.now() - s * 1000 : null;
  } catch { return null; }
}

// Kills `pid` and all descendants. Windows: taskkill /T /F. POSIX: the process group when
// the child was spawned detached, else the pid alone.
export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    else { try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); } }
  } catch { /* already gone */ }
}

export function isRealDir(p) {
  try { const s = fs.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; }
}

// Delete with backoff (Windows holds locks briefly after a browser dies). Never throws:
// a leftover dir is logged and left for the next sweep. Refuses symlinks/junctions.
export function removeDirSync(dir, { attempts = 12, quiet = false } = {}) {
  if (!isRealDir(dir)) return !fs.existsSync(dir) && !isSymlink(dir);
  let delay = 100;
  for (let i = 0; i < attempts; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); } catch { /* retry below */ }
    if (!fs.existsSync(dir)) return true;
    sleepSync(delay);
    delay = Math.min(delay * 1.6, 800);
  }
  // Locked files under a browser profile usually mean a browser process is STILL RUNNING on it - say so;
  // "files still locked" alone read like housekeeping while 68 leaked browsers pinned the CPU (2026-10-08).
  if (!quiet) warn(`could not fully remove ${dir} (files still locked - a process may still be running on it; "node tools/web-scout/cli.mjs browsers" lists them); the next sweep will retry`);
  return false;
}
function isSymlink(p) { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } }

// runRoot: the run-tests.mjs private root the creator ran under (null outside a test run). A dir in the
// REAL temp dir whose marker names another root (or none) and whose owner is alive was made by something
// running beside the suite - an operator's CRV tab, another project's e2e - not leaked by the run.
function writeMarker(dir, pid) {
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ pid, createdAt: Date.now(), creator: process.pid, harness: HARNESS_VERSION, source: HARNESS_DIR, runRoot: process.env.WEBSCOUT_TMPDIR || null }));
}
export function readMarker(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
    return Number.isInteger(m.pid) && Number.isFinite(m.createdAt) ? m : null;
  } catch { return null; }
}

// --- live registry + exit hooks -------------------------------------------------------
const GUARD = fileURLToPath(new URL('./scratch-guard.mjs', import.meta.url));
// WEBSCOUT_SCRATCH_LOG=1 appends {dir, bytes, files} at dispose to <root>/webscout-scratch-log.jsonl:
// how big a profile got, to decide whether slimmer flags / a seeded template are worth it.
function logFootprint(dir) {
  if (process.env.WEBSCOUT_SCRATCH_LOG !== '1' || !fs.existsSync(dir)) return;
  try {
    const file = path.join(scratchRoot(), 'webscout-scratch-log.jsonl');
    try { if (fs.statSync(file).size > LEDGER_MAX_BYTES) fs.renameSync(file, `${file}.old`); } catch { /* no log yet */ }
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), dir: path.basename(dir), bytes: dirSize(dir) })}\n`);
  } catch { /* logging only */ }
}
// Always-on, tiny append-only ledger of marked-dir lifecycle events (create / track / dispose), read by
// the relay's host-health panels: per-session scratch cost, and "14 new profiles a day" creation trends.
// Never throws, and rotates itself so it cannot become the next leak.
export const LEDGER_NAME = 'webscout-scratch-ledger.jsonl';
const LEDGER_MAX_BYTES = 512 * 1024;
export const ledgerPath = () => path.join(scratchRoot(), LEDGER_NAME);
function ledger(event) {
  try {
    const file = ledgerPath();
    try { if (fs.statSync(file).size > LEDGER_MAX_BYTES) fs.renameSync(file, `${file}.old`); } catch { /* no ledger yet */ }
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}
`);
  } catch { /* observability only */ }
}
// One line per implicit sweep that actually reclaimed something, so a leak shows up as a trend in the ledger.
export function recordSweep(result, via) {
  if (!result || result.dryRun || !result.removed.length) return;
  ledger({ ev: 'sweep', via, removed: result.removed.length, freedBytes: result.freedBytes, failed: result.failed.length, unmarked: result.unmarked ?? 0, harness: HARNESS_VERSION, from: HARNESS_DIR });
}
const ledgered = new Set(); // marked dirs this process created: the only ones whose dispose is ledgered
const live = new Map(); // dir -> { pids:Set<number> }
let hooked = false;

export function cleanupAllSync() {
  for (const [dir, entry] of [...live]) {
    for (const pid of entry.pids) killTree(pid); // children first: the browser locks the profile
    const released = removeDirSync(dir);
    if (!released) reapLater(dir);
    if (ledgered.delete(dir)) ledger({ ev: 'dispose', dir: path.basename(dir), released, processes: entry.pids.size, via: 'exit' });
    live.delete(dir);
  }
}

function installHooks() {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => { try { cleanupAllSync(); } catch { /* never throw from exit */ } });
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGBREAK', 149]]) {
    try {
      process.on(sig, () => { try { cleanupAllSync(); } catch { /* best effort */ } process.exit(code); });
    } catch { /* signal not supported on this platform */ }
  }
}

// Creates `<tmp>/<prefix><random>` with an owner marker (owner defaults to this process).
// `dir` pins an exact path instead (used for the per-port CRV tab profile).
export function createScratchDir(prefix, { dir, ownerPid = process.pid, baseDir = scratchRoot(), marker = true } = {}) {
  let target = dir;
  if (target) fs.mkdirSync(target, { recursive: true });
  else target = fs.mkdtempSync(path.join(baseDir, prefix));
  if (marker) {
    writeMarker(target, ownerPid);
    ledgered.add(target);
    ledger({ ev: 'create', dir: path.basename(target), source: PREFIXES.find((p) => path.basename(target).startsWith(p)) ?? prefix, owner: ownerPid, harness: HARNESS_VERSION, from: HARNESS_DIR });
  }
  return target;
}

// Re-points the marker at another owner - for a browser meant to outlive this process (crv launch).
export function setOwner(dir, pid) { writeMarker(dir, pid); }

// True while any process (browser root or child) runs with --user-data-dir=<dir>.
const userDataDirOf = (commandLine) => { const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(commandLine); return m ? (m[1] ?? m[2]) : null; };
export function profileInUse(dir, procs = listBrowserProcesses()) {
  const want = norm(dir);
  return procs.some((p) => { const d = userDataDirOf(p.commandLine || ''); return !!d && norm(d) === want; });
}

// For a browser that outlives the process that launched it (a headless "crv launch" tab): a detached
// watcher removes the profile once that browser is gone. Before, the profile stayed in the temp dir
// after the tab was killed until some later launchBrowser() happened to sweep it - and a suite run
// that overlapped the tab counted it as its own leak.
export function removeWhenGone(dir, pid) {
  try { spawn(process.execPath, [GUARD, '--when-gone', String(pid), dir], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* the sweep is the backstop */ }
}

// Registers a dir (and optional child pids) for cleanup on exit/signals. Returns
// { dir, track(pid), dispose() }. dispose() is idempotent: tree-kill, then delete.
export function ownScratchDir(dir) {
  installHooks();
  let entry = live.get(dir);
  if (!entry) {
    entry = { pids: new Set() };
    live.set(dir, entry);
  }
  return {
    dir,
    track(pid) { if (!pid) return; entry.pids.add(pid); if (ledgered.has(dir)) ledger({ ev: 'track', dir: path.basename(dir), pid }); },
    // Detached watchdog: kills `pid`'s tree and removes the dir if this process dies uncleanly.
    guard(pid) { try { spawn(process.execPath, [GUARD, String(process.pid), String(pid), dir], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* sweep is the backstop */ } }, // marker owner stays this process: if we die, the sweep kills the browser
    dispose() {
      if (!live.has(dir)) return;
      const pidCount = entry.pids.size;
      for (const pid of entry.pids) killTree(pid);
      entry.pids.clear();
      if (pidCount) sleepSync(150);
      logFootprint(dir);
      const released = removeDirSync(dir);
      if (!released) reapLater(dir);
      if (ledgered.delete(dir)) ledger({ ev: 'dispose', dir: path.basename(dir), released, processes: pidCount });
      live.delete(dir);
    },
  };
}

// Files still locked after the inline retries: hand the dir to a detached process that keeps trying for
// two minutes, so a slow antivirus scan does not turn into a leaked profile.
export function reapLater(dir) {
  try { spawn(process.execPath, [GUARD, '--reap', dir], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* the sweep is the backstop */ }
}

// try/finally wrapper: fn(dir, handle) - dir is removed on return, throw, or timeout.
export async function withScratchDir(prefix, fn, opts = {}) {
  const handle = ownScratchDir(createScratchDir(prefix, opts));
  try { return await fn(handle.dir, handle); } finally { handle.dispose(); }
}

// --- sweep ----------------------------------------------------------------------------
export function dirSize(dir) {
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      const p = path.join(d, n);
      try {
        const s = fs.lstatSync(p);
        if (s.isSymbolicLink()) continue;
        if (s.isDirectory()) stack.push(p); else bytes += s.size;
      } catch { /* vanished */ }
    }
  }
  return bytes;
}

export const norm = (p) => {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'linux' ? cleaned : cleaned.toLowerCase();
};

// Root browser processes (and their command lines) as [{pid, commandLine}].
export function listBrowserProcesses(names = BROWSER_NAMES) {
  try {
    if (process.platform === 'win32') {
      const filter = names.filter((n) => n.endsWith('.exe')).map((n) => `Name='${n}'`).join(' OR ');
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
      const raw = r.stdout.trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return (Array.isArray(parsed) ? parsed : [parsed]).filter((x) => x.CommandLine).map((x) => ({ pid: x.ProcessId, ppid: x.ParentProcessId, commandLine: x.CommandLine }));
    }
    const r = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return r.stdout.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), commandLine: m[3] }));
  } catch { return []; }
}

// A dir is stale when its marker's owner is dead (or the pid was reused), or - with no
// marker - when it is older than STALE_UNOWNED_MS.
export function isStale(dir, { now = Date.now(), staleUnownedMs = STALE_UNOWNED_MS } = {}) {
  const marker = readMarker(dir);
  if (!marker) {
    try { return now - fs.lstatSync(dir).mtimeMs > staleUnownedMs; } catch { return false; }
  }
  if (!isPidAlive(marker.pid)) return true;
  if (now - marker.createdAt > staleUnownedMs) {
    const started = pidStartTime(marker.pid);
    if (started !== null && started > marker.createdAt + 5000) return true; // pid reused by someone else
  }
  return false;
}

// Reclaims stale scratch dirs under `baseDir`. dryRun lists without touching anything.
// Options: prefixes, includeForeign (wl-*), browserNames (tests inject 'node.exe').
export function sweepStale({ dryRun = false, markerOnly = false, baseDir = scratchRoot(), prefixes = PREFIXES, includeForeign = false, browserNames = BROWSER_NAMES, now = Date.now(), staleUnownedMs = STALE_UNOWNED_MS, only = null } = {}) {
  const active = includeForeign ? [...prefixes, ...FOREIGN_PREFIXES] : prefixes;
  const result = { dryRun, scanned: 0, removed: [], skippedLive: 0, failed: [], killedProcesses: [], freedBytes: 0, unmarked: 0 };
  let names = [];
  try { names = fs.readdirSync(baseDir); } catch { return result; }
  const stale = [];
  const unmarked = []; // legacy dirs (pre-marker) not yet old enough to age out
  for (const name of names) {
    if (!active.some((p) => name.startsWith(p))) continue;
    if (only && !only.has(name)) continue; // dashboard cleanup of hand-picked rows
    const full = path.join(baseDir, name);
    if (!isRealDir(full)) continue; // files, symlinks, junctions: never touched
    if (markerOnly && !readMarker(full)) continue; // implicit sweeps only reclaim dirs that prove they are ours
    result.scanned += 1;
    if (isStale(full, { now, staleUnownedMs })) { stale.push(full); if (!readMarker(full)) result.unmarked += 1; }
    else if (!readMarker(full)) unmarked.push(full);
    else result.skippedLive += 1;
  }
  let procs = null;
  if (unmarked.length) {
    // A legacy dir whose browser ROOT process has a dead parent is an orphan, whatever its age.
    procs = listBrowserProcesses(browserNames);
    const named = (c) => { const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(c); return m ? norm(m[1] ?? m[2]) : null; };
    const orphaned = new Set(procs.filter((v) => !/--type=/.test(v.commandLine) && /--headless/.test(v.commandLine) && !isPidAlive(v.ppid)).map((v) => named(v.commandLine)).filter(Boolean));
    for (const d of unmarked) { if (orphaned.has(norm(d))) { stale.push(d); result.unmarked += 1; } else result.skippedLive += 1; }
  }
  if (!stale.length) return result;
  const staleSet = new Set(stale.map(norm));
  // Orphan browsers: only those whose command line names one of the stale dirs exactly.
  const victims = (procs ?? listBrowserProcesses(browserNames)).filter(({ commandLine }) => {
    const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(commandLine);
    return m && staleSet.has(norm(m[1] ?? m[2]));
  });
  for (const v of victims) {
    result.killedProcesses.push(v.pid);
    if (!dryRun) killTree(v.pid);
  }
  if (victims.length && !dryRun) sleepSync(300);
  for (const dir of stale) {
    const bytes = dirSize(dir);
    if (dryRun) { result.removed.push({ dir, bytes }); result.freedBytes += bytes; continue; }
    if (removeDirSync(dir, { quiet: true })) { result.removed.push({ dir, bytes }); result.freedBytes += bytes; }
    else result.failed.push(dir);
  }
  return result;
}

export function formatSweep(r) {
  const mb = (r.freedBytes / 1048576).toFixed(1);
  const verb = r.dryRun ? 'would remove' : 'removed';
  return `${verb} ${r.removed.length} dir(s), ${mb} MB; ${r.killedProcesses.length} orphan browser process(es) ${r.dryRun ? 'would be killed' : 'killed'}; ${r.skippedLive} dir(s) kept (owner alive / too new); ${r.failed.length} failed (locked)`;
}

// --- test fixtures --------------------------------------------------------------------
// Dirs and files the test suite (and old copies of it) create under the temp dir with no owner marker: fixtures,
// per-run databases, relay/serve logs. Each is tiny, but a dev machine accumulates thousands. Only ever swept by age
// (never while newer than STALE_UNOWNED_MS), never when a live relay still owns the name, never through a symlink.
export const FIXTURE_DIR_PREFIXES = [
  'webscout-known-issues-analytics-', 'webscout-events-', 'webscout-autostart-', 'webscout-crv-manifest-',
  'webscout-friction-', 'webscout-mcp-known-issue-', 'webscout-idb-', 'webscout-smoke-', 'webscout-test-', 'webscout-testroot-',
];
export const FIXTURE_FILE_PATTERNS = [
  /^webscout-test-\d+-\d+\.db(-wal|-shm)?$/, /^webscout-serve-\d+\.log$/, /^webscout-static-\d+\.log$/, /^webscout-relay-(\d+)\.log$/,
];
export function sweepFixtures({ dryRun = false, baseDir = scratchRoot(), now = Date.now(), maxAgeMs = STALE_UNOWNED_MS } = {}) {
  const result = { dryRun, removed: 0, freedBytes: 0, failed: 0 };
  let names = [];
  try { names = fs.readdirSync(baseDir); } catch { return result; }
  const livePrivateRoot = process.env.WEBSCOUT_TMPDIR ? norm(process.env.WEBSCOUT_TMPDIR) : null;
  for (const name of names) {
    const full = path.join(baseDir, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink() || now - st.mtimeMs < maxAgeMs) continue;
    if (livePrivateRoot && norm(full) === livePrivateRoot) continue; // a run-tests root is its own owner
    const m = FIXTURE_FILE_PATTERNS.map((re) => re.exec(name)).find(Boolean);
    const isDir = st.isDirectory() && FIXTURE_DIR_PREFIXES.some((p) => name.startsWith(p)) && !PREFIXES.some((p) => name.startsWith(p));
    if (!isDir && !m) continue;
    if (m && m[1] && isPidAlive(readPidFile(path.join(baseDir, `webscout-relay-${m[1]}.pid`)))) continue; // a live relay is still logging here
    const bytes = isDir ? dirSize(full) : st.size;
    if (dryRun) { result.removed += 1; result.freedBytes += bytes; continue; }
    if (isDir ? removeDirSync(full, { quiet: true }) : unlinkQuiet(full)) { result.removed += 1; result.freedBytes += bytes; } else result.failed += 1;
  }
  return result;
}
function readPidFile(file) { try { const t = fs.readFileSync(file, 'utf8').trim(); return t.startsWith('{') ? Number(JSON.parse(t).pid) : Number(t); } catch { return 0; } }
function unlinkQuiet(file) { try { fs.rmSync(file, { force: true }); return !fs.existsSync(file); } catch { return false; } }

// Cheap health check for warnings: counts our dirs and how many are reclaimable. sizes:true
// also walks them (slow with thousands of dirs - `scratch status` only).
export function scratchStats({ baseDir = scratchRoot(), includeForeign = false, sizes = false, now = Date.now() } = {}) {
  const active = includeForeign ? [...PREFIXES, ...FOREIGN_PREFIXES] : PREFIXES;
  const out = { dirs: 0, stale: 0, legacy: 0, staleBytes: sizes ? 0 : undefined };
  let names = [];
  try { names = fs.readdirSync(baseDir); } catch { return out; }
  for (const name of names) {
    if (!active.some((p) => name.startsWith(p))) continue;
    const full = path.join(baseDir, name);
    if (!isRealDir(full)) continue;
    out.dirs += 1;
    if (!readMarker(full)) out.legacy += 1; // no owner marker: made by a pre-marker copy of the harness
    if (isStale(full, { now })) { out.stale += 1; if (sizes) out.staleBytes += dirSize(full); }
  }
  return out;
}

// One-liner for tests and tools: a marked scratch dir under scratchRoot() that is removed on
// process exit / signals even if the caller never cleans up. Returns the path.
// No marker: fixtures are scanned by code under test, which must not see extra files.
export function tmpDir(prefix) { return ownScratchDir(createScratchDir(prefix, { marker: false })).dir; }
