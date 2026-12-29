import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = name => readFile(new URL(`../extension/${name}`, import.meta.url), 'utf8');

// These are the wiring bugs that passed every unit test because the browser glue is not a module:
// missing background helpers, a handler nested inside another handler, and a setting left outside
// its dialog. Keeping them as assertions stops the same breakage from coming back unnoticed.
test('background defines every helper its message handlers call', async () => {
  const source = await read('background.js');
  for (const name of ['schedules', 'saveSchedules', 'ensureAlarm', 'groupTab', 'runDueSchedules']) {
    assert.match(source, new RegExp(`(async )?function ${name}\\(`), `${name} is called but not defined`);
  }
  assert.match(source, /chrome\.alarms\??\.onAlarm\??\.addListener/);
  assert.match(source, /chrome\.contextMenus\??\.onClicked\??\.addListener/);
  assert.match(source, /chrome\.commands\??\.onCommand\??\.addListener/);
});

test('actOnTab seeds the page fingerprint it reads back for the receipt', async () => {
  const source = await read('background.js');
  const start = source.indexOf('async function actOnTab');
  const body = source.slice(start, source.indexOf('let bridgeSocket', start));
  assert.match(body, /const beforeState = await watched\(fresh\.id\);/);
  assert.ok(body.indexOf('const beforeState = await watched(fresh.id);') < body.indexOf('beforeState?.live'), 'beforeState must be declared before it is read');
});

test('the panel sends the tab-group action the background handles', async () => {
  const panel = await read('panel.js');
  assert.match(panel, /send\('group-tab'/);
  assert.doesNotMatch(panel, /send\('group'/);
});

test('preview mode has its own handler, is saved and loads with the other settings', async () => {
  const panel = await read('panel.js');
  assert.doesNotMatch(panel, /\$\('stay-toggle'\)\.addEventListener\('change', async \(\) => \{\s*\$\('shadow-toggle'\)/);
  assert.match(panel, /\$\('shadow-toggle'\)\.addEventListener\('change'/);
  assert.match(panel, /chrome\.storage\.local\.get\(\[[^\]]*'shadow'/);
});

test('the preview checkbox lives inside the Settings dialog form', async () => {
  const html = await read('panel.html');
  const start = html.indexOf('id="settings-dialog"');
  const end = html.indexOf('</dialog>', start);
  const dialog = html.slice(start, end);
  assert.match(dialog, /id="shadow-toggle"/);
  assert.ok(dialog.lastIndexOf('id="shadow-toggle"') < dialog.lastIndexOf('</form>'));
  const after = html.slice(end + '</dialog>'.length, html.indexOf('<dialog', end + 1));
  assert.doesNotMatch(after, /shadow-toggle/);
});

test('tab audio capture guards against stop arriving while permission is pending', async () => {
  const source = await read('offscreen.js');
  assert.match(source, /const token = \+\+startToken;/);
  assert.match(source, /token !== startToken/);
});

test('the panel stops a run on a final provider failure instead of repeating the same round', async () => {
  const panel = await read('panel.js');
  assert.match(panel, /error\.code === 'NO_PROVIDER' \|\| \(res\.status < 500 && res\.status !== 429\)/, 'api must not retry a NO_PROVIDER or 4xx answer');
  assert.match(panel, /if \(e\.code === 'NO_PROVIDER' \|\| e\.code === 'RATE_LIMIT' \|\|/, 'safeNext must stop the run instead of asking for a fresh look');
  assert.doesNotMatch(panel, /if \(\/failed \\\(4\/\.test\(e\.message\)/, 'the old 4xx message guess must be gone');
});
