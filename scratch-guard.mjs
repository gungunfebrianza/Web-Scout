// Watchdog for a scratch dir + browser: exits with the owner. Spawned detached by
// scratch.mjs so the browser tree and profile are reclaimed even when the owner is
// SIGKILLed / crashes / loses power to the parent (no exit handler can run then).
// Stand-in for a Windows Job Object (KILL_ON_JOB_CLOSE), which Node cannot create
// without a native helper. Usage: node scratch-guard.mjs <ownerPid> <browserPid> <dir>
//   (also --reap <dir> and --when-gone <pid> <dir>, below)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPidAlive, killTree, removeDirSync, PREFIXES, scratchRoot, norm, readMarker, profileInUse } from './scratch.mjs';

function isAllowedScratchTarget(target, { allowMissing = false } = {}) {
  if (!target || !PREFIXES.some((p) => path.basename(target).startsWith(p))) return false;
  const resolved = norm(target);
  const roots = [norm(scratchRoot()), norm(os.tmpdir())];
  const underRoot = roots.some((r) => resolved.startsWith(`${r}${path.sep}`));
  if (!underRoot) return false;
  try {
    return !fs.lstatSync(target).isSymbolicLink();
  } catch (err) {
    return allowMissing && err?.code === 'ENOENT';
  }
}

// --reap <dir>: a dir whose files stayed locked (AV scan, indexer) past the owner's own retries. Keep
// trying in the background for up to two minutes instead of leaving it for the next sweep.
if (process.argv[2] === '--reap') {
  const target = process.argv[3];
  if (!isAllowedScratchTarget(target)) process.exit(2);
  const until = Date.now() + 120000;
  const tick = () => {
    if (removeDirSync(target, { attempts: 3, quiet: true }) || Date.now() > until) process.exit(0);
    setTimeout(tick, 2000);
  };
  tick();
} else if (process.argv[2] === '--when-gone') {
  // --when-gone <pid> <dir>: a browser that outlives its launcher (headless "crv launch" tab). Once <pid>
  // is gone, remove <dir> - unless the marker was re-pointed at another owner (the tab was relaunched on
  // the same profile; that launch has its own watcher) or a browser process still runs on the profile.
  const [pid, target] = [Number(process.argv[3]), process.argv[4]];
  if (!isAllowedScratchTarget(target, { allowMissing: true }) || !pid) process.exit(2);
  let goneAt = 0;
  const tick = () => {
    if (!fs.existsSync(target)) process.exit(0);
    if (isPidAlive(pid)) { setTimeout(tick, 1000); return; }
    const marker = readMarker(target);
    if (marker && marker.pid !== pid && isPidAlive(marker.pid)) process.exit(0);
    goneAt ||= Date.now();
    // Chromium's helper processes can outlive the browser pid by a moment; give up after ten minutes
    // of "still in use" and leave it to the sweep.
    if (profileInUse(target)) { if (Date.now() - goneAt > 10 * 60 * 1000) process.exit(0); setTimeout(tick, 2000); return; }
    removeDirSync(target, { quiet: true });
    process.exit(0);
  };
  tick();
} else {
const [owner, browser, dir] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
if (!isAllowedScratchTarget(dir, { allowMissing: true }) || !owner || !browser) process.exit(2);

const timer = setInterval(() => {
  if (isPidAlive(owner)) {
    if (!isPidAlive(browser)) { clearInterval(timer); process.exit(0); } // owner handles its own cleanup
    return;
  }
  clearInterval(timer);
  killTree(browser); // children first: the browser locks its profile
  removeDirSync(dir, { quiet: true });
  process.exit(0);
}, 500);
}
