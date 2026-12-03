// While the extension updates itself, no task starts.
//
// The update replaces the files of the extension and reloads it. A task that
// starts in that moment would be ended in the middle of it, so the worker
// refuses every task while the update runs, in every panel.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const EXTENSION_ID = 'update-gate-extension';
const PANEL_URL = `chrome-extension://${EXTENSION_ID}/src/sidepanel/index.html`;
const SESSION_ID = 'session-1';

const listeners = new Map();
const records = {
  sessions: [{ id: SESSION_ID, title: 'Chat', titled: true, createdAt: 1, updatedAt: 1, groupId: -1 }],
  [`session:${SESSION_ID}`]: { transcript: [], log: null, groupId: -1, notebook: null, pending: [], project: null, continuation: null },
  settings: {},
};

function event(name) {
  return {
    addListener(fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    removeListener(fn) {
      const all = listeners.get(name) ?? [];
      const at = all.indexOf(fn);
      if (at >= 0) all.splice(at, 1);
    },
  };
}

// The native host that waits: the update stays in progress until the test
// says that it is over.
const nativeListeners = [];
const nativePort = {
  posted: [],
  postMessage(value) { this.posted.push(value); },
  disconnect() {},
  onMessage: { addListener(fn) { nativeListeners.push(fn); } },
  onDisconnect: { addListener() {} },
};

globalThis.chrome = {
  runtime: {
    id: EXTENSION_ID,
    getURL: (path) => `chrome-extension://${EXTENSION_ID}/${path}`,
    getManifest: () => ({ version: '1.0.0' }),
    getPlatformInfo: async () => ({ os: 'win', arch: 'x86-64' }),
    onInstalled: event('runtime.onInstalled'),
    onStartup: event('runtime.onStartup'),
    onConnect: event('runtime.onConnect'),
    onMessage: event('runtime.onMessage'),
    sendMessage: async () => {},
    connectNative: () => nativePort,
    reload: () => {},
  },
  tabs: {
    onRemoved: event('tabs.onRemoved'),
    onCreated: event('tabs.onCreated'),
    get: async () => ({ id: 42 }),
    query: async () => [],
  },
  sidePanel: { setOptions: async () => {}, setPanelBehavior: async () => {}, open: async () => {} },
  action: { onClicked: event('action.onClicked') },
  debugger: { onDetach: event('debugger.onDetach'), detach: async () => {} },
  storage: {
    onChanged: event('storage.onChanged'),
    local: {
      get: async (keys) => {
        const wanted = [].concat(keys);
        return Object.fromEntries(wanted.filter((key) => key in records).map((key) => [key, structuredClone(records[key])]));
      },
      set: async (changes) => { Object.assign(records, structuredClone(changes)); },
      remove: async (key) => { delete records[key]; },
      setAccessLevel: async () => {},
    },
    session: { get: async () => ({}), set: async () => {} },
  },
  permissions: { onAdded: event('permissions.onAdded') },
  alarms: { create: () => {}, get: async () => null, onAlarm: event('alarms.onAlarm') },
  declarativeNetRequest: { updateDynamicRules: async () => {} },
  windows: { getLastFocused: async () => ({ id: 1 }) },
  i18n: { getUILanguage: () => 'en-US' },
};

await import('../src/background/service-worker.js');

const onConnect = listeners.get('runtime.onConnect')[0];
const onMessage = listeners.get('runtime.onMessage')[0];

function fakePort() {
  const port = {
    name: `panel:${SESSION_ID}`,
    sender: { id: EXTENSION_ID, url: PANEL_URL },
    posted: [],
    messageListeners: [],
    disconnectListeners: [],
    disconnected: false,
    postMessage(message) { this.posted.push(message); },
    disconnect() { this.disconnected = true; },
    onMessage: {
      addListener(fn) { port.messageListeners.push(fn); },
      removeListener(fn) {
        const at = port.messageListeners.indexOf(fn);
        if (at >= 0) port.messageListeners.splice(at, 1);
      },
    },
    onDisconnect: {
      addListener(fn) { port.disconnectListeners.push(fn); },
      removeListener(fn) {
        const at = port.disconnectListeners.indexOf(fn);
        if (at >= 0) port.disconnectListeners.splice(at, 1);
      },
    },
  };
  return port;
}

function request(message, sender = { id: EXTENSION_ID, url: PANEL_URL }) {
  return new Promise((resolve, reject) => {
    let answered = false;
    const sync = onMessage(message, sender, (response) => { answered = true; resolve(response); });
    if (sync !== true) reject(new Error(`onMessage returned ${sync}`));
    if (!answered) setTimeout(() => reject(new Error('no answer')), 1000).unref?.();
  });
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('no task starts while the extension updates itself', async () => {
  const port = fakePort();
  onConnect(port);
  await flush();

  // The update starts and waits for the host that never answers.
  const installing = request({ type: 'update-install', version: '1.1.0' });
  await flush();
  assert.equal(nativePort.posted.at(-1)?.type, 'update-install', 'the host was asked to install the release');

  // A task of this panel is refused.
  for (const hold of [...port.messageListeners]) hold({ type: 'run', text: 'a task during the update' });
  await flush();
  const refusal = port.posted.filter((message) => message.type === 'error');
  assert.ok(refusal.some((message) => /updating/i.test(message.message)), 'the task was refused');
  assert.equal(port.posted.some((message) => message.type === 'user'), false, 'the task never began');

  // The update is still running: the request has no answer yet.
  let answered = false;
  installing.then(() => { answered = true; });
  await flush();
  assert.equal(answered, false);

  // The test is over: the host refuses, and the update ends.
  for (const listener of nativeListeners) listener({ error: 'The test is over.', code: 'install-failed' });
  const answer = await installing;
  assert.equal(answer.ok, false);
});

test('the update is refused for a sender that is not the panel of this extension', async () => {
  const answer = await new Promise((resolve) => {
    const sync = onMessage({ type: 'update-install', version: '1.1.0' }, { id: EXTENSION_ID, url: 'https://example.test/page' }, resolve);
    assert.equal(sync, true);
  });
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'untrusted sender');
});

test('the gate of the tasks is only for the panel of this extension', async () => {
  const refused = await request({ type: 'update-begin' }, { id: EXTENSION_ID, url: 'https://example.test/page' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'untrusted sender');

  const taken = await request({ type: 'update-begin' });
  assert.equal(taken.ok, true, 'the panel may take the gate');
  assert.equal(typeof taken.result.token, 'string');

  // The gate belongs to the panel that took it.
  const other = await request({ type: 'update-end', token: 'x'.repeat(16) });
  assert.equal(other.ok, false, 'another panel may not give the gate back');

  // And it may not be taken twice.
  const second = await request({ type: 'update-begin' });
  assert.equal(second.ok, false, 'the gate is held');
  assert.equal(second.code, 'busy');

  const given = await request({ type: 'update-end', token: taken.result.token });
  assert.equal(given.ok, true, 'the owner may give the gate back');
  const again = await request({ type: 'update-begin' });
  assert.equal(again.ok, true, 'the gate is free again');
  await request({ type: 'update-end', token: again.result.token });
});

test('a task starts when no update is running', async () => {
  const port = fakePort();
  onConnect(port);
  await flush();
  for (const hold of [...port.messageListeners]) hold({ type: 'run', text: 'a task with no update' });
  await flush();
  assert.equal(port.posted.some((message) => message.type === 'user'), true, 'the task began');
  assert.equal(port.posted.some((message) => message.type === 'error' && /updating/i.test(message.message)), false, 'nothing refused it');
});
