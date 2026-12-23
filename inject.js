// Web-scout in-page agent. Loaded unconditionally from index.html (a single
// small <script> tag) but DORMANT by default - every line below the
// activation check is skipped entirely unless the page was loaded with the
// activation flag. This file, once active, has full DOM/IndexedDB/network
// access - the opposite trust model from tools/ui-verifier (Verity UI
// Relay), which deliberately refuses exactly this. See
// tools/web-scout/README.md for the full security model and non-goals
// before enabling this anywhere but a local dev session.
//
// Activation: `?webscout=1` in the URL, or `localStorage.webscout_enabled
// === '1'` (so it survives a reload without re-adding the query param).
// Relay address defaults to ws://127.0.0.1:8973/agent; override the port
// with `?webscout_port=NNNN`. Multiple tabs can connect at once under
// distinct names via `?webscout_name=NAME` - omitting it (the default,
// unchanged single-tab behavior) connects as 'default'.

(function initWebScout() {
  if (window.__webscoutActive) return;
  const params = new URLSearchParams(location.search);
  const active = params.get('webscout') === '1' || localStorage.getItem('webscout_enabled') === '1';
  if (!active) return;
  window.__webscoutActive = true;

  const port = params.get('webscout_port') || 8973;
  const agentName = params.get('webscout_name');
  // Generated once per SCRIPT EVALUATION, not per WebSocket connection -
  // this line only re-runs on a real navigation (a fresh <script> eval),
  // never on inject.js's own auto-reconnect (`scheduleReconnect` below,
  // which just re-opens a WebSocket inside the SAME still-running page).
  // Confirmed live: a WS drop/reconnect unrelated to any reload (network
  // blip, relay restart, page.hardReload's own SW-unregister step) was
  // enough to bump relay.mjs's connectedAt for this agent name, making
  // `page reload --wait-reconnect` report reconnected:true even though
  // location.reload() never actually tore down this page's JS - a
  // window.__marker__ set before the "reload" survived it. loadId is sent
  // to the relay on every connect (see RELAY_URL below) so waitForReconnect
  // (client.mjs) can require it to actually CHANGE, not just infer a fresh
  // connection from timing.
  const loadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  // Hash of this file, sent on connect so the relay can tell a tab still running
  // an older inject.js from the one on disk. Restamp with `node build-id.mjs --stamp`.
  const AGENT_BUILD = 'a511f78432c5';
  // Sent once per connect (same lifecycle as loadId - a real navigation only, never
  // an in-page reconnect) so the relay can pin a session to the origin it was started
  // against and warn/refuse when a later command targets a DIFFERENT origin under the
  // SAME agent name - confirmed real: an agent name silently served two different
  // IndexedDB origins (127.0.0.1 vs localhost) across a session with nothing detecting
  // the mismatch until many calls in. See relay.mjs's dispatchTracked.
  const originParam = `&origin=${encodeURIComponent(location.origin)}&path=${encodeURIComponent(location.pathname)}`;
  const RELAY_URL = agentName
    ? `ws://127.0.0.1:${port}/agent?name=${encodeURIComponent(agentName)}&loadId=${loadId}&build=${AGENT_BUILD}${originParam}`
    : `ws://127.0.0.1:${port}/agent?loadId=${loadId}&build=${AGENT_BUILD}${originParam}`;
  // Target IndexedDB name: override via ?webscout_db=NAME (persisted in localStorage) for arbitrary web apps.
  const dbParam = params.get('webscout_db');
  if (dbParam) { try { localStorage.setItem('webscout_db', dbParam); } catch { /* opaque origin */ } }
  let savedDb = null;
  try { savedDb = localStorage.getItem('webscout_db'); } catch { /* opaque origin */ }
  const DB_NAME = dbParam || savedDb || 'AgentCapitalOS';

  console.warn('[web-scout] ACTIVE - full DOM/IndexedDB/network access is exposed to a local relay. Never leave this on for a real session.');

  // ---------- Fire-and-forget event push (console/net capture push to the
  // relay for durable, realtime dashboard display) - batched at BOTH ends
  // deliberately: node:sqlite's DatabaseSync is synchronous, so one INSERT
  // per captured entry would block the relay's whole event loop (including
  // concurrent /command handling) during a bursty page. Flushes every
  // 250ms while entries are pending, or immediately at EVENT_BATCH_CAP,
  // whichever first. Pending entries survive a WS reconnect (capped, same
  // bounding convention as the ring buffers below) rather than being
  // dropped - `ws` is referenced by reference here and is only assigned
  // once the "Relay connection" section below runs, which happens
  // synchronously before this timer's first tick. ----------

  // Page change counter. The relay's read cache only knew about mutations IT
  // issued, so a page that changed on its own (a fetch landing, a timer
  // re-render, the app writing IndexedDB) kept getting a stale net.log /
  // dom.query / idb.dump. Every reply carries the counter as it was BEFORE the
  // handler ran (conservative: a change during the handler makes the next
  // probe differ), and `page.epoch` lets the relay re-check it on a cache hit.
  let pageEpoch = 0;
  new MutationObserver((records) => { pageEpoch += records.length; })
    .observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  const seenEpochTx = new WeakSet();
  for (const name of ['put', 'add', 'delete', 'clear']) {
    const original = IDBObjectStore.prototype[name];
    if (typeof original !== 'function') continue;
    IDBObjectStore.prototype[name] = function webScoutEpochWrap(...args) {
      pageEpoch += 1;
      try {
        const tx = this.transaction;
        if (tx && !seenEpochTx.has(tx)) {
          seenEpochTx.add(tx);
          tx.addEventListener('complete', () => { pageEpoch += 1; }, { once: true });
        }
      } catch { /* transaction already finished */ }
      return original.apply(this, args);
    };
  }
  for (const name of ['update', 'delete']) {
    const original = IDBCursor.prototype[name];
    if (typeof original !== 'function') continue;
    IDBCursor.prototype[name] = function webScoutEpochWrap(...args) { pageEpoch += 1; return original.apply(this, args); };
  }

  let ws = null; // assigned in "Relay connection" below; referenced here by closure
  const EVENT_BATCH_CAP = 25;
  const MAX_PENDING_EVENTS = 1000;
  const pendingConsole = [];
  const pendingNet = [];
  let flushTimer = null;

  function scheduleFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushQueue('console', pendingConsole);
      flushQueue('net', pendingNet);
      if ((pendingConsole.length || pendingNet.length) && ws && ws.readyState === WebSocket.OPEN) {
        scheduleFlush();
      }
    }, 250);
  }

  function queueEvent(queue, entry) {
    queue.push(entry);
    if (queue.length > MAX_PENDING_EVENTS) queue.shift();
    scheduleFlush();
  }

  const MAX_WS_BUFFERED = 4 * 1024 * 1024;
  function flushQueue(type, queue) {
    if (!queue.length || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_WS_BUFFERED) return;
    const entries = queue.splice(0, Math.min(queue.length, EVENT_BATCH_CAP * 4));
    try {
      ws.send(JSON.stringify({ kind: 'event', type, entries }));
    } catch {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (queue.length < MAX_PENDING_EVENTS) queue.unshift(entries[i]);
      }
    }
  }

  // ---------- Network capture (installed immediately on activation; only
  // covers requests made from this point forward - anything before
  // activation, including the page's own initial load, is not captured) ----------

  const netLog = [];
  const MAX_NET_LOG = 500;
  // Response-body capture - OFF by default (captureBodyFilters empty), so
  // normal net capture stays metadata-only (method/url/status/timing) as it
  // always has been. Armed via 'net.setBodyCapture' (see the handler table
  // below / "net capture <substr>" in the CLI) with a URL substring - only
  // entries whose URL contains one of the armed substrings get a body read
  // at all, so an operator doesn't pay to buffer/store every unrelated
  // response on a busy page. Confirmed real gap this replaces: an AI-
  // provider validation failure (cfi_cognitive_runs.result: null on
  // AI_RESPONSE_INVALID) discards the raw response text with no persisted
  // trace of it anywhere - diagnosing one required hand-patching
  // window.fetch via `eval` mid-session, capturing to a throwaway global,
  // then restoring the original fetch afterward.
  //
  // A Set, not a single string - "net capture" ADDS a filter instead of
  // replacing it, so watching two endpoints at once (e.g. both /manifest.json
  // and /api/data during the same CRV pass) doesn't mean losing the first
  // arm the moment the second one is set. "net capture --off" clears every
  // armed filter at once.
  const captureBodyFilters = new Set();
  const NET_BODY_CAPTURE_LIMIT = 4000;
  function urlMatchesCaptureFilter(url) {
    if (!captureBodyFilters.size || typeof url !== 'string') return false;
    for (const f of captureBodyFilters) if (url.includes(f)) return true;
    return false;
  }
  // Entry COUNT is capped below; these cap what one entry can hold (a data: URL or a
  // minified stack is easily megabytes, and 500 of those sit in the page's memory).
  const MAX_URL_CHARS = 2048;
  const MAX_ERROR_CHARS = 16384;
  const clip = (v, max) => (typeof v === 'string' && v.length > max ? `${v.slice(0, max)}...(+${v.length - max} chars)` : v);
  function recordNet(entry) {
    entry.url = clip(entry.url, MAX_URL_CHARS);
    if (entry.error !== undefined) entry.error = clip(entry.error, MAX_ERROR_CHARS);
    pageEpoch += 1;
    netLog.push(entry);
    if (netLog.length > MAX_NET_LOG) netLog.shift();
    queueEvent(pendingNet, entry);
    if (pendingNet.length >= EVENT_BATCH_CAP) flushQueue('net', pendingNet);
  }

  function safeRecordNet(entry) {
    try { recordNet(entry); } catch { /* never break host app fetch/xhr */ }
  }

  // Bounded preview reader: reads at most NET_BODY_CAPTURE_LIMIT chars from a cloned
  // ReadableStream and cancels it so streaming/SSE responses never hang and multi-MB
  // payloads are never buffered in full. Timed out after `timeoutMs` so slow/open streams never leak readers.
  async function readBoundedPreview(res, timeoutMs = 3000) {
    const cloned = res.clone();
    if (!cloned.body || typeof cloned.body.getReader !== 'function') {
      const text = await cloned.text();
      return { bodyPreview: text.slice(0, NET_BODY_CAPTURE_LIMIT), bodyTruncated: text.length > NET_BODY_CAPTURE_LIMIT };
    }
    const reader = cloned.body.getReader();
    const decoder = new TextDecoder();
    let out = '';
    let truncated = false;
    let timedOut = false;
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      reader.cancel().catch(() => {});
    }, timeoutMs);
    try {
      while (out.length <= NET_BODY_CAPTURE_LIMIT && !timedOut) {
        const { done, value } = await reader.read();
        if (done) break;
        out += decoder.decode(value, { stream: true });
        if (out.length > NET_BODY_CAPTURE_LIMIT) {
          truncated = true;
          // Not awaited: a clone is one branch of a tee, and its cancel() settles only once the
          // OTHER branch (the app's) is cancelled or drained too - awaiting it hung the caller.
          reader.cancel().catch(() => {});
          break;
        }
      }
      if (!truncated && !timedOut) out += decoder.decode();
    } finally {
      clearTimeout(deadlineTimer);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return { bodyPreview: out.slice(0, NET_BODY_CAPTURE_LIMIT), bodyTruncated: truncated || timedOut || out.length > NET_BODY_CAPTURE_LIMIT };
  }

  // Body previews still being read. A command waits for them, so a "net" read right after an action sees
  // the entry even though the app got its response first. Streams are left out: they would stall each command.
  const pendingCaptures = new Set();
  const isTextLikeContentType = (ct) => !ct || /json|text\/|xml|javascript|problem\+/i.test(ct);
  const realFetch = window.fetch.bind(window);
  window.fetch = async function webScoutFetch(input, init) {
    const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input?.url ?? (input != null ? String(input) : undefined)));
    const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    const startedAt = new Date().toISOString();
    let res;
    try {
      res = await realFetch(input, init);
    } catch (err) {
      safeRecordNet({ via: 'fetch', method, url, error: String(err), startedAt, endedAt: new Date().toISOString() });
      throw err;
    }
    const entry = { via: 'fetch', method, url, status: res.status, startedAt, endedAt: new Date().toISOString() };
    const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
    const isStream = ct.includes('text/event-stream') || ct.includes('x-ndjson');
    const autoErrorBody = res.status >= 400 && !isStream && isTextLikeContentType(ct);
    const shouldCapture = urlMatchesCaptureFilter(url) || autoErrorBody;
    if (shouldCapture) {
      // Never held up for the capture: the app gets its response now, the entry is recorded once
      // the preview is read. readBoundedPreview clones before its first await, so the clone is
      // taken while the body is still untouched.
      const capture = readBoundedPreview(res, 3000).then(({ bodyPreview, bodyTruncated }) => {
        entry.bodyPreview = bodyPreview;
        entry.bodyTruncated = bodyTruncated;
        safeRecordNet(entry);
      }).catch((bodyErr) => {
        entry.bodyPreview = `[body capture failed: ${bodyErr?.message || String(bodyErr)}]`;
        safeRecordNet(entry);
      });
      if (!isStream) {
        pendingCaptures.add(capture);
        capture.finally(() => pendingCaptures.delete(capture));
      }
    } else {
      safeRecordNet(entry);
    }
    return res;
  };

  const RealXHR = window.XMLHttpRequest;
  function webScoutXHR() {
    const xhr = new RealXHR();
    let method = 'GET';
    let url = null;
    let startedAt = null;
    const realOpen = xhr.open.bind(xhr);
    xhr.open = function (m, u, ...rest) {
      method = (m || 'GET').toUpperCase();
      url = u instanceof URL ? u.href : (u != null ? String(u) : null);
      return realOpen(m, u, ...rest);
    };
    const realSend = xhr.send.bind(xhr);
    xhr.send = function (...args) {
      startedAt = new Date().toISOString();
      let xhrFailKind = null;
      const onErr = () => { xhrFailKind = 'network error'; };
      const onAbort = () => { xhrFailKind = 'aborted'; };
      const onTimeout = () => { xhrFailKind = 'timeout'; };
      const cleanupXhr = () => {
        xhr.removeEventListener('error', onErr);
        xhr.removeEventListener('abort', onAbort);
        xhr.removeEventListener('timeout', onTimeout);
        xhr.removeEventListener('loadend', onLoadEnd);
      };
      const onLoadEnd = () => {
        cleanupXhr();
        const entry = {
          via: 'xhr', method, url, status: xhr.status,
          ...(xhrFailKind ? { error: `XHR ${xhrFailKind}` } : {}),
          startedAt, endedAt: new Date().toISOString(),
        };
        const shouldCapture = urlMatchesCaptureFilter(url) || xhr.status >= 400;
        if (shouldCapture) {
          try {
            if (!xhr.responseType || xhr.responseType === 'text') {
              const text = xhr.responseText;
              entry.bodyPreview = text.slice(0, NET_BODY_CAPTURE_LIMIT);
              entry.bodyTruncated = text.length > NET_BODY_CAPTURE_LIMIT;
            } else if (xhr.responseType === 'json' && xhr.response !== undefined) {
              const text = JSON.stringify(xhr.response);
              entry.bodyPreview = text.slice(0, NET_BODY_CAPTURE_LIMIT);
              entry.bodyTruncated = text.length > NET_BODY_CAPTURE_LIMIT;
            } else {
              entry.bodyPreview = `[non-text responseType: ${xhr.responseType}]`;
            }
          } catch (bodyErr) {
            entry.bodyPreview = `[body capture failed: ${bodyErr?.message || String(bodyErr)}]`;
          }
        }
        safeRecordNet(entry);
      };
      xhr.addEventListener('error', onErr, { once: true });
      xhr.addEventListener('abort', onAbort, { once: true });
      xhr.addEventListener('timeout', onTimeout, { once: true });
      xhr.addEventListener('loadend', onLoadEnd, { once: true });
      try {
        return realSend(...args);
      } catch (err) {
        cleanupXhr();
        safeRecordNet({ via: 'xhr', method, url, status: 0, error: String(err), startedAt, endedAt: new Date().toISOString() });
        throw err;
      }
    };
    return xhr;
  }
  webScoutXHR.prototype = RealXHR.prototype;
  for (const k of ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']) {
    if (k in RealXHR) webScoutXHR[k] = RealXHR[k];
  }
  window.XMLHttpRequest = webScoutXHR;

  // ---------- Console/error capture. Wraps console.error/warn preserving
  // call-through (devtools output unchanged) and listens for uncaught
  // errors/rejections WITHOUT preventDefault()/returning true - this tool
  // must only ever observe the page, never change its actual behavior,
  // including suppressing the browser's own default error logging. ----------

  const consoleLog = [];
  const MAX_CONSOLE_LOG = 500;
  const MAX_CONSOLE_ARG_CHARS = 8192;
  // JSON.stringify that stops once it has `limit` chars. The real one serializes the whole value
  // first - a console.error(hugeState) then costs the page's main thread seconds to keep 8KB.
  function boundedJson(value, limit) {
    let out = '';
    const full = () => out.length > limit;
    const ancestors = new Set();
    const skip = (v) => v === undefined || typeof v === 'function' || typeof v === 'symbol';
    const write = (v, depth) => {
      if (v && typeof v.toJSON === 'function') v = v.toJSON();
      if (typeof v === 'string') { out += JSON.stringify(v.length > limit ? v.slice(0, limit) : v); return; }
      if (v === null || typeof v !== 'object') { out += typeof v === 'bigint' ? `"${v}n"` : String(JSON.stringify(v)); return; }
      if (ancestors.has(v)) { out += '"[circular]"'; return; }
      if (depth > 20) { out += '"[too deep]"'; return; }
      ancestors.add(v);
      if (Array.isArray(v)) {
        out += '[';
        for (let i = 0; i < v.length && !full(); i += 1) {
          if (i) out += ',';
          if (skip(v[i])) out += 'null'; else write(v[i], depth + 1);
        }
        out += ']';
      } else {
        out += '{';
        let first = true;
        for (const k in v) {
          if (full()) break;
          if (!Object.prototype.hasOwnProperty.call(v, k) || skip(v[k])) continue;
          out += `${first ? '' : ','}${JSON.stringify(k)}:`;
          first = false;
          write(v[k], depth + 1);
        }
        out += '}';
      }
      ancestors.delete(v);
    };
    if (skip(value)) return undefined;
    write(value, 0);
    return out;
  }

  function stringifyArg(a) {
    let s;
    let bounded = false;
    if (typeof a === 'string') s = a;
    else if (a instanceof Error) s = a.stack || `${a.name}: ${a.message}`;
    else {
      try { s = boundedJson(a, MAX_CONSOLE_ARG_CHARS); bounded = true; } catch {
        try { s = String(a); } catch { s = '[unserializable]'; }
      }
    }
    if (s === undefined) return 'undefined';
    if (s.length <= MAX_CONSOLE_ARG_CHARS) return s;
    const rest = bounded && typeof a === 'object' ? 'truncated' : `+${s.length - MAX_CONSOLE_ARG_CHARS} chars`;
    return `${s.slice(0, MAX_CONSOLE_ARG_CHARS)}...(${rest})`;
  }
  const MAX_CONSOLE_ARGS = 20;
  const joinArgs = (args) => clip(args.slice(0, MAX_CONSOLE_ARGS).map(stringifyArg).join(' '), MAX_ERROR_CHARS);
  function recordConsole(entry) {
    try {
      entry.message = clip(entry.message, MAX_ERROR_CHARS);
      entry.stack = clip(entry.stack, MAX_ERROR_CHARS);
      pageEpoch += 1;
      consoleLog.push(entry);
      if (consoleLog.length > MAX_CONSOLE_LOG) consoleLog.shift();
      queueEvent(pendingConsole, entry);
      if (pendingConsole.length >= EVENT_BATCH_CAP) flushQueue('console', pendingConsole);
    } catch { /* never break host console logging */ }
  }

  const realConsoleError = console.error.bind(console);
  console.error = function webScoutConsoleError(...args) {
    try { recordConsole({ level: 'error', message: joinArgs(args), stack: null, at: new Date().toISOString() }); } catch { /* ignore */ }
    return realConsoleError(...args);
  };
  const realConsoleWarn = console.warn.bind(console);
  console.warn = function webScoutConsoleWarn(...args) {
    try { recordConsole({ level: 'warn', message: joinArgs(args), stack: null, at: new Date().toISOString() }); } catch { /* ignore */ }
    return realConsoleWarn(...args);
  };
  window.addEventListener('error', (event) => {
    recordConsole({ level: 'uncaught', message: event.message || String(event.error), stack: event.error?.stack ?? null, at: new Date().toISOString() });
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    recordConsole({ level: 'unhandledrejection', message: reason?.message ?? String(reason), stack: reason?.stack ?? null, at: new Date().toISOString() });
  });

  // ---------- IndexedDB access (read-only dump/snapshot; diffing happens
  // relay-side over persisted snapshots, see tools/web-scout/relay.mjs) ----------

  // A version-less open of a database that does not exist CREATES it (empty, v1) and
  // the app's own later open(name, 1) then never gets its upgrade callback. Aborting the
  // upgrade transaction rolls that creation back, so no command here can leave a
  // database behind that the app did not make.
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME);
      let wouldCreate = false;
      req.onupgradeneeded = () => {
        wouldCreate = true;
        try { req.transaction.abort(); } catch { /* already aborting */ }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        if (!wouldCreate) { reject(req.error); return; }
        const hint = typeof indexedDB.databases === 'function'
          ? indexedDB.databases().then((dbs) => {
            const names = dbs.map((d) => d.name).filter(Boolean);
            return names.length ? ` (available DBs: ${names.join(', ')} - pass ?webscout_db=<name>)` : '';
          }).catch(() => '')
          : Promise.resolve('');
        hint.then((extra) => reject(new Error(`IndexedDB '${DB_NAME}' does not exist yet - the app has not created it (nothing was created)${extra}`)));
      };
    });
  }

  // ---------- Snapshot value codec. A snapshot travels and is stored as JSON, which turns a Date
  // into a string and a Map/Set/Blob into {} - and `state restore` would write that back over good
  // data. Such values are tagged on the way out and rebuilt on the way in; a value that is already
  // plain JSON comes out as the very same object.
  const TAG = '__webscoutType';
  const KEY_FIELD = '__webscoutKey';
  // Stamped on each snapshotted store; a snapshot without it predates the tagging (relay.mjs computeDiff).
  const SNAPSHOT_FORMAT = 2;
  const MAX_BINARY_BYTES = 4 * 1024 * 1024;
  const kindOf = (v) => Object.prototype.toString.call(v).slice(8, -1);
  const TYPED_ARRAYS = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];
  function toBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const unrestorable = (kind, extra) => ({ [TAG]: 'unrestorable', kind, ...extra });

  async function encodeValue(v, ancestors = new Set()) {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : { [TAG]: 'number', v: String(v) };
    if (v === undefined) return { [TAG]: 'undefined' };
    if (typeof v === 'bigint') return { [TAG]: 'bigint', v: String(v) };
    const kind = kindOf(v);
    if (kind === 'Date') return { [TAG]: 'Date', v: Number.isNaN(v.getTime()) ? null : v.toISOString() };
    if (kind === 'RegExp') return { [TAG]: 'RegExp', source: v.source, flags: v.flags };
    if (kind === 'ArrayBuffer' || kind === 'DataView' || TYPED_ARRAYS.includes(kind)) {
      const bytes = kind === 'ArrayBuffer' ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      if (bytes.length > MAX_BINARY_BYTES) return unrestorable(kind, { size: bytes.length });
      return { [TAG]: kind, b64: toBase64(bytes) };
    }
    if (kind === 'Blob' || kind === 'File') {
      if (v.size > MAX_BINARY_BYTES) return unrestorable(kind, { size: v.size, type: v.type });
      const meta = kind === 'File' ? { name: v.name, lastModified: v.lastModified } : {};
      return { [TAG]: kind, type: v.type, ...meta, b64: toBase64(new Uint8Array(await v.arrayBuffer())) };
    }
    if (kind !== 'Array' && kind !== 'Object' && kind !== 'Map' && kind !== 'Set') return unrestorable(kind);
    if (ancestors.has(v)) return unrestorable('circular');
    ancestors.add(v);
    try {
      if (kind === 'Map') {
        const entries = [];
        for (const [k, x] of v) entries.push([await encodeValue(k, ancestors), await encodeValue(x, ancestors)]);
        return { [TAG]: 'Map', entries };
      }
      if (kind === 'Set') {
        const values = [];
        for (const x of v) values.push(await encodeValue(x, ancestors));
        return { [TAG]: 'Set', values };
      }
      let changed = false;
      const child = async (x) => { const e = await encodeValue(x, ancestors); if (e !== x) changed = true; return e; };
      if (kind === 'Array') {
        const out = [];
        for (const x of v) out.push(await child(x));
        return changed ? out : v;
      }
      const entries = [];
      for (const [k, x] of Object.entries(v)) entries.push([k, await child(x)]);
      // A real field with the tag's name would be read back as a tag.
      if (Object.prototype.hasOwnProperty.call(v, TAG)) return { [TAG]: 'Object', entries };
      return changed ? Object.fromEntries(entries) : v;
    } finally {
      ancestors.delete(v);
    }
  }

  function decodeValue(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(decodeValue);
    if (!Object.prototype.hasOwnProperty.call(v, TAG)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeValue(x)]));
    const t = v[TAG];
    if (t === 'number') return Number(v.v);
    if (t === 'undefined') return undefined;
    if (t === 'bigint') return BigInt(v.v);
    if (t === 'Date') return new Date(v.v === null ? NaN : v.v);
    if (t === 'RegExp') return new RegExp(v.source, v.flags);
    if (t === 'Map') return new Map(v.entries.map(([k, x]) => [decodeValue(k), decodeValue(x)]));
    if (t === 'Set') return new Set(v.values.map(decodeValue));
    if (t === 'Object') return Object.fromEntries(v.entries.map(([k, x]) => [k, decodeValue(x)]));
    if (t === 'Blob') return new Blob([fromBase64(v.b64)], { type: v.type });
    if (t === 'File') return new File([fromBase64(v.b64)], v.name, { type: v.type, lastModified: v.lastModified });
    if (t === 'ArrayBuffer') return fromBase64(v.b64).buffer;
    if (t === 'DataView') return new DataView(fromBase64(v.b64).buffer);
    if (TYPED_ARRAYS.includes(t)) return new window[t](fromBase64(v.b64).buffer);
    throw new Error(`row holds a ${v.kind || t} value that the snapshot could not capture - it cannot be written back`);
  }

  // An out-of-line store's key is not inside its value, so the snapshot carries it alongside:
  // as one extra field on an object row, as a wrapper around anything else.
  function attachKey(encoded, encodedKey) {
    if (encoded && typeof encoded === 'object' && !Array.isArray(encoded) && !Object.prototype.hasOwnProperty.call(encoded, TAG)) {
      return { ...encoded, [KEY_FIELD]: encodedKey };
    }
    return { [TAG]: 'keyed', key: encodedKey, value: encoded };
  }

  // The (value, key) to hand to put() for one incoming row.
  function toStored(row, keyPath) {
    if (keyPath === null && row && typeof row === 'object') {
      if (row[TAG] === 'keyed') return { value: decodeValue(row.value), key: decodeValue(row.key) };
      if (Object.prototype.hasOwnProperty.call(row, KEY_FIELD)) {
        const { [KEY_FIELD]: key, ...rest } = row;
        return { value: decodeValue(rest), key: decodeValue(key) };
      }
    }
    return { value: decodeValue(row), key: undefined };
  }
  const putRow = (os, { value, key }) => (key === undefined ? os.put(value) : os.put(value, key));

  function rowProblems(row, keyPath, autoIncrement) {
    const problems = [];
    let stored;
    try { stored = toStored(row, keyPath); } catch (err) { return [err.message]; }
    const { value, key } = stored;
    if (keyPath === null) {
      if (key === undefined && !autoIncrement) problems.push('store uses out-of-line keys (keyPath: null) and is not autoIncrement - cannot put without an explicit out-of-line key');
      return problems;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) problems.push('row must be a plain JSON object');
    if (typeof keyPath === 'string' && value && typeof value === 'object' && valueAtPath(value, keyPath) === undefined && !autoIncrement) {
      problems.push(`row is missing required keyPath field "${keyPath}" and the store is not autoIncrement`);
    }
    if (Array.isArray(keyPath)) {
      const missing = keyPath.filter((k) => !value || valueAtPath(value, k) === undefined);
      if (missing.length) problems.push(`row is missing compound keyPath field(s): ${missing.join(', ')}`);
    }
    return problems;
  }

  const sameKey = (a, b) => {
    try { return indexedDB.cmp(a, b) === 0; } catch { return a === b; }
  };

  function readStore(db, storeName, where, withKeys) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const keyPath = store.keyPath;
      const req = store.getAll();
      // Same transaction, same order, so keys[i] is rows[i]'s key.
      const keysReq = withKeys && keyPath === null ? store.getAllKeys() : null;
      tx.oncomplete = () => {
        let rows = req.result;
        let keys = keysReq ? keysReq.result : null;
        if (where && typeof where === 'object') {
          const entries = Object.entries(where);
          const keep = rows.map((r) => entries.every(([k, v]) => JSON.stringify(r?.[k]) === JSON.stringify(v)));
          rows = rows.filter((_r, i) => keep[i]);
          if (keys) keys = keys.filter((_k, i) => keep[i]);
        }
        resolve({ keyPath, rows, ...(keys ? { keys } : {}) });
      };
      req.onerror = () => reject(req.error);
      tx.onabort = () => reject(tx.error || new Error(`readStore(${storeName}) transaction aborted`));
    });
  }

  // Parallelized (each store's read is an independent IndexedDB request) -
  // was sequential, meaningfully slower on a real app with 150+ stores.
  // `storeFilter` (array of names) scopes the dump to just those stores -
  // a full 138-store snapshot timed out in practice against the real app;
  // callers who only care about a handful of stores should pass this.
  // `where` (exact-equality field map, same semantics as idb.dump's own
  // --where) scopes every included store to just the matching rows - for a
  // CRV pass that only cares about its own tagged/synthetic rows in an
  // otherwise-large store, a full-store snapshot pays transfer+storage+
  // diff cost for every unrelated row for no reason. Partial BY DESIGN:
  // returned rows are real subset content (content_hash still reflects
  // exactly what's captured), but a diff/restore against a where-scoped
  // snapshot only ever proves things about that subset, never the whole
  // store - relay.mjs threads `where` back onto the saved snapshot's own
  // metadata specifically so that's never silently forgotten later.
  async function dumpAllStores(storeFilter, where) {
    const db = await openDb();
    try {
      let names = [...db.objectStoreNames];
      if (Array.isArray(storeFilter) && storeFilter.length) {
        const wanted = new Set(storeFilter);
        names = names.filter((n) => wanted.has(n));
      }
      const entries = await Promise.all(names.map(async (name) => {
        const { keyPath, rows, keys } = await readStore(db, name, where, true);
        const encoded = [];
        for (let i = 0; i < rows.length; i += 1) {
          const row = await encodeValue(rows[i]);
          encoded.push(keys ? attachKey(row, await encodeValue(keys[i])) : row);
        }
        return [name, { keyPath, rows: encoded, format: SNAPSHOT_FORMAT }];
      }));
      return Object.fromEntries(entries);
    } finally {
      db.close();
    }
  }

  // Resolves a selector to exactly one element. `document.querySelector`'s
  // silent first-match semantics let a mutating command (click/fill) hit
  // the wrong element with no warning whenever a selector isn't scoped
  // tightly enough - confirmed to happen in practice (a review button
  // selector that omitted a data-layer attribute silently clicked a
  // same-shaped button in an unrelated section). Ambiguous matches now
  // fail loudly with a preview of every match instead of silently picking
  // the first one; pass `nth` (0-based) once you've seen the preview.
  // An element inside a hidden tab/page section (offsetParent === null - the
  // standard, cheap "is this actually rendered" check; covers display:none
  // and the [hidden] attribute alike, both real patterns this app's own
  // tab-shell pages use for an inactive section) is never a plausible click/
  // fill/query target - confirmed live: an unscoped `[data-id="26"]` matched
  // an unrelated table row on a DIFFERENT, currently-hidden page before the
  // intended (visible) Capital Flow row, with no ambiguity error at all
  // (only one element existed matching that exact combination at that
  // moment) - a silently WRONG single match, worse than the multi-match
  // ambiguity case this file already guards. document.body itself has no
  // offsetParent and must never be filtered out by this check.
  function isRendered(el) {
    // Use != null (not !== null) so SVGElements (whose offsetParent is undefined) do not bypass visibility filtering.
    return el === document.body || el.offsetParent != null || el.getClientRects().length > 0;
  }

  const BROAD_QUERY_SELECTORS = new Set(['body', 'html', '#app', '#root', 'main', '#main', '*']);
  const OUTLINE_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META']);

  // Depth-limited structural summary; each line ends with the size of what it
  // hides so the caller can pick the child worth a second query.
  function outlineOf(root, maxDepth = 3, maxChildren = 12, maxLines = 60) {
    const lines = [];
    const walk = (el, depth) => {
      if (lines.length >= maxLines) return;
      const kids = [...el.children].filter((k) => !OUTLINE_SKIP_TAGS.has(k.tagName));
      const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
      lines.push(`${'  '.repeat(depth)}${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls} [${kids.length} children, ${(el.textContent ?? '').length} chars${isRendered(el) ? '' : ', hidden'}]`);
      if (depth >= maxDepth) return;
      for (const kid of kids.slice(0, maxChildren)) walk(kid, depth + 1);
      if (kids.length > maxChildren) lines.push(`${'  '.repeat(depth + 1)}... +${kids.length - maxChildren} more children`);
    };
    walk(root, 0);
    if (lines.length >= maxLines) lines.push('... outline truncated');
    return lines;
  }

  // Scoped reads report what the same call would have returned unscoped
  // (`ctx.avoidedBytes` -> reply `avoided` -> the relay's scopedReads ledger).
  // Exact up to 2000 rows, otherwise a 200-row sample scaled up.
  function estimateBytes(rows) {
    if (rows.length <= 2000) return JSON.stringify(rows).length;
    const step = Math.ceil(rows.length / 200);
    let sample = 0;
    let n = 0;
    for (let i = 0; i < rows.length; i += step) { sample += JSON.stringify(rows[i]).length; n += 1; }
    return Math.round((sample / n) * rows.length);
  }
  const noteAvoided = (ctx, unscopedBytes, deliveredBytes) => {
    if (ctx && unscopedBytes > deliveredBytes) ctx.avoidedBytes = (ctx.avoidedBytes || 0) + (unscopedBytes - deliveredBytes);
  };
  // Keeps only the named top-level keys of a plain object (a missing key is left out, not null).
  const projectKeys = (obj, fields) => Object.fromEntries(fields.filter((f) => obj && Object.prototype.hasOwnProperty.call(obj, f)).map((f) => [f, obj[f]]));
  const isFieldList = (v) => Array.isArray(v) && v.length > 0;
  // "a.b.0" walked through nested objects/arrays; undefined when any step is missing.
  const valueAtPath = (root, dotted) => dotted.split('.').reduce((cur, k) => (cur === null || cur === undefined ? undefined : cur[k]), root);
  // Field-name + type "shape" of a real row for idb.seedTemplate - never the values
  // themselves (this is a template, not a data dump). Depth 2 is deliberate: it catches a
  // NESTED field's own shape one level down, which is the real bug this closes (a hand-
  // seeded CRV row that missed a nested `authorized_scope.dimensions` field, confirmed
  // live) - without becoming a full recursive schema inferencer nobody asked for.
  function shapeOf(value, depth = 2) {
    if (value === null || value === undefined) return typeof value;
    if (Array.isArray(value)) return value.length === 0 ? 'array(empty)' : (depth > 0 ? [shapeOf(value[0], depth - 1)] : `array(${typeof value[0]})`);
    if (typeof value === 'object') return depth <= 0 ? 'object' : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v, depth - 1)]));
    return typeof value;
  }

  function classNameOf(el) {
    if (!el) return '';
    if (typeof el.className === 'string') return el.className;
    if (el.className && typeof el.className.baseVal === 'string') return el.className.baseVal;
    return '';
  }

  function previewOf(el, i) {
    const rawCls = classNameOf(el).trim();
    const cls = rawCls ? `.${rawCls.split(/\s+/).join('.')}` : '';
    return `[${i}] <${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}> ${(el.textContent ?? '').trim().slice(0, 60)}`;
  }

  // `nth` (explicit caller choice) always wins and is never filtered - this
  // narrowing only applies to the ambiguous, no-`nth` case.
  function resolveTarget(selector, nth) {
    const all = document.querySelectorAll(selector);
    if (all.length === 0) throw new Error(`no element matches selector: ${selector}`);
    if (nth !== undefined && nth !== null) {
      const idx = Number(nth);
      if (!Number.isInteger(idx) || idx < 0 || idx >= all.length) {
        throw new Error(`nth=${nth} out of range - selector matched ${all.length} element(s)`);
      }
      return { el: all[idx], autoPickedFromAmbiguous: false };
    }
    if (all.length > 1) {
      const visible = [...all].filter(isRendered);
      if (visible.length === 1) {
        return { el: visible[0], autoPickedFromAmbiguous: true, filteredHiddenCount: all.length - 1 };
      }
      const pool = visible.length ? visible : [...all];
      const preview = pool.slice(0, 5).map(previewOf);
      throw new Error(`selector matched ${all.length} element(s) (${visible.length} visible), ambiguous: ${JSON.stringify(preview)} - pass nth to pick one`);
    }
    return { el: all[0], autoPickedFromAmbiguous: false };
  }

  // Selector stability hint: only computed when the caller used a brittle selector
  // (nth-child/nth-of-type, deep > chain, or --nth > 0) and the element has a stable hook.
  function suggestAltSelector(el, selector, nth) {
    try {
      const isBrittle = (nth !== undefined && Number(nth) > 0) || /:nth-(child|of-type)\b/i.test(selector) || (String(selector || '').match(/>/g)?.length ?? 0) >= 3;
      if (!isBrittle || !el || typeof el.getAttribute !== 'function') return undefined;
      const id = el.getAttribute('id');
      const dataTestId = el.getAttribute('data-testid');
      const dataTest = el.getAttribute('data-test');
      const aria = el.getAttribute('aria-label');
      const name = el.getAttribute('name');
      const escAttr = (v) => String(v).replace(/["\\]/g, '\\$&');
      const candidate = (id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) && document.querySelectorAll(`#${id}`).length === 1) ? `#${id}`
        : (dataTestId && document.querySelectorAll(`[data-testid="${escAttr(dataTestId)}"]`).length === 1) ? `[data-testid="${escAttr(dataTestId)}"]`
        : (dataTest && document.querySelectorAll(`[data-test="${escAttr(dataTest)}"]`).length === 1) ? `[data-test="${escAttr(dataTest)}"]`
        : (aria && document.querySelectorAll(`[aria-label="${escAttr(aria)}"]`).length === 1) ? `[aria-label="${escAttr(aria)}"]`
        : (name && document.querySelectorAll(`[name="${escAttr(name)}"]`).length === 1) ? `[name="${escAttr(name)}"]`
        : null;
      return candidate && candidate !== selector ? candidate : undefined;
    } catch { return undefined; }
  }

  // ---------- React fiber inspection (dom-tree walk for props/state/hooks;
  // no dependency on the React DevTools extension - reads the same internal
  // fiber pointer DevTools itself reads). React attaches a fiber reference
  // directly to each DOM node it manages under a key named
  // __reactFiber$<random> (React 17+) or __reactInternalInstance$<random>
  // (React <=16) - the random suffix changes per React build/instance, so
  // this scans the element's own keys rather than guessing the suffix. ----------

  function getReactFiber(el) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    return key ? el[key] : null;
  }

  // A fiber's `type` distinguishes what kind of unit of work it is: a plain
  // string ('div', 'span', ...) is a host (real DOM) node, a function is a
  // function component, an object with $$typeof is memo/forwardRef/context.
  // Only function/class fibers carry meaningful props/state for a caller - a
  // host fiber's "props" are really just DOM attributes (dom.query already
  // reports those via outerHTML).
  function isComponentType(type) {
    if (typeof type === 'function') return true;
    if (type && typeof type === 'object' && type.$$typeof) return true;
    return false;
  }

  function componentDisplayName(fiber, seen) {
    const t = fiber?.type;
    if (!t) return fiber?.stateNode?.constructor?.name || `(fiber tag ${fiber?.tag})`;
    if (typeof t === 'string') return t;
    if (typeof t === 'function') return t.displayName || t.name || 'Anonymous';
    if (t.render) return t.render.displayName || t.render.name || 'ForwardRef'; // forwardRef
    if (t.type) {
      const s = seen || new Set();
      if (s.has(t)) return 'Anonymous';
      s.add(t);
      return componentDisplayName({ type: t.type }, s); // memo
    }
    return t.displayName || 'Anonymous';
  }

  function safeSerialize(value, ancestors, depth, budget) {
    const d = depth === undefined ? 0 : depth;
    const b = budget || { nodes: 0, maxNodes: 500 };
    const MAX_DEPTH = 6;
    const MAX_ARRAY = 50;
    const MAX_KEYS = 50;
    const MAX_STRING = 500;
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...(${value.length} chars, truncated)` : value;
    if (t === 'number' || t === 'boolean') return value;
    if (t === 'bigint') return `${value.toString()}n`;
    if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;
    if (t === 'symbol') return value.toString();
    if (value instanceof Node) return `[DOMNode <${value.nodeName ? value.nodeName.toLowerCase() : '?'}>]`;
    if (d >= MAX_DEPTH) return '[max depth reached]';
    if (b.nodes >= b.maxNodes) return '[max nodes reached]';
    b.nodes += 1;
    const s = ancestors || new Set();
    if (t === 'object') {
      if (s.has(value)) return '[circular]';
      s.add(value);
      try {
        if (Array.isArray(value)) {
          const out = value.slice(0, MAX_ARRAY).map((v) => safeSerialize(v, s, d + 1, b));
          if (value.length > MAX_ARRAY) out.push(`...(${value.length - MAX_ARRAY} more)`);
          return out;
        }
        if (value instanceof Map) {
          const entries = [];
          for (const [k, v] of value.entries()) {
            if (entries.length >= MAX_ARRAY) break;
            entries.push([safeSerialize(k, s, d + 1, b), safeSerialize(v, s, d + 1, b)]);
          }
          return { __type: 'Map', size: value.size, entries };
        }
        if (value instanceof Set) {
          const values = [];
          for (const v of value.values()) {
            if (values.length >= MAX_ARRAY) break;
            values.push(safeSerialize(v, s, d + 1, b));
          }
          return { __type: 'Set', size: value.size, values };
        }
        const keys = Object.keys(value);
        const out = {};
        for (const k of keys.slice(0, MAX_KEYS)) {
          try { out[k] = safeSerialize(value[k], s, d + 1, b); } catch (err) { out[k] = `[unreadable: ${err.message}]`; }
        }
        if (keys.length > MAX_KEYS) out.__truncatedKeys = keys.length - MAX_KEYS;
        return out;
      } finally {
        s.delete(value);
      }
    }
    return String(value);
  }

  // Function components store hook state as a singly-linked list on
  // fiber.memoizedState (NOT an array - React relies on hook CALL ORDER, not
  // names, which is also why this list carries no hook names, only
  // positional index). Each node's own .memoizedState shape depends on which
  // hook produced it (useState/useReducer: the current value; useRef:
  // {current}; useEffect: an internal effect record, not a "value" at all) -
  // reported as-is via safeSerialize rather than guessing the hook type,
  // since there is no reliable public signal on the fiber for that.
  function hooksFromMemoizedState(memoizedState) {
    const hooks = [];
    let node = memoizedState;
    let i = 0;
    const MAX_HOOKS = 50;
    while (node && i < MAX_HOOKS) {
      hooks.push({ index: i, value: safeSerialize(node.memoizedState) });
      node = node.next;
      i += 1;
    }
    return hooks;
  }

  // Walks fiber.return (parent-of-current-unit-of-work, NOT the DOM parent -
  // they usually but not always match, e.g. across a Portal) until it finds
  // a function/class component fiber. A DOM node's own attached fiber is
  // almost always a HostComponent (a real DOM element) - the component that
  // actually OWNS that node's props/state is always an ancestor in fiber
  // terms, never the host fiber itself.
  const MAX_FIBER_STEPS = 500;
  function findComponentFiber(hostFiber) {
    let fiber = hostFiber;
    const seen = new Set();
    let steps = 0;
    while (fiber && !isComponentType(fiber.type) && steps < MAX_FIBER_STEPS) {
      if (seen.has(fiber)) return null;
      seen.add(fiber);
      fiber = fiber.return;
      steps += 1;
    }
    return fiber && isComponentType(fiber.type) ? fiber : null;
  }

  function isClassFiber(fiber) {
    return typeof fiber.type === 'function' && !!fiber.type.prototype && !!fiber.type.prototype.isReactComponent;
  }

  // ---------- Selector picker helpers (used by dom.pick) ----------

  function cssEscape(s) { return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`); }
  function cssAttrEscape(s) { return String(s).replace(/["\\]/g, (c) => `\\${c}`); }

  function candidateSelectors(el) {
    const cands = [];
    if (el.id) cands.push(`#${cssEscape(el.id)}`);
    const dataAttrs = [...el.attributes].filter((a) => a.name.startsWith('data-'));
    if (dataAttrs.length) {
      const attrSel = dataAttrs.map((a) => `[${a.name}="${cssAttrEscape(a.value)}"]`).join('');
      cands.push(`${el.tagName.toLowerCase()}${attrSel}`);
    }
    if (typeof el.className === 'string' && el.className.trim()) {
      const cls = el.className.trim().split(/\s+/).map(cssEscape).join('.');
      cands.push(`${el.tagName.toLowerCase()}.${cls}`);
    }
    return cands;
  }

  // Tries id, then data-* attrs, then class - in that order - returning the
  // first candidate that resolves to exactly this one element. Falls back
  // to a full nth-child ancestor path (always unique) if none of those do.
  function buildUniqueSelector(el) {
    for (const sel of candidateSelectors(el)) {
      try {
        const matches = document.querySelectorAll(sel);
        if (matches.length === 1 && matches[0] === el) return sel;
      } catch { /* invalid selector fragment (unlikely, but non-fatal) */ }
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body) {
      const parent = node.parentElement;
      if (!parent) break;
      const idx = [...parent.children].indexOf(node) + 1;
      parts.unshift(`${node.tagName.toLowerCase()}:nth-child(${idx})`);
      node = parent;
    }
    return `body > ${parts.join(' > ')}`;
  }

  // ---------- Screenshot helpers (used by dom.screenshot) ----------
  //
  // Zero-dependency, best-effort DOM rasterization via the SVG
  // foreignObject technique (no html2canvas/puppeteer - this is a normal
  // page-side script, not a browser-automation process, so there is no
  // CDP screenshot API available either way). Known limitation, stated
  // plainly rather than silently: cross-origin images/fonts can taint or
  // fail to render the canvas, and iframes are not captured. Computed
  // styles are inlined onto a clone (walking source/clone trees in
  // lockstep) because a foreignObject's content does NOT automatically
  // inherit the host document's stylesheets once serialized standalone.
  function inlineComputedStyles(sourceRoot, cloneRoot) {
    const srcAll = [sourceRoot, ...sourceRoot.querySelectorAll('*')];
    const cloneAll = [cloneRoot, ...cloneRoot.querySelectorAll('*')];
    const len = Math.min(srcAll.length, cloneAll.length);
    for (let i = 0; i < len; i += 1) {
      const cs = getComputedStyle(srcAll[i]);
      cloneAll[i].setAttribute('style', cs.cssText);
    }
  }

  const MAX_SCREENSHOT_DIM = 4096;
  async function captureScreenshot(selector) {
    const el = selector ? document.querySelector(selector) : document.documentElement;
    if (!el) throw new Error(`no element matches selector: ${selector}`);
    const rect = el.getBoundingClientRect();
    const width = Math.min(MAX_SCREENSHOT_DIM, Math.max(1, Math.ceil(rect.width) || el.scrollWidth || window.innerWidth));
    const height = Math.min(MAX_SCREENSHOT_DIM, Math.max(1, Math.ceil(rect.height) || el.scrollHeight || window.innerHeight));
    const clone = el.cloneNode(true);
    inlineComputedStyles(el, clone);
    const xml = new XMLSerializer().serializeToString(clone);
    const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="all:initial">${xml}</div></foreignObject></svg>`;
    const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    let canvas = null;
    try {
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('screenshot rasterization failed - likely cross-origin content or CSS this simplified renderer cannot handle'));
        image.src = url;
      });
      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      return { dataUrl: canvas.toDataURL('image/png'), width, height };
    } finally {
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      URL.revokeObjectURL(url);
    }
  }

  // Best-effort top-level-return check for eval's statement-body fallback
  // (see the 'eval' handler below) - a plain /\breturn\b/ text search
  // matches ANY 'return' anywhere in expr, including one nested inside an
  // inner function/arrow definition (e.g. a hand-wrapped IIFE), which never
  // reaches the outer statement body and still yields undefined - so the
  // __note below previously failed to fire for exactly the case it exists
  // to explain (confirmed live: a script wrapped as `(async () => { ...
  // return x; })();` has a textual 'return' but it's unreachable from the
  // outer body). Tracks brace depth (and skips string/template-literal
  // contents) and only counts a 'return' seen at depth 0 - not a real
  // parser (unbalanced braces inside a string/comment can still fool it),
  // but a real improvement over a bare substring search.
  function hasTopLevelReturn(src) {
    let depth = 0;
    let inString = null; // one of ' " ` or null
    for (let i = 0; i < src.length; i += 1) {
      const c = src[i];
      if (inString) {
        if (c === '\\') { i += 1; continue; }
        if (c === inString) inString = null;
        continue;
      }
      if (c === '\'' || c === '"' || c === '`') { inString = c; continue; }
      if (c === '{') { depth += 1; continue; }
      if (c === '}') { depth -= 1; continue; }
      if (depth === 0 && c === 'r' && src.slice(i, i + 6) === 'return'
        && !/[A-Za-z0-9_$]/.test(src[i - 1] || '') && !/[A-Za-z0-9_$]/.test(src[i + 6] || '')) {
        return true;
      }
    }
    return false;
  }

  // ---------- Command handlers ----------

  const handlers = {
    // Trivial reply used ONLY for a fast liveness probe (see the relay's
    // POST /ping and the CLI's `ping` command) - distinct from every other
    // handler here because it does no DOM/IndexedDB work at all, so a short
    // timeout on this one round trip (PING_TIMEOUT_MS in relay.mjs) is a
    // real signal, not just a smaller guess: if even THIS doesn't reply,
    // the page's JS thread itself is blocked, not merely a slow real
    // operation elsewhere. Still routes through the SAME message queue as
    // every other command, so it CANNOT distinguish "blocked" from "slow"
    // if the thread is genuinely stuck in a synchronous loop - only a
    // faster, cheaper way to ask the same question several other commands
    // already answer, confirmed real friction during a session where every
    // diagnostic paid its own full ~15-20s timeout in serial.
    ping: () => ({ pong: Date.now() }),
    'page.epoch': () => ({ epoch: pageEpoch }),
    // Answers "what does a row in this store actually look like" BEFORE hand-seeding one -
    // a real CRV pass hit two seeding bugs from guessing wrong (a missing nested field, a
    // stale sibling field left over from an earlier edit) purely from typing a row shape
    // from memory. keyPath/indexes are always-real store metadata; `shape` (when the store
    // has at least one row) is one real row's field names + value types via shapeOf() -
    // never the values themselves, so this stays a template, not a dump.
    'idb.seedTemplate': async ({ store } = {}) => {
      const db = await openDb();
      try {
        if (!db.objectStoreNames.contains(store)) {
          throw new Error(`no such store: ${store}`);
        }
        const tx = db.transaction(store, 'readonly');
        const os = tx.objectStore(store);
        const keyPath = os.keyPath;
        const autoIncrement = os.autoIncrement;
        const indexes = [...os.indexNames].map((name) => {
          const idx = os.index(name);
          return { name, keyPath: idx.keyPath, unique: idx.unique, multiEntry: idx.multiEntry };
        });
        const countReq = os.count();
        const cursorReq = os.openCursor();
        const [rowCount, exampleRow] = await Promise.all([
          new Promise((resolve, reject) => { countReq.onsuccess = () => resolve(countReq.result); countReq.onerror = () => reject(countReq.error); }),
          new Promise((resolve, reject) => { cursorReq.onsuccess = () => resolve(cursorReq.result ? cursorReq.result.value : null); cursorReq.onerror = () => reject(cursorReq.error); }),
        ]);
        return {
          store, keyPath, autoIncrement, indexes, rowCount,
          shape: exampleRow ? shapeOf(exampleRow) : null,
          note: rowCount === 0
            ? 'store is empty - only keyPath/indexes are real structure here, no example row to shape'
            : 'shape is field names + value TYPES from one real row, not a data dump - no values included',
        };
      } finally {
        db.close();
      }
    },
    // Biased, not hard-scoped, toward the same "prefer a rendered match"
    // rule as dom.click/dom.fill: `querySelector`'s own first-DOM-order
    // match can easily be a hidden tab/page's element (same cross-page id
    // collision this file's resolveTarget() now guards for click/fill) -
    // when MULTIPLE elements match and exactly one is rendered, that one is
    // returned instead of blindly the first. This is read-only exploration,
    // so it never throws on ambiguity (unlike resolveTarget) - `matchCount`/
    // `renderedMatchCount` are always included so a caller can tell a clean
    // single match from a biased pick among several.
    // Default caps kept small (2000/1000, vs. the old unconditional
    // 20000/5000) - confirmed real waste: a caller checking "does this
    // element exist" or "what's its class" paid full-tree outerHTML cost
    // every time, even for a container with a large subtree. `full:true`
    // (CLI: --full) restores the old, larger ceiling for when the whole
    // subtree genuinely IS what's needed. Either way `outerHTMLTruncated`
    // says whether anything was actually cut, so a caller never mistakes a
    // capped result for the complete element.
    // `meta:true` (CLI: --meta) skips outerHTML/text entirely (~50 bytes
    // instead of up to 2000/1000 even at the default cap) - for the common
    // "does this exist / what's its tag+class / how many matched" check
    // that never reads the markup at all. A stronger lever than the
    // htmlCap/textCap default below: those still PAY for (capped) content
    // by default, this opts OUT of paying for it at all.
    'dom.query': ({ selector, full, meta, pick }, ctx) => {
      const all = document.querySelectorAll(selector);
      if (all.length === 0) return { found: false };
      let el = all[0];
      if (all.length > 1) {
        const visible = [...all].filter(isRendered);
        if (visible.length === 1) el = visible[0];
      }
      // the default-shaped reply is what an unscoped call would have cost
      const defaultBytes = () => Math.min(el.outerHTML.length, 2000) + Math.min((el.textContent ?? '').length, 1000);
      // pick: only the named parts of the element - tag, id, class, text, html, value, attr:<name> -
      // so "what does this link point at" costs the href, not the markup around it.
      if (isFieldList(pick)) {
        const picked = { found: true, matchCount: all.length };
        const htmlCap = full ? 20000 : 2000;
        const textCap = full ? 5000 : 1000;
        for (const item of pick.map(String)) {
          if (item === 'tag') picked.tag = el.tagName;
          else if (item === 'id') picked.id = el.id || null;
          else if (item === 'class') picked.className = el.className || null;
          else if (item === 'value') picked.value = 'value' in el ? el.value : null;
          else if (item === 'html') { const h = el.outerHTML; picked.outerHTML = h.slice(0, htmlCap); if (h.length > htmlCap) picked.outerHTMLTruncated = true; }
          else if (item === 'text') { const t = el.textContent ?? ''; picked.text = t.slice(0, textCap) || null; if (t.length > textCap) picked.textTruncated = true; }
          else if (item.startsWith('attr:') && item.length > 5) { picked.attrs = picked.attrs || {}; picked.attrs[item.slice(5)] = el.getAttribute(item.slice(5)); }
          else throw new Error(`dom.query pick: unknown item '${item}' - use tag, id, class, text, html, value or attr:<name>`);
        }
        noteAvoided(ctx, defaultBytes(), JSON.stringify(picked).length);
        return picked;
      }
      if (meta) {
        const metaReply = {
          found: true,
          tag: el.tagName,
          id: el.id || null,
          className: el.className || null,
          matchCount: all.length,
          renderedMatchCount: all.length > 1 ? [...all].filter(isRendered).length : undefined,
        };
        noteAvoided(ctx, defaultBytes(), JSON.stringify(metaReply).length);
        return metaReply;
      }
      // A whole-page container returns a depth-limited outline instead of its
      // first 2000 chars of markup: those chars are almost always <head>/nav
      // boilerplate, so the caller pays for the query and still has to ask
      // again. --full keeps the raw markup.
      if (!full && (el === document.body || el === document.documentElement || BROAD_QUERY_SELECTORS.has(String(selector).trim().toLowerCase()))) {
        const outline = outlineOf(el);
        const outlineReply = {
          found: true,
          tag: el.tagName,
          id: el.id || null,
          className: el.className || null,
          outline,
          outlineNote: 'whole-page selector: depth-limited outline (tag#id.class [children, text chars]) instead of raw markup. Query a listed child selector to drill in, or pass full to get the markup.',
          textLength: (el.textContent ?? '').length,
          matchCount: all.length,
          renderedMatchCount: all.length > 1 ? [...all].filter(isRendered).length : undefined,
        };
        noteAvoided(ctx, defaultBytes(), JSON.stringify(outlineReply).length);
        if (ctx) ctx.outlineOldBytes = defaultBytes(); // lets the relay compare the outline with the reply it replaced
        return outlineReply;
      }
      const htmlCap = full ? 20000 : 2000;
      const textCap = full ? 5000 : 1000;
      const fullHTML = el.outerHTML;
      const fullText = el.textContent ?? '';
      return {
        found: true,
        tag: el.tagName,
        id: el.id || null,
        className: el.className || null,
        outerHTML: fullHTML.slice(0, htmlCap),
        outerHTMLTruncated: fullHTML.length > htmlCap,
        text: fullText.slice(0, textCap) || null,
        textTruncated: fullText.length > textCap,
        matchCount: all.length,
        renderedMatchCount: all.length > 1 ? [...all].filter(isRendered).length : undefined,
      };
    },
    // Uses the element's OWN `.click()` method, not a hand-dispatched
    // MouseEvent - confirmed by repeated real-session failures that a
    // dispatchEvent(new MouseEvent('click')) reliably reports success
    // ({clicked:true}) while never actually running the target's click
    // handling on elements inside a <dialog> (or otherwise gated on the
    // browser's native "activation behavior", which only a real click or
    // `.click()` triggers - a synthetic dispatchEvent does not). `.click()`
    // worked every time on the identical elements in that same session.
    // Falls back to dispatchEvent only for the rare element with no native
    // `.click` (e.g. some SVG elements in older engines).
    // `mutated`/`hrefChanged` give the caller a signal distinguishing "the
    // click was dispatched AND something observably happened" from "the
    // click was dispatched and nothing happened" (confirmed real gotcha: a
    // nav link whose target hash already equals location.hash reports
    // {clicked:true} but the SPA's hashchange-driven router never fires, so
    // the page never re-renders - previously indistinguishable from a
    // genuine successful no-visible-effect click with no signal at all).
    // Short (200ms) grace window, not a full dom.settle wait - this is a
    // cheap same-tick-ish signal, not a "wait until done" primitive; use
    // dom.wait/dom.settle after this for anything that renders async.
    // Selector stability hint: only computed when the caller used a brittle selector
    // (nth-child/nth-of-type, deep > chain, or --nth > 0) and the element has a stable hook.
    'dom.click': ({ selector, nth }) => new Promise((resolve, reject) => {
      let target;
      try {
        target = resolveTarget(selector, nth);
      } catch (err) {
        reject(err);
        return;
      }
      const { el, autoPickedFromAmbiguous, filteredHiddenCount } = target;
      const altSelector = suggestAltSelector(el, selector, nth);
      const hrefBefore = location.href;
      let mutated = false;
      const observer = new MutationObserver(() => { mutated = true; observer.disconnect(); });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      try {
        if (typeof el.click === 'function') {
          el.click();
        } else {
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
      } catch (err) {
        observer.disconnect();
        reject(err);
        return;
      }
      setTimeout(() => {
        observer.disconnect();
        resolve({
          clicked: true, mutated, hrefChanged: location.href !== hrefBefore, hrefBefore, href: location.href,
          ...(altSelector ? { altSelector } : {}),
          ...(autoPickedFromAmbiguous ? { autoPickedFromAmbiguous, filteredHiddenCount, note: `selector was ambiguous but exactly one match was visible (offsetParent !== null) - auto-picked it, ${filteredHiddenCount} hidden match(es) skipped. Pass --nth explicitly if this wasn't the intended element.` } : {}),
        });
      }, 200);
    }),
    // Simulates an HTML5 drag-and-drop sequence (dragstart -> dragenter -> dragover -> drop ->
    // dragend) via a hand-built DataTransfer + dispatched DragEvent instances - the "shim" this
    // needs because there is no way to generate real OS-level drag input from a page-side script,
    // only DOM-level event dispatch. The target's own dragover listener must call
    // preventDefault() for the drop to be accepted - that's the app's real logic being exercised,
    // not something this fakes. Only 2 occurrences of a hand-rolled version of this in the
    // eval-body audit that found css.hasRule (17) and dom.extractAll (~24) - a smaller, less-
    // validated win than those two; built anyway because it was a NAMED gap (see
    // web-scout-roadmap.md's V45 entry), not because the audit ranked it highly.
    'dom.drag': ({ selector, to, nth, toNth }) => new Promise((resolve, reject) => {
      let source;
      let target;
      try {
        source = resolveTarget(selector, nth);
        target = resolveTarget(to, toNth);
      } catch (err) { reject(err); return; }
      const dt = new DataTransfer();
      const dispatch = (type, el) => {
        const r = el.getBoundingClientRect();
        const ev = new DragEvent(type, {
          bubbles: true, cancelable: true, dataTransfer: dt,
          clientX: r.x + r.width / 2, clientY: r.y + r.height / 2,
        });
        el.dispatchEvent(ev);
        return ev;
      };
      const hrefBefore = location.href;
      let mutated = false;
      const observer = new MutationObserver(() => { mutated = true; observer.disconnect(); });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      let dropAccepted = false;
      try {
        dispatch('dragstart', source.el);
        dispatch('dragenter', target.el);
        dropAccepted = dispatch('dragover', target.el).defaultPrevented;
        if (dropAccepted) dispatch('drop', target.el);
        dispatch('dragend', source.el);
      } catch (err) {
        observer.disconnect();
        reject(err);
        return;
      }
      setTimeout(() => {
        observer.disconnect();
        resolve({ dragged: true, dropAccepted, mutated, hrefChanged: location.href !== hrefBefore, hrefBefore, href: location.href });
      }, 200);
    }),
    // Composite: click, THEN wait for a (possibly different) selector to
    // reach a state - one round trip instead of two, and closes a real gap
    // in dom.click's own `mutated:true` signal. `mutated` only proves SOME
    // DOM changed synchronously within click's own 200ms grace window - it
    // is not a "the handler finished" signal: confirmed live, a click on a
    // button that opens a <dialog> (a synchronous DOM change) reported
    // mutated:true immediately while the dialog's own async open/dispatch
    // logic was still running, reading as false confidence that the whole
    // action had completed. `waitSelector` defaults to the clicked
    // selector itself; `changed`/`text`/`stable`/`stableCount` are the same
    // options dom.wait already takes, applied to the wait phase only.
    'dom.clickWait': async ({ selector, nth, waitSelector, text, timeoutMs, changed, stable, stableCount }) => {
      const targetWaitSelector = waitSelector || selector;
      // Capture baseline BEFORE clicking so synchronous or <200ms DOM updates are not missed by --changed.
      const preBaseline = changed ? (document.querySelector(targetWaitSelector)?.textContent ?? null) : undefined;
      const clickResult = await handlers['dom.click']({ selector, nth });
      const waitResult = await handlers['dom.wait']({ selector: targetWaitSelector, text, timeoutMs, changed, stable, stableCount, _baseline: preBaseline });
      return { click: clickResult, wait: waitResult };
    },
    // Waits until the DOM has been quiet (no mutations observed) for
    // `quietMs` inside the subtree rooted at `selector` (default:
    // document.body) - a generic "settle" primitive, as opposed to
    // dom.wait's specific-selector-appears semantics. Exists because every
    // click/rebuild previously needed a hand-guessed `sleep N` before the
    // next dom.query/dom.click, and guesses were wrong often enough (some
    // renders took longer than others) that querying too early returned
    // pre-rebuild content indistinguishable from a real bug without an
    // independent idb dump to cross-check. Call this after a click/rebuild
    // and before the next dom.query/dom.click instead of guessing.
    'dom.settle': ({ selector, quietMs, timeoutMs }) => new Promise((resolve, reject) => {
      const root = selector ? document.querySelector(selector) : document.body;
      if (!root) { reject(new Error(`no element matches selector: ${selector}`)); return; }
      const quiet = Number(quietMs) || 300;
      const limit = Number(timeoutMs) || 10000;
      const start = Date.now();
      let lastMutationAt = Date.now();
      let mutationCount = 0;
      let timer = null;
      const observer = new MutationObserver(() => {
        lastMutationAt = Date.now();
        mutationCount += 1;
      });
      const cleanup = () => {
        clearTimeout(timer);
        observer.disconnect();
        activeCleanups.delete(onDisconnect);
      };
      const onDisconnect = () => { cleanup(); reject(new Error('dom.settle aborted: relay disconnected')); };
      activeCleanups.add(onDisconnect);
      observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
      const check = () => {
        const now = Date.now();
        if (now - lastMutationAt >= quiet) {
          cleanup();
          resolve({ settled: true, mutationCount, waitedMs: now - start });
          return;
        }
        if (now - start >= limit) {
          cleanup();
          reject(new Error(`dom.settle timed out after ${limit}ms - DOM under '${selector || 'body'}' never went quiet for ${quiet}ms (last mutation ${now - lastMutationAt}ms ago, ${mutationCount} mutation(s) seen)`));
          return;
        }
        timer = setTimeout(check, 50);
      };
      check();
    }),
    'dom.fill': ({ selector, value, nth }) => {
      const { el, autoPickedFromAmbiguous, filteredHiddenCount } = resolveTarget(selector, nth);
      const altSelector = suggestAltSelector(el, selector, nth);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
      if (setter) setter.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        filled: true,
        ...(altSelector ? { altSelector } : {}),
        ...(autoPickedFromAmbiguous ? { autoPickedFromAmbiguous, filteredHiddenCount, note: `selector was ambiguous but exactly one match was visible - auto-picked it, ${filteredHiddenCount} hidden match(es) skipped. Pass --nth explicitly if this wasn't the intended element.` } : {}),
      };
    },
    // Polls until `selector` matches (and, if given, its textContent
    // contains `text`) or `timeoutMs` elapses. Replaces the hand-rolled
    // bash polling loops every prior session reached for when waiting on
    // an async AI-review render or a debounced UI update.
    // `changed` mode: instead of requiring the caller to predict the
    // eventual substring, snapshot the selector's current textContent at
    // call time and resolve as soon as it differs. Exists for the
    // "placeholder swapped for a real result" pattern this app repeats
    // identically across every cognitive-layer AI-review button ("Asking
    // AI to review..." -> the real result) - the placeholder div already
    // exists, so a bare selector-exists wait resolves instantly on it and
    // tells the caller nothing; without `changed`, the caller has no choice
    // but to guess the eventual result text ahead of time just to wait
    // correctly.
    // `stable` mode: resolves once `selector`'s textContent has read
    // IDENTICAL on `stableCount` (default 3) consecutive polls, instead of
    // "differs from baseline" (--changed) or "matches a predicted substring"
    // (--text). Exists for this app's own confirmed fire-and-forget
    // concurrent-render race (several unawaited renderAll() calls landing on
    // the same DOM node after a navigation/click) - `--changed` fires the
    // INSTANT the first of several in-flight renders lands, which can still
    // be a mid-race, about-to-be-overwritten intermediate state, not the
    // final one; a live `eval` poll was the only way to confirm the real
    // settle point before this existed. Distinct from dom.settle (which
    // waits for a MutationObserver quiet PERIOD across a whole subtree,
    // generic completion signal) - this only cares about one selector's own
    // text content reading the same value repeatedly.
    'dom.wait': ({ selector, text, timeoutMs, changed, stable, stableCount, _baseline }) => new Promise((resolve, reject) => {
      const limit = Number(timeoutMs) || 10000;
      const start = Date.now();
      const baseline = changed ? (_baseline !== undefined ? _baseline : (document.querySelector(selector)?.textContent ?? null)) : null;
      const neededStableReads = Math.max(2, Number(stableCount) || 3);
      let lastStableText;
      let stableReads = 0;
      let timer = null;
      const cleanup = () => { clearTimeout(timer); activeCleanups.delete(onDisconnect); };
      const onDisconnect = () => { cleanup(); reject(new Error('dom.wait aborted: relay disconnected')); };
      activeCleanups.add(onDisconnect);
      const check = () => {
        const el = document.querySelector(selector);
        if (stable) {
          if (el) {
            const current = el.textContent ?? '';
            if (current === lastStableText) {
              stableReads += 1;
            } else {
              lastStableText = current;
              stableReads = 1;
            }
            if (stableReads >= neededStableReads) {
              cleanup();
              const altSelector = suggestAltSelector(el, selector);
              resolve({ found: true, stable: true, stableReads, waitedMs: Date.now() - start, outerHTML: el.outerHTML.slice(0, 2000), ...(altSelector ? { altSelector } : {}) });
              return;
            }
          } else {
            lastStableText = undefined;
            stableReads = 0;
          }
        } else if (changed) {
          const current = el ? (el.textContent ?? '') : null;
          if (current !== baseline) {
            cleanup();
            const altSelector = el ? suggestAltSelector(el, selector) : undefined;
            resolve({ found: true, changed: true, waitedMs: Date.now() - start, outerHTML: el ? el.outerHTML.slice(0, 2000) : null, ...(altSelector ? { altSelector } : {}) });
            return;
          }
        } else if (el && (text === undefined || text === null || (el.textContent ?? '').includes(text))) {
          cleanup();
          const altSelector = suggestAltSelector(el, selector);
          resolve({ found: true, waitedMs: Date.now() - start, outerHTML: el.outerHTML.slice(0, 2000), ...(altSelector ? { altSelector } : {}) });
          return;
        }
        if (Date.now() - start >= limit) {
          cleanup();
          reject(new Error(`dom.wait timed out after ${limit}ms waiting for '${selector}'${stable ? ` to read identical content on ${neededStableReads} consecutive polls (reached ${stableReads})` : changed ? ' to change from its baseline content' : text ? ` containing "${text}"` : ''}`));
          return;
        }
        timer = setTimeout(check, 150);
      };
      check();
    }),
    // Arms a one-time capture-phase click listener and resolves with a
    // robust selector for whatever the operator clicks next in the real
    // browser - preventDefault+stopImmediatePropagation so the click never
    // reaches the app (picking must never trigger real app behavior).
    // Directly attacks the root cause behind the dom.click/dom.fill
    // ambiguity guard above: get a correct, scoped selector BEFORE ever
    // dispatching a mutating command, instead of discovering the ambiguity
    // only after a click already fired.
    'dom.pick': ({ timeoutMs }) => new Promise((resolve, reject) => {
      const limit = Number(timeoutMs) || 15000;
      const onClick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        cleanup();
        const target = ev.target;
        const selector = buildUniqueSelector(target);
        let matched = null;
        try { matched = document.querySelectorAll(selector).length; } catch { /* ignore */ }
        resolve({
          picked: true, selector, matched,
          tag: target.tagName, id: target.id || null, className: target.className || null,
          text: (target.textContent ?? '').trim().slice(0, 80),
        });
      };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`dom.pick timed out after ${limit}ms - no element clicked`)); }, limit);
      const onDisconnect = () => { cleanup(); reject(new Error('dom.pick aborted: relay disconnected')); };
      function cleanup() {
        clearTimeout(timer);
        document.removeEventListener('click', onClick, true);
        activeCleanups.delete(onDisconnect);
      }
      activeCleanups.add(onDisconnect);
      document.addEventListener('click', onClick, true);
    }),
    // See "Screenshot helpers" above for the technique + its limitations.
    'dom.screenshot': ({ selector }) => captureScreenshot(selector),
    // `counts` uses IDBObjectStore.count() (cheap - the browser's own
    // index metadata, no row payload transferred) per store, not
    // store.getAll().length - gives a caller a real row-count estimate
    // BEFORE requesting a snapshot, instead of discovering a store is huge
    // only after idb.snapshot times out (SNAPSHOT_TIMEOUT_MS, 60s) against
    // it. `stores` (array of names) kept exactly as before for existing
    // callers; `counts` is additive.
    // `stores` (names) narrows the answer to those stores (`missing` names any that do not
    // exist) and only counts them; `nonEmpty` leaves out empty stores (`emptyStores` says how many).
    'idb.list': async ({ stores, nonEmpty } = {}, ctx) => {
      const db = await openDb();
      let allNames;
      let wanted;
      let names;
      let missing;
      let counts = {};
      try {
        allNames = [...db.objectStoreNames];
        wanted = isFieldList(stores) ? stores.map(String) : null;
        names = wanted ? allNames.filter((n) => wanted.includes(n)) : allNames;
        missing = wanted ? wanted.filter((n) => !allNames.includes(n)) : [];
        if (names.length) {
          const tx = db.transaction(names, 'readonly');
          counts = Object.fromEntries(await Promise.all(names.map((name) => new Promise((resolve, reject) => {
            const req = tx.objectStore(name).count();
            req.onsuccess = () => resolve([name, req.result]);
            req.onerror = () => reject(req.error);
          }))));
        }
      } finally {
        db.close();
      }
      const shown = nonEmpty ? names.filter((n) => counts[n] > 0) : names;
      const reply = {
        stores: shown,
        counts: Object.fromEntries(shown.map((n) => [n, counts[n]])),
        ...(nonEmpty ? { emptyStores: names.length - shown.length } : {}),
        ...(missing.length ? { missing } : {}),
      };
      if (wanted || nonEmpty) noteAvoided(ctx, allNames.reduce((sum, n) => sum + n.length + 12, 0) + 30, JSON.stringify(reply).length);
      return reply;
    },
    // `where`/`fields`/`limit` filter and project IN-PAGE, before the
    // result ever reaches the WebSocket - confirmed real waste: the CLI's
    // own `--where` used to fetch the WHOLE store first and filter
    // client-side after the fact, so a scoped "just my tagged rows" dump of
    // a huge store still paid full transfer+DB-storage+stdout-print cost
    // for every unrelated row. Same exact-equality `where` semantics as
    // before (JSON.stringify equality per field, matches `session assert`'s
    // checks). `fields` (array of key names) projects each surviving row
    // down to just those keys - the "confirm outcome_status changed"
    // check that used to mean printing 40+ unrelated columns per row.
    // `limit` caps rows AFTER filtering (matchedCount still reports the
    // real total so a truncated result is never silently mistaken for a
    // complete one).
    'idb.dump': async ({ store, where, fields, limit, countOnly } = {}, ctx) => {
      const db = await openDb();
      const lim = Number.isFinite(limit) ? Number(limit) : undefined;
      const hasWhere = !!(where && typeof where === 'object');
      const hasFields = Array.isArray(fields) && fields.length > 0;
      const whereEntries = hasWhere ? Object.entries(where).map(([k, v]) => [k, JSON.stringify(v)]) : null;
      let keyPath;
      let totalCount = 0;
      let matchedCount = 0;
      let rows = [];
      let sampleBytes = 0;
      let sampleRows = 0;
      try {
        if (!db.objectStoreNames.contains(store)) throw new Error(`no such store: ${store}`);
        if (!hasWhere && !hasFields && lim === undefined && !countOnly) {
          const full = await readStore(db, store);
          keyPath = full.keyPath;
          rows = full.rows;
          totalCount = rows.length;
          matchedCount = rows.length;
        } else if (!hasWhere) {
          // Fast path: without a `where` filter, os.count() + os.getAll(null, lim) avoids scanning every row.
          await new Promise((resolve, reject) => {
            const tx = db.transaction(store, 'readonly');
            const os = tx.objectStore(store);
            keyPath = os.keyPath;
            const cReq = os.count();
            cReq.onsuccess = () => {
              totalCount = cReq.result;
              matchedCount = totalCount;
              if (countOnly) {
                const sReq = os.getAll(null, 25);
                sReq.onsuccess = () => {
                  for (const r of sReq.result) {
                    try { sampleBytes += JSON.stringify(r).length + 1; sampleRows += 1; } catch { /* ignore */ }
                  }
                  resolve();
                };
                sReq.onerror = () => reject(sReq.error);
                return;
              }
              const gReq = lim !== undefined ? os.getAll(null, lim) : os.getAll();
              gReq.onsuccess = () => {
                for (const r of gReq.result) {
                  if (sampleRows < 25) {
                    try { sampleBytes += JSON.stringify(r).length + 1; sampleRows += 1; } catch { /* ignore */ }
                  }
                  rows.push(hasFields
                    ? Object.fromEntries(fields.filter((f) => r && Object.prototype.hasOwnProperty.call(r, f)).map((f) => [f, r[f]]))
                    : r);
                }
                resolve();
              };
              gReq.onerror = () => reject(gReq.error);
            };
            cReq.onerror = () => reject(cReq.error);
            tx.onabort = () => reject(tx.error || new Error('idb.dump transaction aborted'));
          });
        } else {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(store, 'readonly');
            const os = tx.objectStore(store);
            keyPath = os.keyPath;
            const req = os.openCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor) { resolve(); return; }
              const r = cursor.value;
              totalCount += 1;
              if (sampleRows < 25) {
                try { sampleBytes += JSON.stringify(r).length + 1; sampleRows += 1; } catch { /* ignore */ }
              }
              const ok = !whereEntries || whereEntries.every(([k, vj]) => JSON.stringify(r?.[k]) === vj);
              if (ok) {
                matchedCount += 1;
                if (!countOnly && (lim === undefined || rows.length < lim)) {
                  rows.push(hasFields
                    ? Object.fromEntries(fields.filter((f) => r && Object.prototype.hasOwnProperty.call(r, f)).map((f) => [f, r[f]]))
                    : r);
                }
              }
              cursor.continue();
            };
            req.onerror = () => reject(req.error);
            tx.onabort = () => reject(tx.error || new Error('idb.dump transaction aborted'));
          });
        }
      } finally {
        db.close();
      }
      const truncated = lim !== undefined && matchedCount > lim;
      if (hasWhere || hasFields || lim !== undefined || countOnly) {
        const estFullBytes = sampleRows ? Math.round((sampleBytes / sampleRows) * totalCount) + 2 : 2;
        noteAvoided(ctx, estFullBytes, JSON.stringify(rows).length);
      }
      return {
        store, keyPath, totalCount, matchedCount, count: rows.length, rows,
        ...(countOnly ? { countOnly: true } : {}),
        ...(where ? { where } : {}),
        ...(fields ? { fields } : {}),
        ...(truncated ? { truncated: true, note: `${matchedCount - lim} more row(s) matched but were cut by --limit ${lim}` } : {}),
      };
    },
    // Single-key lookup - idb.dump only ever does a whole-store scan (via
    // store.getAll()), so finding one row by an already-known key in a
    // large store (confirmed real: cfi_cognitive_runs) previously meant
    // either a slow full dump or a hand-rolled `eval` reaching for
    // db.getRecord directly. Uses store.get(key), the real indexed lookup,
    // not a filter over getAll().
    'idb.get': ({ store, key, fields }, ctx) => new Promise((resolve, reject) => {
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          const tx = db.transaction(store, 'readonly');
          const req = tx.objectStore(store).get(key);
          req.onsuccess = () => {
            const row = req.result ?? null;
            if (row && isFieldList(fields) && typeof row === 'object') {
              const projected = projectKeys(row, fields.map(String));
              noteAvoided(ctx, JSON.stringify(row).length, JSON.stringify(projected).length);
              done(resolve, { store, key, found: true, row: projected, fields });
              return;
            }
            done(resolve, { store, key, found: req.result !== undefined, row });
          };
          req.onerror = () => done(reject, req.error);
          tx.onabort = () => done(reject, tx.error || new Error('idb.get transaction aborted'));
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    // Full per-store dump (each with its real keyPath), no local id/Map
    // bookkeeping - the relay owns persistence now (POST /state/snapshot),
    // so this survives a tab reload/close instead of living only in page
    // memory. Never dispatch this raw via /command - relay.mjs rejects it
    // (400) so there's exactly one sanctioned, persisted path to this data.
    // `stores` (array of names) scopes the dump - see dumpAllStores above.
    'idb.snapshot': async ({ stores, where } = {}) => ({ stores: await dumpAllStores(stores, where), ...(where ? { where } : {}) }),
    // Scoped write path (previously only `eval` could mutate IndexedDB).
    // Still gated by the same session requirement as every other command -
    // no special-case gate beyond that.
    // Returns the full stored row, not just the key - a caller previously
    // had to assume an id (e.g. "delete this fixture, recreate it, it'll be
    // id 1 again") which silently breaks the moment IndexedDB autoIncrement
    // has already moved past that value (deleting a row does NOT reset the
    // counter - confirmed live: a re-seeded "same" fixture came back as id
    // 2, not 1, after an earlier cleanup pass). `row` merged with the real
    // generated key under the store's own keyPath removes the need to
    // guess or re-dump the store just to learn what was actually written.
    // `dryRun` validates the row's shape against the store's real keyPath
    // (and whether autoIncrement can cover a missing one) WITHOUT writing -
    // confirmed real gap: a wrong-shaped seed row was previously only ever
    // caught after the write landed, via a separate verify query. No DB
    // mutation happens on this path at all (readonly transaction, no
    // .put() call) - just introspection of the store's own os.keyPath/
    // os.autoIncrement, which is real metadata, not a guess.
    'idb.put': ({ store, row, dryRun } = {}) => new Promise((resolve, reject) => {
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          const tx = db.transaction(store, dryRun ? 'readonly' : 'readwrite');
          const os = tx.objectStore(store);
          const keyPath = os.keyPath;
          if (dryRun) {
            const autoIncrement = os.autoIncrement;
            const problems = rowProblems(row, keyPath, autoIncrement);
            done(resolve, { dryRun: true, store, keyPath, autoIncrement, valid: problems.length === 0, problems });
            return;
          }
          let key;
          let storedRow = row;
          const req = putRow(os, toStored(row, keyPath));
          req.onsuccess = () => {
            key = req.result;
            if (typeof keyPath === 'string' && row && typeof row === 'object' && !(keyPath in row)) {
              storedRow = { ...row, [keyPath]: key };
            }
          };
          req.onerror = () => done(reject, req.error);
          tx.oncomplete = () => done(resolve, { stored: true, key, row: storedRow });
          tx.onerror = () => done(reject, tx.error || new Error('idb.put transaction failed'));
          tx.onabort = () => done(reject, tx.error || new Error('idb.put transaction aborted'));
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    'idb.putMany': ({ store, rows, dryRun } = {}) => new Promise((resolve, reject) => {
      if (!Array.isArray(rows) || !rows.length) { reject(new Error('idb.putMany requires a non-empty "rows" array')); return; }
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          if (dryRun) {
            const tx = db.transaction(store, 'readonly');
            const os = tx.objectStore(store);
            const keyPath = os.keyPath;
            const autoIncrement = os.autoIncrement;
            const results = rows.map((row, index) => {
              const problems = rowProblems(row, keyPath, autoIncrement);
              return { index, valid: problems.length === 0, problems };
            });
            done(resolve, { dryRun: true, store, keyPath, autoIncrement, validCount: results.filter((r) => r.valid).length, invalidCount: results.filter((r) => !r.valid).length, results });
            return;
          }
          const tx = db.transaction(store, 'readwrite');
          const os = tx.objectStore(store);
          const keyPath = os.keyPath;
          const stored = [];
          const failed = [];
          tx.oncomplete = () => done(resolve, { store, keyPath, putCount: stored.length, failedCount: failed.length, rows: stored, failed });
          tx.onerror = () => done(reject, tx.error || new Error('idb.putMany transaction failed'));
          tx.onabort = () => done(reject, tx.error || new Error('idb.putMany transaction aborted'));
          rows.forEach((row, index) => {
            try {
              const req = putRow(os, toStored(row, keyPath));
              req.onsuccess = () => {
                const key = req.result;
                let storedRow = row;
                if (typeof keyPath === 'string' && row && typeof row === 'object' && !(keyPath in row)) {
                  storedRow = { ...row, [keyPath]: key };
                }
                stored.push(storedRow);
              };
              req.onerror = (event) => {
                failed.push({ index, row, error: req.error?.message || String(req.error) });
                // preventDefault keeps the transaction alive; stopPropagation keeps the error from
                // reaching tx.onerror, which would report a failed batch whose other rows commit.
                event.preventDefault();
                event.stopPropagation();
              };
            } catch (err) {
              failed.push({ index, row, error: err?.message || String(err) });
            }
          });
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    'idb.patch': ({ store, key, patch }) => new Promise((resolve, reject) => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) { reject(new Error('idb.patch requires a "patch" object of fields to merge')); return; }
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          const tx = db.transaction(store, 'readwrite');
          const os = tx.objectStore(store);
          let existing;
          let merged;
          const getReq = os.get(decodeValue(key));
          getReq.onsuccess = () => {
            existing = getReq.result;
            if (existing === undefined) { done(reject, new Error(`idb.patch found no existing row in '${store}' for key ${JSON.stringify(key)} - use "idb put" to insert a new row instead`)); return; }
            merged = { ...existing, ...decodeValue(patch) };
            // A changed key would make put() INSERT a second row and leave the original in place.
            const kp = os.keyPath;
            const changedKey = (kp === null ? [] : [].concat(kp)).filter((p) => !sameKey(valueAtPath(existing, p), valueAtPath(merged, p)));
            if (changedKey.length) { done(reject, new Error(`idb.patch cannot change the key field(s) ${changedKey.join(', ')} of '${store}' - put the new row and delete the old one instead`)); return; }
            try {
              const putReq = os.keyPath === null ? os.put(merged, key) : os.put(merged);
              putReq.onerror = () => done(reject, putReq.error);
            } catch (err) {
              done(reject, err);
            }
          };
          getReq.onerror = () => done(reject, getReq.error);
          tx.oncomplete = () => done(resolve, { store, key, patched: true, before: existing, after: merged, row: merged });
          tx.onerror = () => done(reject, tx.error || new Error('idb.patch transaction failed'));
          tx.onabort = () => done(reject, tx.error || new Error('idb.patch transaction aborted'));
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    'idb.delete': ({ store, key }) => new Promise((resolve, reject) => {
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          const tx = db.transaction(store, 'readwrite');
          const req = tx.objectStore(store).delete(decodeValue(key));
          req.onerror = () => done(reject, req.error);
          tx.oncomplete = () => done(resolve, { deleted: true });
          tx.onerror = () => done(reject, tx.error || new Error('idb.delete transaction failed'));
          tx.onabort = () => done(reject, tx.error || new Error('idb.delete transaction aborted'));
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    'idb.deleteMany': ({ store, keys }) => new Promise((resolve, reject) => {
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          const tx = db.transaction(store, 'readwrite');
          const os = tx.objectStore(store);
          const deletedKeys = [];
          const failedKeys = [];
          tx.oncomplete = () => done(resolve, { deleted: deletedKeys.length, failed: failedKeys.length, deletedKeys, failedKeys });
          tx.onerror = () => done(reject, tx.error || new Error('idb.deleteMany transaction failed'));
          tx.onabort = () => done(reject, tx.error || new Error('idb.deleteMany transaction aborted'));
          for (const key of keys || []) {
            try {
              const req = os.delete(decodeValue(key));
              req.onsuccess = () => { deletedKeys.push(key); };
              req.onerror = (event) => { failedKeys.push(key); event.preventDefault(); event.stopPropagation(); };
            } catch {
              failedKeys.push(key);
            }
          }
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    'idb.clear': ({ store }) => new Promise((resolve, reject) => {
      openDb().then((db) => {
        if (!db.objectStoreNames.contains(store)) { db.close(); reject(new Error(`no such store: ${store}`)); return; }
        let settled = false;
        const done = (fn, val) => { if (settled) return; settled = true; try { db.close(); } catch { /* ignore */ } fn(val); };
        try {
          const tx = db.transaction(store, 'readwrite');
          const req = tx.objectStore(store).clear();
          req.onerror = () => done(reject, req.error);
          tx.oncomplete = () => done(resolve, { cleared: true });
          tx.onerror = () => done(reject, tx.error || new Error('idb.clear transaction failed'));
          tx.onabort = () => done(reject, tx.error || new Error('idb.clear transaction aborted'));
        } catch (err) {
          done(reject, err);
        }
      }, reject);
    }),
    'idb.wait': ({ store, countGte, timeoutMs }) => new Promise((resolve, reject) => {
      const limit = Number(timeoutMs) || 10000;
      const parsedThreshold = Number(countGte);
      const threshold = Number.isFinite(parsedThreshold) ? parsedThreshold : 1;
      const start = Date.now();
      let timer = null;
      let stopped = false;
      const cleanup = () => { stopped = true; clearTimeout(timer); activeCleanups.delete(onDisconnect); };
      const onDisconnect = () => { cleanup(); reject(new Error('idb.wait aborted: relay disconnected')); };
      activeCleanups.add(onDisconnect);
      const check = async () => {
        if (stopped) return;
        let db;
        let count;
        try {
          db = await openDb();
          if (!db.objectStoreNames.contains(store)) throw new Error(`no such store: ${store}`);
          count = await new Promise((res, rej) => {
            const req = db.transaction(store, 'readonly').objectStore(store).count();
            req.onsuccess = () => res(req.result);
            req.onerror = () => rej(req.error);
          });
        } catch (err) {
          cleanup();
          reject(err);
          return;
        } finally {
          if (db) try { db.close(); } catch { /* ignore */ }
        }
        if (stopped) return;
        if (count >= threshold) {
          cleanup();
          resolve({ found: true, count, waitedMs: Date.now() - start });
          return;
        }
        if (Date.now() - start >= limit) {
          cleanup();
          reject(new Error(`idb.wait timed out after ${limit}ms waiting for '${store}' count >= ${threshold} (last seen: ${count})`));
          return;
        }
        timer = setTimeout(() => { check().catch((err) => { cleanup(); reject(err); }); }, 200);
      };
      check().catch((err) => { cleanup(); reject(err); });
    }),
    'dom.rect': ({ selector }) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`no element matches selector: ${selector}`);
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left };
    },
    // Curated default subset (kebab-case CSS property names, matching
    // getComputedStyle().getPropertyValue's own convention) unless the
    // caller asks for specific properties - returning all 300+ computed
    // properties by default would be noise, not evidence.
    'dom.computedStyle': ({ selector, properties }) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`no element matches selector: ${selector}`);
      const cs = getComputedStyle(el);
      const props = properties && properties.length ? properties
        : ['display', 'position', 'width', 'height', 'color', 'background-color', 'font-size', 'margin', 'padding', 'border', 'z-index', 'visibility', 'opacity'];
      const out = {};
      for (const p of props) out[p] = cs.getPropertyValue(p);
      return out;
    },
    // Reads the props/state (class) or hooks (function component) of the
    // nearest enclosing React component for a DOM element - previously only
    // answerable by hand-walking __reactFiber$* keys through a live `eval`
    // call. Walks UP from the selector's own DOM node (see
    // findComponentFiber) because the node a selector targets is almost
    // always a plain host element (a div/button/...), not the component
    // fiber itself - React never attaches a function/class fiber directly to
    // a DOM node.
    'react.inspect': ({ selector, nth, pick }, ctx) => {
      const { el } = resolveTarget(selector, nth);
      const hostFiber = getReactFiber(el);
      if (!hostFiber) {
        throw new Error(`no React fiber found on element matching '${selector}' - either this page isn't a React app, this element isn't inside React's managed tree, or React hasn't mounted yet`);
      }
      const fiber = findComponentFiber(hostFiber);
      if (!fiber) {
        throw new Error(`'${selector}' resolved to a React-managed DOM node, but no function/class component fiber was found walking up its ancestor chain (only host fibers) - this can happen at the very root of the tree`);
      }
      const isClass = isClassFiber(fiber);
      const reply = {
        componentName: componentDisplayName(fiber),
        isClassComponent: isClass,
        key: fiber.key,
        props: safeSerialize(fiber.memoizedProps),
        ...(isClass
          ? { state: safeSerialize(fiber.memoizedState) }
          : {
            hooks: hooksFromMemoizedState(fiber.memoizedState),
            note: 'function component: hooks are positional (call order), not named - index 0 is the first useState/useReducer/useRef/... call in this component',
          }),
      };
      // pick: "props", "state", "hooks" whole, or a dotted path into them ("props.user.id",
      // "hooks.0") - the answer to one question, not the whole component.
      if (isFieldList(pick)) {
        const picked = { componentName: reply.componentName };
        for (const item of pick.map(String)) {
          if (item === 'props' || item === 'state' || item === 'hooks') { if (item in reply) picked[item] = reply[item]; }
          else if (item === 'key') picked.key = reply.key;
          else { picked.picked = picked.picked || {}; picked.picked[item] = valueAtPath(reply, item); }
        }
        noteAvoided(ctx, JSON.stringify(reply).length, JSON.stringify(picked).length);
        return picked;
      }
      return reply;
    },
    // Ancestor CHAIN of enclosing component names (not full inspect detail
    // per level - use react.inspect on a more specific selector for that) -
    // answers "what components wrap this DOM node, in order" for orienting
    // inside an unfamiliar tree before drilling into one level with
    // react.inspect.
    'react.tree': ({ selector, nth, maxDepth }) => {
      const { el } = resolveTarget(selector, nth);
      const hostFiber = getReactFiber(el);
      if (!hostFiber) {
        throw new Error(`no React fiber found on element matching '${selector}'`);
      }
      const limit = Number(maxDepth) || 20;
      const chain = [];
      const seen = new Set();
      let steps = 0;
      let fiber = hostFiber.return;
      while (fiber && chain.length < limit && steps < MAX_FIBER_STEPS) {
        if (seen.has(fiber)) break;
        seen.add(fiber);
        steps += 1;
        if (isComponentType(fiber.type)) {
          chain.push({ componentName: componentDisplayName(fiber), isClassComponent: isClassFiber(fiber), key: fiber.key });
        }
        fiber = fiber.return;
      }
      return { chain, truncated: !!fiber && chain.length >= limit };
    },
    // Reports the LIVE IndexedDB connection's own .version - pairs with the
    // CLI's `session start` DB_VERSION drift check (reads js/db.js's
    // DB_VERSION constant off disk and compares). Catches "the migration
    // was bumped in source but this tab never re-opened the DB" before a
    // whole CRV pass gets run against a stale schema - the schema-level
    // sibling of the page.fresh byte-hash check (which does the same thing
    // for a source FILE instead of the DB connection version).
    'db.version': () => new Promise((resolve, reject) => {
      openDb().then((db) => {
        const version = db.version;
        db.close();
        resolve({ name: DB_NAME, version });
      }, reject);
    }),
    // Answers "is an IndexedDB version-upgrade to targetVersion blocked
    // RIGHT NOW, and by what" - db.version alone only reports the CURRENT
    // live version, it can't tell a caller why a later "page reload" hangs.
    // Confirmed live: an upgrade hangs indefinitely (`blocked` fires, then
    // nothing) if ANY other tab on this origin - web-scout-connected or
    // not - still holds a connection at an older version; previously the
    // only way to see this was hand-rolling this exact indexedDB.open +
    // onblocked probe via `eval`. This IS that probe, made reusable.
    // Deliberately never commits a real upgrade: onupgradeneeded aborts its
    // own versionchange transaction immediately, so this call cannot change
    // the schema itself even when nothing is blocking it - it's read-only
    // diagnostics, not a migration trigger. Resolves fast (own short
    // internal wait, not the open() request's own eventual settlement,
    // which could otherwise hang exactly as long as the real blockage
    // would) - `blocked:true` without waiting for the blocking tab to close.
    'db.probeUpgrade': ({ targetVersion }) => new Promise((resolve, reject) => {
      if (targetVersion === undefined || targetVersion === null) { reject(new Error('db.probeUpgrade requires targetVersion')); return; }
      const start = Date.now();
      let settled = false;
      let blocked = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ blocked, waitedMs: Date.now() - start, ...result });
      };
      let req;
      try {
        req = indexedDB.open(DB_NAME, Number(targetVersion));
      } catch (err) {
        reject(err);
        return;
      }
      req.onblocked = () => { blocked = true; };
      req.onupgradeneeded = () => {
        try { req.transaction.abort(); } catch { /* already aborting */ }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.close();
        finish({ opened: true, note: blocked ? 'was blocked but opened during the probe window (the blocking tab closed just in time)' : 'opened immediately - no other connection is holding an older version' });
      };
      req.onerror = () => {
        finish({ opened: false, note: blocked ? 'blocked by another connection (see blocked:true) - the probe request is still pending in the background and will resolve on its own once that connection closes, but this reply does not wait for it' : 'probe transaction aborted as designed - not blocked' });
      };
      timer = setTimeout(() => {
        finish({ opened: false, note: blocked ? 'still blocked after the probe window - another connection (likely another open tab) is holding an older version; close it, then "page reload"' : 'probe did not settle within 1500ms' });
      }, 1500);
    }),
    // Attach-and-wait for a specific in-flight/about-to-fire request,
    // matched by substring against its URL. Exists because a long request
    // (a few seconds to a few minutes) previously had no way to be awaited
    // directly - only blind sleep+`net.log`-poll loops, which also risked
    // the entry scrolling out of MAX_NET_LOG under unrelated background
    // traffic before it was ever checked. `graceMs` (default 3000) also
    // matches an entry that already finished just BEFORE this call arrived
    // (the normal race: click fires the request, then this call follows a
    // beat later over the relay round trip) - not just entries recorded
    // strictly after this point.
    'net.wait': ({ urlPattern, timeoutMs, graceMs }) => new Promise((resolve, reject) => {
      if (!urlPattern) { reject(new Error('net.wait requires urlPattern (a substring to match against request URLs)')); return; }
      const limit = Number(timeoutMs) || 15000;
      const grace = Number(graceMs) || 3000;
      const start = Date.now();
      const cutoff = start - grace;
      const findMatch = () => netLog.find((e) => e.url && e.url.includes(urlPattern) && Date.parse(e.endedAt) >= cutoff);
      const already = findMatch();
      if (already) { resolve({ found: true, entry: already, waitedMs: 0 }); return; }
      let timer = null;
      const cleanup = () => { clearTimeout(timer); activeCleanups.delete(onDisconnect); };
      const onDisconnect = () => { cleanup(); reject(new Error('net.wait aborted: relay disconnected')); };
      activeCleanups.add(onDisconnect);
      const check = () => {
        const hit = findMatch();
        if (hit) { cleanup(); resolve({ found: true, entry: hit, waitedMs: Date.now() - start }); return; }
        if (Date.now() - start >= limit) {
          cleanup();
          reject(new Error(`net.wait timed out after ${limit}ms waiting for a request whose URL contains "${urlPattern}"`));
          return;
        }
        timer = setTimeout(check, 200);
      };
      check();
    }),
    // urlContains keeps only entries whose URL contains it; limit then keeps the
    // N most recent of those. Filtered here, in the page, so a 500-entry ring
    // buffer never crosses the wire when the caller wanted three entries.
    // With neither param the reply is unchanged (count === entries.length).
    // failed keeps only errored requests and 4xx/5xx responses; fields projects each entry to those keys.
    'net.log': ({ limit, urlContains, fields, failed } = {}, ctx) => {
      let entries = netLog.slice();
      const byUrl = typeof urlContains === 'string' && urlContains !== '';
      const filtered = byUrl || failed === true;
      if (byUrl) entries = entries.filter((e) => String(e.url ?? '').includes(urlContains));
      if (failed === true) entries = entries.filter((e) => e.error || e.status >= 400);
      const capped = Number.isFinite(limit) && limit >= 0 && entries.length > limit;
      if (capped) entries = limit === 0 ? [] : entries.slice(-limit);
      const projected = isFieldList(fields);
      if (projected) entries = entries.map((e) => projectKeys(e, fields.map(String)));
      if (filtered || capped || projected) noteAvoided(ctx, JSON.stringify(netLog).length, JSON.stringify(entries).length);
      return filtered || capped ? { count: entries.length, total: netLog.length, entries } : { count: entries.length, entries };
    },
    'net.clear': () => {
      const cleared = netLog.length;
      netLog.length = 0;
      return { cleared };
    },
    // Arms response-body capture for fetch/XHR entries whose URL contains
    // `filter` - see captureBodyFilters above. Each call with a `filter`
    // ADDS to the armed set (watch several endpoints at once without losing
    // an earlier arm); `{off:true}` clears every armed filter. Captured
    // previews land in net.log/net.wait entries going forward AND persist
    // to the durable net_entries table (see db.mjs), so "net history" also
    // carries them after a reload.
    'net.setBodyCapture': ({ filter, off } = {}) => {
      if (off) captureBodyFilters.clear();
      else if (typeof filter === 'string' && filter.trim()) captureBodyFilters.add(filter.trim());
      return { active: captureBodyFilters.size > 0, filters: [...captureBodyFilters], limit: NET_BODY_CAPTURE_LIMIT };
    },
    // level (error|warn|uncaught|unhandledrejection) and contains filter by entry; fields projects
    // each entry (dropping "stack" is the usual saving); limit then keeps the N most recent.
    'console.log': ({ limit, level, contains, fields } = {}, ctx) => {
      let entries = consoleLog.slice();
      const levels = Array.isArray(level) ? level.map(String) : (typeof level === 'string' && level ? level.split(',').map((l) => l.trim()) : null);
      const byText = typeof contains === 'string' && contains !== '';
      const filtered = !!levels || byText;
      if (levels) entries = entries.filter((e) => levels.includes(e.level));
      if (byText) entries = entries.filter((e) => String(e.message ?? '').includes(contains));
      const capped = Number.isFinite(limit) && limit >= 0 && entries.length > limit;
      if (capped) entries = limit === 0 ? [] : entries.slice(-limit);
      const projected = isFieldList(fields);
      if (projected) entries = entries.map((e) => projectKeys(e, fields.map(String)));
      if (filtered || capped || projected) noteAvoided(ctx, JSON.stringify(consoleLog).length, JSON.stringify(entries).length);
      return filtered || capped ? { count: entries.length, total: consoleLog.length, entries } : { count: entries.length, entries };
    },
    'console.clear': () => {
      const cleared = consoleLog.length;
      consoleLog.length = 0;
      return { cleared };
    },
    // Attach-and-wait for a console entry whose message contains a
    // substring - same shape as net.wait, for the same reason: a single
    // `console log` poll called right after triggering an action can race a
    // console.error that hasn't been emitted by the app's own (often async)
    // code yet, reading as "nothing logged" even though the entry lands a
    // moment later - console.error/warn writes to `consoleLog` SYNCHRONOUSLY
    // the instant they're called, so this is never a capture-side delay,
    // only a caller-side race against WHEN the app itself logs. `graceMs`
    // (default 3000, same default as net.wait) also matches an entry that
    // was already recorded just before this call arrived, covering the
    // normal trigger-then-wait race.
    'console.wait': ({ substr, timeoutMs, graceMs }) => new Promise((resolve, reject) => {
      if (!substr) { reject(new Error('console.wait requires substr (a substring to match against console entry messages)')); return; }
      const limit = Number(timeoutMs) || 15000;
      const grace = Number(graceMs) || 3000;
      const start = Date.now();
      const cutoff = start - grace;
      const findMatch = () => consoleLog.find((e) => e.message && e.message.includes(substr) && Date.parse(e.at) >= cutoff);
      const already = findMatch();
      if (already) { resolve({ found: true, entry: already, waitedMs: 0 }); return; }
      let timer = null;
      const cleanup = () => { clearTimeout(timer); activeCleanups.delete(onDisconnect); };
      const onDisconnect = () => { cleanup(); reject(new Error('console.wait aborted: relay disconnected')); };
      activeCleanups.add(onDisconnect);
      const check = () => {
        const hit = findMatch();
        if (hit) { cleanup(); resolve({ found: true, entry: hit, waitedMs: Date.now() - start }); return; }
        if (Date.now() - start >= limit) {
          cleanup();
          reject(new Error(`console.wait timed out after ${limit}ms waiting for a console entry containing "${substr}"`));
          return;
        }
        timer = setTimeout(check, 150);
      };
      check();
    }),
    // Walks every loaded stylesheet looking for a rule whose selectorText
    // contains `selector` (plain substring, same .includes() convention as
    // console.log's own `contains`) - replaces a hand-rolled
    // `[...document.styleSheets].find(...).cssRules` walk found repeated
    // near-verbatim across a real debugging session (checking whether a CSS
    // edit actually landed in the live page after a cache-bust reload).
    // Recurses into @media/@supports nesting (CSSMediaRule/CSSSupportsRule
    // both expose their own .cssRules). A cross-origin stylesheet throws a
    // SecurityError reading .cssRules - counted in sheetsSkipped, not fatal.
    'css.hasRule': ({ selector, sheet }, ctx) => {
      if (!selector) throw new Error('css.hasRule requires a selector substring to search for');
      // Always walks every sheet (never skips one just because --sheet
      // wouldn't match it) so `allMatches` is a real unscoped baseline to
      // report avoided bytes against, same shape as idb.dump's allRows -
      // scoping this filter to sheets pre-walk would make noteAvoided's
      // "what --sheet saved" number a guess instead of a measurement.
      const allMatches = [];
      let sheetsSearched = 0;
      let sheetsSkipped = 0;
      const walk = (ruleList, sheetHref) => {
        for (const rule of ruleList) {
          if (rule.selectorText && rule.selectorText.includes(selector)) {
            allMatches.push({ selectorText: rule.selectorText, cssText: rule.cssText.slice(0, 300), sheetHref });
          }
          if (rule.cssRules) walk(rule.cssRules, sheetHref);
        }
      };
      for (const styleSheet of document.styleSheets) {
        sheetsSearched += 1;
        let rules;
        try { rules = styleSheet.cssRules; } catch { sheetsSkipped += 1; continue; }
        if (!rules) continue;
        walk(rules, styleSheet.href || null);
      }
      const scoped = typeof sheet === 'string' && sheet !== '';
      const matches = scoped ? allMatches.filter((m) => (m.sheetHref || '').includes(sheet)) : allMatches;
      const capped = matches.length > 20;
      const delivered = capped ? matches.slice(0, 20) : matches;
      const result = { found: matches.length > 0, count: matches.length, matches: delivered, sheetsSearched };
      if (sheetsSkipped) result.sheetsSkipped = sheetsSkipped;
      if (capped) result.truncated = true;
      if (scoped || capped) noteAvoided(ctx, JSON.stringify(allMatches).length, JSON.stringify(delivered).length);
      return result;
    },
    // Second-largest shape from the same eval-body audit that found css.hasRule (V42): a
    // `[...document.querySelectorAll(sel)].map(el => ({...}))`-style extraction pulling one or
    // more fields off every matched element - ~24 occurrences, higher count than css.hasRule's
    // 17 but a less uniform shape (the field list varies call to call), which is why it was built
    // second (see web-scout-roadmap.md's V44 entry). `fields` is a plain-string list: "text" ->
    // trimmed textContent, "html" -> innerHTML, anything else -> getAttribute(that name) - covers
    // the two most common extractions seen in the audit without inventing a query language. A
    // field this element doesn't have the attribute for comes back null (getAttribute's own
    // contract), not omitted - so every row has the same keys, safe to treat as a table.
    'dom.extractAll': ({ selector, fields }, ctx) => {
      if (!selector) throw new Error('dom.extractAll requires a selector');
      const fieldList = Array.isArray(fields) && fields.length ? fields : ['text'];
      const extractOne = (el) => Object.fromEntries(fieldList.map((f) => {
        if (f === 'text') return [f, (el.textContent || '').trim()];
        if (f === 'html') return [f, el.innerHTML];
        return [f, el.getAttribute(f)];
      }));
      const matched = document.querySelectorAll(selector);
      const MAX_ROWS = 50;
      const capped = matched.length > MAX_ROWS;
      const rows = [];
      const take = Math.min(matched.length, MAX_ROWS);
      for (let i = 0; i < take; i += 1) rows.push(extractOne(matched[i]));
      const result = { count: matched.length, fields: fieldList, rows };
      if (capped) {
        result.truncated = true;
        const keptBytes = JSON.stringify(rows).length;
        const estFullBytes = Math.round((keptBytes / rows.length) * matched.length);
        noteAvoided(ctx, estFullBytes, keptBytes);
      }
      return result;
    },
    // Introspection shortcut for THIS tool's own runtime state - exists to
    // shrink the manual "add a console.error, bump the importer's ?v=,
    // reload, read the log, remove the console.error, bump again" debugging
    // cycle confirmed as a real, repeated time-sink in a live session, at
    // least for the subset of questions this file's own state can already
    // answer without any app-side instrumentation at all. `window.__webscoutDebug`
    // is set unconditionally alongside this (see "Relay connection" below)
    // so it's also directly reachable from a plain `eval` for anyone who
    // prefers that over a named command. `appDebug` is a deliberately
    // OPT-IN extension point - undefined unless the app itself has set
    // `window.__appDebug` to a plain object, never required or assumed.
    'debug.state': () => ({
      wsReadyState: ws ? ws.readyState : null,
      wsReadyStateText: ws ? ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'][ws.readyState] ?? String(ws.readyState) : 'not connected',
      pendingConsoleEvents: pendingConsole.length,
      pendingNetEvents: pendingNet.length,
      consoleLogSize: consoleLog.length,
      netLogSize: netLog.length,
      reconnectDelayMs,
      appDebug: (typeof window.__appDebug === 'object' && window.__appDebug !== null) ? window.__appDebug : undefined,
    }),
    // True reload primitive - replaces re-invoking a page module's own
    // init function via `eval` as a re-render workaround. Confirmed in a
    // real session that repeated init-function re-calls stack duplicate
    // document-level event listeners (no removal/dedup guard), causing a
    // single real click to fire a handler 3-4x and write duplicate rows.
    // location.reload() re-runs the page fresh instead, so the activation
    // flag (?webscout=1 / localStorage.webscout_enabled) re-activates this
    // script and it reconnects to the relay on its own (see "Relay
    // connection" below) - no special-case needed here beyond that.
    // The reply is resolved (and so sent) before reload() fires, on the
    // next macrotask, so the caller gets a reply instead of a dropped
    // connection.
    'page.reload': () => new Promise((resolve) => {
      resolve({ reloading: true });
      setTimeout(() => location.reload(), 120);
    }),
    // Hard-reload primitive: unregisters every Service Worker and clears
    // every Cache Storage entry BEFORE reloading. `page.reload` alone
    // (plain location.reload()) is not enough on a page whose SW answers
    // fetches from its own Cache Storage (e.g. stale-while-revalidate) -
    // confirmed live: a real code fix stayed invisible across multiple
    // plain reloads until this exact unregister+clear sequence was run by
    // hand. This is that sequence, as one command. Best-effort: a page with
    // no SW/Cache Storage support (or none registered) just reloads.
    'page.hardReload': () => new Promise((resolve) => {
      resolve({ reloading: true, hard: true });
      setTimeout(async () => {
        try {
          if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map((r) => r.unregister()));
          }
          if (window.caches) {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k)));
          }
        } catch (err) {
          console.warn('[web-scout] page.hardReload cleanup failed, reloading anyway:', err);
        } finally {
          location.reload();
        }
      }, 120);
    }),
    // Fetches `path` through the PAGE's own origin/cache/SW stack (unlike a
    // plain disk read, this goes through whatever a real browser request
    // would) and hashes the bytes - pairs with the CLI's `page fresh`
    // (which hashes the same path on disk) to answer "is the code this tab
    // is actually running the code on disk" in one round trip, instead of
    // the prior back-and-forth of fetching a URL by hand and grepping the
    // response text for a marker string.
    'page.fileHash': ({ path }) => new Promise((resolve, reject) => {
      fetch(path, { cache: 'no-store' }).then(async (res) => {
        const buf = await res.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', buf);
        const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
        resolve({ path, status: res.status, byteLength: buf.byteLength, sha256 });
      }, reject);
    }),
    // Escape hatch, deliberately separate/labeled - see README non-goals.
    // Runs in an async function body so `await` works inside expr.
    //
    // Races against its own page-side timeout (default 10000ms, `timeoutMs`
    // overrides) so an UNRESOLVED PROMISE (an `await` that never settles)
    // produces a clear diagnostic reply instead of silently masquerading as
    // the relay's own generic "command timed out" with nothing pointing
    // back at eval as the cause. This does NOT and CANNOT interrupt a
    // genuine SYNCHRONOUS infinite loop (e.g. `while(true){}`) - JS is
    // single-threaded, so a tight sync loop blocks this very setTimeout
    // callback from ever running, freezing the whole tab until it finishes
    // on its own or the page is reloaded. Stated plainly rather than
    // silently: this closes the async-hang case, not the sync-loop case,
    // which has no fix available to a normal page-side script.
    eval: async ({ expr, timeoutMs }) => {
      const limit = Number(timeoutMs) || 10000;
      // Tries `expr` as a single EXPRESSION first (the common case: `1+1`,
      // `document.title`, `await fetch(...).then(r=>r.json())`). Multiple
      // ;-separated statements are not a valid expression - `(a; b)` is a
      // SyntaxError - so previously every such call failed with a bare
      // "Unexpected token ';'" and no hint, forcing a caller to hand-wrap
      // in an IIFE. Falls back to treating `expr` as a function BODY
      // instead (statements, with an explicit `return` if a value is
      // wanted) - the IIFE-wrapping the caller used to have to do by hand.
      // Only a SyntaxError triggers the fallback; a runtime error from a
      // valid expression must still surface as-is, not be masked by a
      // confusing second attempt.
      let fn;
      let exprSyntaxError = null;
      let usedStatementFallback = false;
      try {
        // eslint-disable-next-line no-new-func
        fn = new Function(`return (async () => { return (${expr}); })();`);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        exprSyntaxError = err;
      }
      if (!fn) {
        usedStatementFallback = true;
        try {
          // eslint-disable-next-line no-new-func
          fn = new Function(`return (async () => { ${expr} })();`);
        } catch (stmtErr) {
          throw new Error(`expr is valid neither as a single expression (${exprSyntaxError.message}) nor as a statement body (${stmtErr.message}). If you meant multiple statements, this fallback already handles that - the statement-body attempt's own error above is the one to fix.`);
        }
      }
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `eval did not resolve within ${limit}ms. If this expression contains an unresolved 'await' (e.g. a Promise that never settles), that is the likely cause. If instead it contains a SYNCHRONOUS infinite loop, this message will never actually arrive - the tab is frozen, not just slow; reload the page. If this call is EXPECTED to take longer (e.g. a real AI-provider round trip), pass --timeout <ms> on the CLI (or timeoutMs in the MCP tool params) - the default is only ${limit}ms and is NOT related to any server-side/provider timeout.`,
        )), limit);
      });
      let result;
      const runPromise = Promise.resolve().then(() => fn());
      runPromise.catch(() => {}); // prevent unhandledrejection if timeout wins first
      try {
        result = await Promise.race([runPromise, timeout]);
      } finally {
        clearTimeout(timer);
      }
      // The statement-body fallback runs `expr` as a function BODY, not an
      // expression - so a body with no explicit `return` legitimately
      // evaluates to `undefined`, syntactically valid, no error thrown.
      // Confirmed to cost real debugging time in practice: `var x=...;
      // x.length` silently came back `undefined` (read as "x.length is
      // undefined", i.e. a bug in the page) when the real cause was just a
      // missing `return`. Flag that specific, easy-to-misread case
      // explicitly instead of returning a bare, ambiguous `undefined`.
      if (usedStatementFallback && result === undefined && !hasTopLevelReturn(expr)) {
        return {
          result: undefined,
          __note: "expr had no explicit 'return' and was run as a statement body (see eval's fallback), so this undefined may just mean nothing was returned - not that the expression itself is undefined. Add 'return' before the value you want back.",
        };
      }
      try {
        JSON.stringify(result);
        return result;
      } catch {
        // Non-JSON-safe value (DOM element, Map/Set, circular reference,
        // BigInt, ...) - silently returning String(result) alone would
        // read as real evidence ("it's just a generic object") when the
        // actual value was discarded. Marking the substitution explicitly
        // instead so the caller knows this is NOT the real serialized
        // value.
        return {
          __unserializable: true,
          typeofResult: typeof result,
          constructorName: result?.constructor?.name ?? null,
          stringified: String(result),
        };
      }
    },
  };

  // ---------- Relay connection ----------
  // (`ws` itself is declared earlier, alongside the event-batch flushing
  // that references it by closure)

  // Directly reachable via a plain `eval` (`window.__webscoutDebug`) without
  // going through the relay round trip at all - same underlying state as
  // the `debug.state` command above, exposed both ways since a live `eval`
  // session sometimes wants it inline alongside other page inspection in
  // the same call.
  window.__webscoutDebug = { get state() { return handlers['debug.state'](); } };

  let reconnectDelayMs = 500;
  let reconnectTimer = null;
  const MAX_RECONNECT_DELAY_MS = 8000;
  const activeCleanups = new Set();

  function safeSend(socket, obj) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    let encoded;
    try {
      encoded = JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
    } catch (serErr) {
      if (obj && obj.kind === 'response' && obj.id !== undefined) {
        try { socket.send(JSON.stringify({ kind: 'response', id: obj.id, ok: false, error: `result serialization failed: ${serErr?.message || String(serErr)}` })); } catch { /* socket closed */ }
      }
      return;
    }
    try { socket.send(encoded); } catch { /* socket closed mid-command */ }
  }

  function connect() {
    reconnectTimer = null;
    const socket = new WebSocket(RELAY_URL);
    ws = socket;
    socket.addEventListener('open', () => {
      console.info('[web-scout] connected to relay at', RELAY_URL);
      reconnectDelayMs = 500;
    });
    socket.addEventListener('message', async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.kind !== 'command') return;
      const handler = handlers[msg.type];
      if (!handler) {
        safeSend(socket, { kind: 'reply', id: msg.id, ok: false, error: `unknown command: ${msg.type}` });
        return;
      }
      const epochBefore = pageEpoch;
      const ctx = { avoidedBytes: 0 };
      try {
        if (pendingCaptures.size) await Promise.allSettled([...pendingCaptures]);
        const result = await handler(msg.params || {}, ctx);
        safeSend(socket, { kind: 'reply', id: msg.id, ok: true, result, epoch: epochBefore, path: location.pathname, ...(ctx.avoidedBytes > 0 ? { avoided: ctx.avoidedBytes } : {}), ...(ctx.outlineOldBytes !== undefined ? { outlineOld: ctx.outlineOldBytes } : {}) });
      } catch (err) {
        safeSend(socket, { kind: 'reply', id: msg.id, ok: false, error: err?.message || String(err), path: location.pathname });
      }
    });
    socket.addEventListener('close', () => {
      for (const fn of [...activeCleanups]) { try { fn(); } catch { /* ignore */ } }
      activeCleanups.clear();
      if (ws === socket) scheduleReconnect();
    });
    socket.addEventListener('error', () => { try { socket.close(); } catch { /* ignore */ } });
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null) return;
    const jitter = Math.round(reconnectDelayMs * (0.85 + Math.random() * 0.3));
    reconnectTimer = setTimeout(connect, jitter);
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  }

  connect();
}());
