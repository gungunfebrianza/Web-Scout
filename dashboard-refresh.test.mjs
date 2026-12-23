// The dashboard's refresh helpers, cut out of dashboard.html and run in a vm: overlapping refreshes,
// late responses for a session the viewer left, idle re-renders, and keyed row updates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function source(start) {
  const from = html.indexOf(start);
  assert.ok(from !== -1, `not found in dashboard.html: ${start}`);
  return html.slice(from, html.indexOf('\n}\n', from) + 3);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function load(starts, globals = {}) {
  const ctx = vm.createContext({ setTimeout, clearTimeout, Date, JSON, Math, Map, Symbol, ...globals });
  vm.runInContext(starts.join('\n'), ctx);
  return ctx;
}

test('debounce never overlaps an async refresh with itself and runs once more for calls made meanwhile', async () => {
  let active = 0, peak = 0, runs = 0;
  const { debounce } = load([source('function debounce(fn, ms)')]);
  const fire = debounce(async () => { peak = Math.max(peak, ++active); runs += 1; await sleep(60); active -= 1; }, 5);
  fire(); await sleep(20); fire(); await sleep(10); fire();
  await sleep(200);
  assert.equal(peak, 1);
  assert.equal(runs, 2);
});

test('sessionFetch drops rows for a session the viewer left, and an answer older than one already applied', async () => {
  const pending = [];
  const ctx = load([
    'var currentSessionId = 1;',
    "const STALE = Symbol('stale');\nconst fetchStarted = {}, fetchApplied = {};",
    source('async function sessionFetch(key, request)'),
    'globalThis.STALE = STALE;',
  ]);
  const request = () => new Promise((resolve) => pending.push(resolve));
  const left = ctx.sessionFetch('net', request);
  ctx.currentSessionId = 2;
  pending.shift()(['session 1 rows']);
  assert.equal(await left, ctx.STALE);
  const older = ctx.sessionFetch('net', request);
  const newer = ctx.sessionFetch('net', request);
  pending[1](['new']);
  assert.deepEqual(await newer, ['new']);
  pending[0](['old']);
  assert.equal(await older, ctx.STALE);
});

test('payloadChanged is false for an identical payload', () => {
  const ctx = load(['const renderedSig = new Map();', source('function payloadChanged(key, value)')]);
  assert.equal(ctx.payloadChanged('a', { n: 1 }), true);
  assert.equal(ctx.payloadChanged('a', { n: 1 }), false);
  assert.equal(ctx.payloadChanged('a', { n: 2 }), true);
});

// Just enough of a tbody for patchRows.
function fakeDom() {
  let created = 0;
  const body = {
    children: [],
    get firstElementChild() { return this.children[0] ?? null; },
    insertBefore(node, ref) {
      const at = this.children.indexOf(node);
      if (at !== -1) this.children.splice(at, 1);
      this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, node);
    },
  };
  const row = (markup) => {
    created += 1;
    return {
      markup,
      get nextElementSibling() { return body.children[body.children.indexOf(this) + 1] ?? null; },
      remove() { body.children.splice(body.children.indexOf(this), 1); },
    };
  };
  const document = { createElement: () => ({ set innerHTML(v) { this.content = { firstElementChild: row(v) }; } }) };
  return { body, document, row, created: () => created };
}

test('patchRows keeps unchanged row nodes, adds only new ones, and clears the loading skeleton', () => {
  const dom = fakeDom();
  dom.body.children.push(dom.row('skeleton'));
  const { patchRows } = load([source('function patchRows(body, items)')], { document: dom.document });
  const items = (ids) => ids.map((id) => ({ key: id, html: `<tr>${id}</tr>` }));
  const shown = () => dom.body.children.map((tr) => tr.rowKey);
  patchRows(dom.body, items([2, 1]));
  assert.deepEqual(shown(), [2, 1]);
  const kept = dom.body.children[0];
  const before = dom.created();
  patchRows(dom.body, items([3, 2]));
  assert.deepEqual(shown(), [3, 2]);
  assert.equal(dom.body.children[1], kept);
  assert.equal(dom.created(), before + 1);
});
