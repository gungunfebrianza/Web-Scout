// launchBrowser()'s session contract, against a real headless browser:
//   - evaluate() resolves to undefined when the expression throws or CDP answers with an error
//     (a poll that lands mid-navigation must simply try again), and still throws once the socket
//     is closed - a dead browser must not look like "not ready yet" forever;
//   - { mouse: true } makes the page see a mouse (hover/pointer media queries), which headless
//     Linux otherwise lacks;
//   - sleep() timers still pending when the last browser closes no longer hold the process open
//     (a 30 s stall guard raced against an evaluate kept scripts alive for 30 s after their result),
//     while a sleep started after the close still runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserSkip, launchBrowser, MOUSE_FLAGS } from './browser-harness.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const skip = browserSkip();

test('evaluate: a throwing expression resolves to undefined instead of a truthy {}', { skip }, async () => {
  const b = await launchBrowser();
  try {
    assert.equal(await b.evaluate('1 + 1'), 2);
    assert.equal(await b.evaluate('throw new Error("boom")'), undefined, 'returnByValue used to hand back the Error as {} - truthy');
    assert.equal(await b.evaluate('document.documentElement.nope.deeper'), undefined);
    assert.equal(await b.evaluate('Promise.reject(new Error("async boom"))'), undefined);
  } finally {
    await b.close();
  }
});

test('evaluate: a CDP error answer (context destroyed by a navigation) resolves to undefined', { skip }, async () => {
  const b = await launchBrowser();
  try {
    const pending = b.evaluate('new Promise(() => {})'); // only a navigation can end it
    await b.navigate('data:text/html,<title>second</title><p>2</p>');
    assert.equal(await pending, undefined);
    let title;
    for (let i = 0; i < 50 && title !== 'second'; i += 1) {
      title = await b.evaluate('document.title');
      if (title !== 'second') await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(title, 'second', 'the session keeps working after the CDP error');
  } finally {
    await b.close();
  }
});

test('evaluate: still throws once the socket is closed', { skip }, async () => {
  const b = await launchBrowser();
  await b.close();
  await assert.rejects(b.evaluate('1'), /CDP websocket/);
});

test('launchBrowser({ mouse: true }): the page sees a fine pointer that can hover', { skip }, async () => {
  assert.ok(Array.isArray(MOUSE_FLAGS) && MOUSE_FLAGS.length > 0);
  const b = await launchBrowser(undefined, { mouse: true });
  try {
    assert.equal(await b.evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches"), true);
    assert.equal(await b.evaluate("matchMedia('(any-hover: hover)').matches"), true);
  } finally {
    await b.close();
  }
});

test('sleep: a timer pending when the last browser closes does not keep the process alive; a later sleep still runs', { skip }, async () => {
  const harness = pathToFileURL(path.join(dir, 'browser-harness.mjs')).href;
  const src = `
    import { launchBrowser, sleep } from ${JSON.stringify(harness)};
    const b = await launchBrowser();
    const guard = sleep(60000); // a stall guard nobody cancels
    await Promise.race([b.evaluate('1'), guard]);
    await b.close();
    console.log('closed');
    await sleep(200); // started after the close: must still run
    console.log('after');`;
  const startedAt = Date.now();
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((resolve) => {
    const kill = setTimeout(() => child.kill('SIGKILL'), 45000);
    child.once('exit', (c) => { clearTimeout(kill); resolve(c); });
  });
  const ms = Date.now() - startedAt;
  assert.equal(code, 0, err);
  assert.match(out, /closed\nafter/);
  assert.ok(ms < 40000, `the process lingered ${ms} ms on the uncancelled 60 s sleep`);
});
