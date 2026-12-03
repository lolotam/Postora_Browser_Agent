// The permissions of the manifest and the APIs the extension uses.
//
// Chrome only gives an extension the API it asked for: `chrome.alarms` does
// not exist without the `alarms` permission, and a worker that uses it
// anyway dies at start. Every API that the sources use and that needs a
// permission is checked here, so a missing one is a test that fails and not
// a worker that never starts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('..', import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', root), 'utf8'));
const permissions = new Set(manifest.permissions ?? []);
const optional = new Set(manifest.optional_permissions ?? []);

// The APIs of Chrome that are only there with a permission, and the
// permission each of them needs.
const NEEDS_PERMISSION = {
  alarms: 'alarms',
  bookmarks: 'bookmarks',
  browsingData: 'browsingData',
  clipboardRead: 'clipboardRead',
  clipboardWrite: 'clipboardWrite',
  desktopCapture: 'desktopCapture',
  downloads: 'downloads',
  downloadsOpen: 'downloadsOpen',
  history: 'history',
  management: 'management',
  nativeMessaging: 'nativeMessaging',
  notifications: 'notifications',
  privacy: 'privacy',
  sessions: 'sessions',
  tabCapture: 'tabCapture',
  tabs: 'tabs',
  topSites: 'topSites',
  webNavigation: 'webNavigation',
};

/** Every source file of the extension. */
function sourceFiles(directory) {
  const found = [];
  for (const entry of fs.readdirSync(new URL(directory, root), { withFileTypes: true })) {
    if (entry.isDirectory()) found.push(...sourceFiles(path.posix.join(directory, entry.name)));
    else if (/\.(js|mjs)$/.test(entry.name)) found.push(directory + '/' + entry.name);
  }
  return found;
}

const sources = [...sourceFiles('src'), ...sourceFiles('native')]
  .map((name) => ({ name, text: fs.readFileSync(new URL(name, root), 'utf8') }));

test('the release check may wake the worker: the alarms permission is there', () => {
  assert.ok(permissions.has('alarms'), 'chrome.alarms does not exist without this permission');
});

test('every API the sources use that needs a permission is asked for', () => {
  const used = new Set();
  for (const { name, text } of sources) {
    for (const match of text.matchAll(/\bchrome\.([A-Za-z]+)\b/g)) {
      if (NEEDS_PERMISSION[match[1]]) used.add(match[1]);
    }
  }
  assert.ok(used.size > 0, 'the sources use no API that needs a permission');
  for (const api of used) {
    const permission = NEEDS_PERMISSION[api];
    assert.ok(permissions.has(permission) || optional.has(permission), `the manifest does not ask for ${permission}, which chrome.${api} needs`);
  }
});

test('the store build keeps the alarms permission and drops the native messaging', async () => {
  const { storeManifest } = await import('../scripts/package.mjs');
  const out = storeManifest(manifest);
  assert.ok(out.permissions.includes('alarms'));
  assert.equal(out.permissions.includes('nativeMessaging'), false);
});

test('the worker may start without the alarms API', async () => {
  // A browser that does not give the API must not stop the worker: the
  // release check waits for the next panel instead.
  const { ensureAlarm } = await import('../src/background/update-service.js');
  assert.equal(await ensureAlarm({ alarms: undefined }), false);
  assert.equal(await ensureAlarm({ alarms: {} }), false);
});
