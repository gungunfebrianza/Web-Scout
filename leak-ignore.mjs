// Which names in run-tests.mjs's private scratch root are NOT a leak. Kept in its own module because
// importing run-tests.mjs would run the whole suite. Per-platform so a Linux runner never silently
// ignores a Windows-only name.
export const COMMON_IGNORED = ['node-compile-cache', 'webscout-relays.jsonl', 'webscout-scratch-log.jsonl', 'webscout-scratch-ledger.jsonl', 'webscout-host-samples.jsonl', 'webscout-warn-cache-', 'webscout-browser-ledger.jsonl', 'webscout-browser-slots', 'webscout-browsers-status.json']; // shared-by-design files
export const PLATFORM_IGNORED = {
  // webscout-jobhost: win-job.mjs's compiled host, cached in TEMP on purpose and shared by every launch
  win32: ['msedge_', 'cv_debug.log', '__PSScriptPolicyTest_', 'Importer_', 'webscout-jobhost'], // Importer_*: seen once on the hosted runner right after the tests that call PowerShell (host-health, scratch), nothing in this repo creates that name; __PSScriptPolicyTest_*: PowerShell's own policy probe (seen on the hosted runner), not ours
  linux: ['com.google.Chrome.'], // Chromium's Linux Crashpad/temp socket dirs under TMPDIR
};
export const isIgnoredLeak = (name, platform = process.platform) =>
  [...COMMON_IGNORED, ...(PLATFORM_IGNORED[platform] || [])].some((p) => name.startsWith(p));

// "a, b, ... +N more" - the CI log needs the names, not just a count.
export const formatLeakNames = (names, max = 20) =>
  names.slice(0, max).join(', ') + (names.length > max ? `, +${names.length - max} more` : '');

// Which of the web-scout dirs that appeared in the REAL temp dir during a run are the run's leak. A dir
// whose owner is still alive (marker pid, or a browser running on it) and whose marker does not name this
// run's private root was made by something running beside the suite - an operator's "crv launch" tab,
// another project's e2e run - and is not the run's: counting it failed the suite whenever a CRV tab was
// open. Anything the run's own processes made carries its root (scratch.mjs stamps runRoot), and every
// process of the run has exited by the time this is asked, so a live owner without that stamp is foreign.
//   deps: { readMarker(dir), isAlive(pid), inUse(dir), same(a, b) }
export function splitRealTempGain(names, baseDir, runRoot, deps) {
  const leaked = [];
  const foreign = [];
  for (const name of names) {
    const full = `${baseDir.replace(/[\\/]+$/, '')}/${name}`;
    const marker = deps.readMarker(full);
    const fromRun = !!marker?.runRoot && deps.same(marker.runRoot, runRoot);
    const live = (marker ? deps.isAlive(marker.pid) : false) || deps.inUse(full);
    (live && !fromRun ? foreign : leaked).push(name);
  }
  return { leaked, foreign };
}
