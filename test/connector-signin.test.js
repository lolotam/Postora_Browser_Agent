// The sign-in of a connector, through the messages of the worker.
//
// The worker owns the sign-in: the panel asks it to sign a connector in, and
// the worker asks the user through the port of the panel. The flow runs
// against a fake sign-in server on the computer itself, so no test here
// reaches the internet.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const EXTENSION_ID = 'connector-signin-extension';
const PANEL_URL = `chrome-extension://${EXTENSION_ID}/src/sidepanel/index.html`;

const listeners = new Map();
const records = { settings: {}, sessions: [] };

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

globalThis.chrome = {
  runtime: {
    id: EXTENSION_ID,
    getURL: (path) => `chrome-extension://${EXTENSION_ID}/${path}`,
    getManifest: () => ({ version: '0.0.0' }),
    getPlatformInfo: async () => ({ os: 'win', arch: 'x86-64' }),
    onInstalled: event('runtime.onInstalled'),
    onStartup: event('runtime.onStartup'),
    onConnect: event('runtime.onConnect'),
    onMessage: event('runtime.onMessage'),
    sendMessage: async () => {},
  },
  tabs: {
    onRemoved: event('tabs.onRemoved'),
    onCreated: event('tabs.onCreated'),
    get: async () => ({ id: 7 }),
    query: async () => [],
  },
  sidePanel: { setOptions: async () => {}, setPanelBehavior: async () => {}, open: async () => {} },
  action: { onClicked: event('action.onClicked') },
  debugger: { onDetach: event('debuger.onDetach'), detach: async () => {} },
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

const { setSharedAuthHandlers } = await import('../src/connectors/auth.js');
await import('../src/background/service-worker.js');
const { startFakeOAuthServer } = await import('./helpers/fake-oauth-server.js');

const onConnect = listeners.get('runtime.onConnect')[0];
const onMessage = listeners.get('runtime.onMessage')[0];

/** The panel of the extension. */
function panelSender() {
  return { id: EXTENSION_ID, url: PANEL_URL };
}

/** A request of the panel to the worker. */
function request(message, sender = panelSender()) {
  return new Promise((resolve, reject) => {
    let answered = false;
    const sync = onMessage(message, sender, (response) => { answered = true; resolve(response); });
    if (sync !== true) reject(new Error(`onMessage returned ${sync}`));
    if (!answered) setTimeout(() => reject(new Error('no answer')), 5000).unref?.();
  });
}

/**
 * The port of the questions, as the panel has it.
 *
 * Every question is answered at once, the way a user who says yes would.
 */
function fakePort({ name = 'connectors:session-1', sender = panelSender(), answer = true } = {}) {
  const port = {
    name,
    sender,
    posted: [],
    questions: [],
    messageListeners: [],
    disconnectListeners: [],
    disconnected: false,
    postMessage(message) {
      this.posted.push(message);
      if (message?.type === 'connectors-confirm') {
        this.questions.push(message);
        // The user answers the question right away.
        for (const fn of [...this.messageListeners]) fn({ type: 'connectors-confirm-answer', id: message.id, allowed: answer });
      }
    },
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
  /** The panel closed its port. */
  port.closed = () => { for (const fn of [...port.disconnectListeners]) fn(); };
  return port;
}

/** The ports the tests opened, closed again before the next test. */
const openPorts = [];
function openPort(options = {}) {
  const port = fakePort(options);
  openPorts.push(port);
  onConnect(port);
  return port;
}

/** The servers of the tests, closed when the run is over. */
const servers = [];
test.after(async () => {
  for (const server of servers) await server.close();
});

async function fakeServer(options = {}) {
  const server = await startFakeOAuthServer(options);
  servers.push(server);
  return server;
}

/** A connector that signs in with its server. */
async function addOauthConnector(server, over = {}) {
  const answer = await request({
    type: 'connectors-add',
    connector: { name: 'Fake', address: server.url, authType: 'oauth', confirmed: true, ...over },
  });
  assert.equal(answer.ok, true, answer.error ?? '');
  return answer.result.connectors[0].id;
}

beforeEach(async () => {
  // The panel of the previous test is gone: nobody may answer a question now.
  for (const port of openPorts.splice(0)) port.closed();
  for (const key of Object.keys(records)) {
    if (key === 'settings' || key === 'sessions') continue;
    delete records[key];
  }
  // The window of the sign-in is the fake server: it answers with the address
  // the extension is given back to.
  setSharedAuthHandlers({
    launchWebAuthFlow: async ({ url }) => {
      const response = await fetch(url);
      const body = await response.json();
      return body.url;
    },
    getRedirectUrl: (path) => `https://extension.test/${path}`,
  });
});

test('the sign-in of a connector goes through the messages of the worker', async () => {
  const server = await fakeServer();
  const id = await addOauthConnector(server);
  const port = openPort();

  const answer = await request({ type: 'connectors-signin', id });

  assert.equal(answer.ok, true, answer.error ?? '');
  const connector = answer.result.connectors.find((one) => one.id === id);
  assert.equal(connector.auth.signedIn, true, 'the page is told that the connector is signed in');
  assert.equal(connector.auth.needsSignIn, false);
  assert.equal(connector.auth.issuerHost, `127.0.0.1:${server.port}`, 'the page knows who it is with');
  assert.equal(server.state.authorizations.length, 1, 'the user was sent to the sign-in server');
  assert.equal(server.state.tokens.length, 1, 'the code was exchanged for tokens');
});

test('the token of a sign-in is in no answer of the worker', async () => {
  const server = await fakeServer();
  const id = await addOauthConnector(server);
  const port = openPort();

  const answer = await request({ type: 'connectors-signin', id });

  const token = server.state.issued[0].access;
  assert.ok(token, 'the sign-in gave a token');
  assert.equal(JSON.stringify(answer.result).includes(token), false, 'the token is nowhere in the answer');
  const list = await request({ type: 'connectors-list' });
  assert.equal(JSON.stringify(list.result).includes(token), false, 'the token is nowhere in the list');
  const connector = list.result.connectors.find((one) => one.id === id);
  assert.equal(connector.auth.signedIn, true);
  assert.equal(connector.auth.clientId, 'client_of_the_test', 'the client id is not a secret');
});

test('the worker asks the user about the address of a private network', async () => {
  const server = await fakeServer();
  const id = await addOauthConnector(server);
  const port = openPort();

  await request({ type: 'connectors-signin', id });

  assert.ok(port.questions.length >= 1, 'the user was asked something');
  const question = port.questions[0];
  assert.equal(question.kind, 'private-address');
  assert.ok(question.url.includes('127.0.0.1'), 'the question names the address');
  assert.ok(question.reason, 'the question says why the address is needed');
});

test('an address of a private network is refused when nobody answers', async () => {
  const server = await fakeServer();
  const id = await addOauthConnector(server);

  // No panel is there to answer: the question cannot be asked.
  const answer = await request({ type: 'connectors-signin', id });

  assert.equal(answer.ok, false, 'the sign-in was refused');
  assert.equal(server.state.authorizations.length, 0, 'the user was never sent to the sign-in server');
});

test('a sign-out leaves no token behind', async () => {
  const server = await fakeServer();
  const id = await addOauthConnector(server);
  const port = openPort();
  await request({ type: 'connectors-signin', id });

  const answer = await request({ type: 'connectors-signout', id });

  assert.equal(answer.ok, true, answer.error ?? '');
  const connector = answer.result.connectors.find((one) => one.id === id);
  assert.equal(connector.auth.signedIn, false, 'the page is told that the sign-in is over');
  assert.equal(connector.auth.needsSignIn, true);
  const record = records[`connectorAuth.${id}`];
  assert.equal(record.tokens, null, 'the record of the sign-in has no token');
});

test('the client id of the user is used, and a very long one is refused', async () => {
  // The server registers no client, so the sign-in needs the client id the
  // user typed.
  const server = await fakeServer({ registration: false });
  const id = await addOauthConnector(server);
  openPort();

  const refused = await request({ type: 'connectors-signin', id });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'client-id-needed', 'the page says the client id is needed');

  const answer = await request({ type: 'connectors-signin', id, clientId: 'client_of_the_user' });
  assert.equal(answer.ok, true, answer.error ?? '');
  assert.equal(server.state.authorizations[0].client_id, 'client_of_the_user');

  const tooLong = await request({ type: 'connectors-signin', id, clientId: 'x'.repeat(300) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'client-id-too-long');
});

test('a connector that does not sign in with a server is refused', async () => {  const server = await fakeServer();
  const added = await request({
    type: 'connectors-add',
    connector: { name: 'Plain', address: server.url, authType: 'bearer', token: 'the-secret-key', confirmed: true },
  });
  const id = added.result.connectors.find((one) => one.name === 'Plain').id;

  const answer = await request({ type: 'connectors-signin', id });

  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'not-oauth');
});

test('a sign-in from a page is refused', async () => {
  const server = await fakeServer();
  const id = await addOauthConnector(server);

  const answer = await request({ type: 'connectors-signin', id }, { id: EXTENSION_ID, tab: { id: 3 }, url: 'https://example.test/page' });

  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'untrusted sender');
});
