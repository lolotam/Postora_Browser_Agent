// The connectors of the worker: the list the Settings page shows, the changes
// it makes, and the tests it runs.
//
// The worker owns the keys, the connections and the approvals. The page never
// gets a key back, a name is used once, and the approval of a list of the
// tools is one step: the review id and the list the user saw are checked
// again while the store lock is held.

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Minimal chrome.storage stand-in, the one the other storage tests use.
const local = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => Object.fromEntries([].concat(keys).filter((key) => key in local).map((key) => [key, structuredClone(local[key])])),
      set: async (obj) => Object.assign(local, structuredClone(obj)),
      remove: async (key) => { delete local[key]; },
    },
  },
};

const { addConnector, readConnectors, setConnectorEnabled, updateConnector } = await import('../src/connectors/store.js');
const { createConnectorRegistry } = await import('../src/connectors/registry.js');
const { createConnectorService } = await import('../src/background/connectors.js');
const { createAuthProvider } = await import('../src/connectors/auth.js');
const { startFakeMcpServer } = await import('./helpers/fake-mcp-server.js');
const { startFakeOAuthServer } = await import('./helpers/fake-oauth-server.js');

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});

// The registries hold a session of a server; they are closed when the tests
// are over, so the run does not wait for a stream that stays open.
const registries = [];
after(async () => {
  for (const registry of registries) await registry.close();
});

/** A registry of the test, closed when the run is over. */
function newRegistry(options = {}) {
  const registry = createConnectorRegistry(options);
  registries.push(registry);
  return registry;
}

/** A service of the test, with a registry of its own. */
function newService(options = {}) {
  return createConnectorService({ registry: newRegistry(options) });
}

/** A connector that points at a server and is switched on. */
async function activeConnector(server, over = {}) {
  const { revision, item } = await addConnector({
    name: 'Acme',
    kind: 'remote',
    remote: { url: server.url },
    ...over,
  });
  const switched = await setConnectorEnabled(item.id, true, { revision });
  return switched.item;
}

test('a connector that signs in with OAuth lists its tools through a service that made its own registry', async () => {
  const server = await startFakeOAuthServer();
  try {
    const provider = createAuthProvider({
      fetch: globalThis.fetch,
      launchWebAuthFlow: async ({ url }) => (await (await fetch(url)).json()).url,
      getRedirectUrl: (path) => `https://extension.test/${path}`,
      confirm: async () => true,
    });
    const { revision, item } = await addConnector({
      name: 'Acme',
      kind: 'remote',
      remote: { url: server.url },
      auth: { type: 'oauth' },
    });
    await setConnectorEnabled(item.id, true, { revision });
    const stored = (await readConnectors()).items.find((one) => one.id === item.id);
    // No registry is handed over: the service makes its own, and that one has
    // to know the sign-in of the connectors.
    const service = createConnectorService({ authProvider: provider });
    await provider.signIn(stored);

    const answer = await service.test(stored.id);

    assert.equal(answer.connector.status, 'review', 'the list of the server is shown for approval');
    assert.ok((answer.connector.tools ?? []).length > 0, 'the tools of the server are listed');
  } finally {
    await server.close();
  }
});

test('the list of the page never holds a key', async () => {  const service = newService();
  const answer = await service.add({
    name: 'Acme',
    address: 'https://acme.test/mcp',
    authType: 'bearer',
    token: 'the-secret-key',
  });

  assert.equal(answer.connectors.length, 1);
  assert.equal(answer.connectors[0].hasKey, true, 'the page is told that there is a key');
  assert.equal(JSON.stringify(answer).includes('the-secret-key'), false, 'the key is nowhere in the answer');
});

test('an address that is not protected is used only when the user says so', async () => {
  const service = newService();
  await assert.rejects(
    () => service.add({ name: 'Acme', address: 'http://127.0.0.1:8080/mcp' }),
    (error) => error.code === 'confirm-address',
  );
  const answer = await service.add({ name: 'Acme', address: 'http://127.0.0.1:8080/mcp', confirmed: true });
  assert.equal(answer.connectors.length, 1);
});

test('the address of a connector is shown without its query', async () => {
  const service = newService();
  await service.add({ name: 'Acme', address: 'https://acme.test/mcp?key=secret' });
  const answer = await service.list();
  assert.equal(answer.connectors[0].address, 'https://acme.test/mcp');
  assert.equal(JSON.stringify(answer).includes('secret'), false, 'a secret in the query is not shown');
});

test('an address the user called a secret shows its origin only', async () => {
  const service = newService();
  await service.add({ name: 'Acme', address: 'https://acme.test/secret-path', secretAddress: true });
  const answer = await service.list();
  assert.equal(answer.connectors[0].address, 'https://acme.test');
  assert.equal(answer.connectors[0].addressSecret, true);
});

test('a name another connector has is refused, without case', async () => {
  const service = newService();
  await service.add({ name: 'Acme', address: 'https://acme.test/mcp' });
  await assert.rejects(
    () => service.add({ name: 'acme', address: 'https://other.test/mcp' }),
    /Another connector has this name/,
  );
});

test('the switch of a connector is written with the revision that was read', async () => {
  const service = newService();
  const { connectors } = await service.add({ name: 'Acme', address: 'https://acme.test/mcp' });
  const id = connectors[0].id;
  const list = await service.list();

  const answer = await service.update(id, { enabled: true, revision: list.revision });
  assert.equal(answer.connectors[0].enabled, true);

  // An old revision may not switch it again.
  await assert.rejects(
    () => service.update(id, { enabled: false, revision: list.revision }),
    /changed; read it again/,
  );
});

test('the "ask before every call" choice is written where the registry reads it', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const list = await service.list();
    await service.update(id, { askEveryCall: true, revision: list.revision });

    // The registry reads the flag from the stored row itself.
    const flags = await service.registry.readFlags();
    assert.equal(flags[id], true);

    const registry = newRegistry();
    await registry.refresh({});
    assert.equal(registry.state().connectors[0].askEveryCall, true);
  } finally {
    await server.close();
  }
});

test('the review of a list comes with an id that covers the hint of the server', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;

    const first = await service.review(id);
    assert.ok(first.reviewId, 'the page has a review id');
    assert.equal(first.connector.tools.length, 2);
    assert.equal(first.connector.tools[0].chosen, false, 'no tool of a list that was never approved has a choice');

    // The server now says another thing about the same tool.
    server.config.tools = [
      { ...server.config.tools[0], annotations: { readOnlyHint: true } },
      server.config.tools[1],
    ];
    await service.test(id);
    const second = await service.review(id);
    assert.notEqual(second.reviewId, first.reviewId, 'the review id covers the hint the page shows');
    assert.equal(second.connector.tools[0].hint, true, 'the hint is a suggestion the page shows');
    assert.equal(second.connector.tools[0].chosen, false, 'the hint alone never marks a tool');
  } finally {
    await server.close();
  }
});

test('the approval of a list is refused when the list changed in the meantime', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);

    // Another panel tested the connection: the server shows another list.
    server.config.tools = [...server.config.tools, { name: 'third', description: 'A new tool.', inputSchema: { type: 'object', properties: {} } }];
    await service.test(id);

    await assert.rejects(
      () => service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } }),
      (error) => error.code === 'list-changed',
    );

    // The pin of the connector is still empty: nothing was approved.
    const { items } = await readConnectors();
    assert.equal(items[0].pinned.fingerprint, '');
  } finally {
    await server.close();
  }
});

test('a review id is used once', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);

    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } });
    await assert.rejects(
      () => service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } }),
      (error) => error.code === 'already-approved',
    );
  } finally {
    await server.close();
  }
});

test('the approval writes the pin and the choices of the tools together', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);

    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } });

    const { items } = await readConnectors();
    const pinned = items[0].pinned;
    assert.ok(pinned.fingerprint, 'the list is pinned');
    assert.equal(pinned.tools.echo.enabled, true);
    assert.equal(pinned.tools.echo.access, 'read');
    assert.equal(pinned.tools.add.enabled, true, 'a tool the user never touched keeps the default');
    assert.equal(pinned.tools.add.access, 'write');
  } finally {
    await server.close();
  }
});

test('a change of the address clears the approval of the old list', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);
    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } });

    const list = await service.list();
    await service.update(id, { address: 'https://other.test/mcp', revision: list.revision });

    const { items } = await readConnectors();
    assert.equal(items[0].pinned.fingerprint, '', 'the approval of the old server is gone');
  } finally {
    await server.close();
  }
});

test('a removed connector takes its sign-in with it', async () => {
  const service = newService();
  const { connectors } = await service.add({ name: 'Acme', address: 'https://acme.test/mcp' });
  const id = connectors[0].id;
  await chrome.storage.local.set({ [`connectorAuth.${id}`]: { token: 'the-secret-token' } });

  const list = await service.list();
  await service.remove(id, list.revision);

  assert.equal(local[`connectorAuth.${id}`], undefined, 'the sign-in of a connector that is gone is gone');
  assert.equal((await service.list()).connectors.length, 0);
});

test('a list that changed since the approval is named as such', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);
    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } });

    server.config.tools = [...server.config.tools, { name: 'third', description: 'A new tool.', inputSchema: { type: 'object', properties: {} } }];
    await service.test(id);

    const answer = await service.list();
    assert.equal(answer.connectors[0].pinned, true, 'the list was approved');
    assert.equal(answer.connectors[0].toolsChanged, true, 'and the tools changed since');
  } finally {
    await server.close();
  }
});

test('accountEmail persists across add/update and an OAuth disconnect clears the sign-in, the approval and the modes', async () => {
  const service = newService();
  const { connectors, revision } = await service.add({
    name: 'Postora 1',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    authType: 'oauth',
    accountEmail: 'ops@postora.cloud',
  });
  const id = connectors[0].id;
  assert.equal(connectors[0].accountEmail, 'ops@postora.cloud');
  await chrome.storage.local.set({
    [`connectorAuth.${id}`]: {
      version: 1,
      connectorId: id,
      issuer: 'https://auth.postora.cloud',
      tokens: { access: 'tok-123', email: 'ops@postora.cloud' },
    },
  });
  // The account that signs in now was given the list: it is pinned, and a
  // tool of it runs without a card in Full access.
  await updateConnector(id, {
    pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { echo: { enabled: true, access: 'write' } } },
    toolPrefs: { echo: { enabled: true, access: 'write', reference: 'sha256:list', mode: 'needs-approval' } },
    toolModes: { echo: 'needs-approval' },
  }, { revision });

  const listed = await service.list();
  assert.equal(listed.connectors[0].auth.signedIn, true, 'the connector is signed in before the disconnect');

  const renamed = await service.update(id, {
    revision: listed.revision,
    name: 'Postora Main',
    accountEmail: 'admin@postora.cloud',
  });
  assert.equal(renamed.connectors[0].name, 'Postora Main');
  assert.equal(renamed.connectors[0].accountEmail, 'admin@postora.cloud');

  const enabled = await service.update(id, {
    revision: renamed.revision,
    enabled: true,
  });
  assert.equal(enabled.connectors[0].enabled, true);

  const disconnected = await service.update(id, {
    revision: enabled.revision,
    disconnect: true,
    enabled: false,
  });
  assert.equal(disconnected.connectors[0].enabled, false);
  assert.equal(disconnected.connectors[0].auth.signedIn, false, 'the sign-in is gone');
  assert.equal(disconnected.connectors[0].auth.signedOut, true);
  assert.equal(disconnected.connectors[0].approved, false, 'the next account is reviewed from the start');
  assert.equal(local[`connectorAuth.${id}`]?.tokens, null, 'the OAuth access token is cleared on disconnect');
  const { items } = await readConnectors();
  assert.equal(items[0].pinned.fingerprint, '', 'the approval of the old account is gone');
  assert.equal(items[0].toolModes, undefined, 'the modes of the tools are gone');
  assert.deepEqual(items[0].toolPrefs, {}, 'the preferences of the tools are gone');
  assert.equal(items[0].accountEmail, undefined, 'and so is the email the user typed for that account');
});

test('a disconnect of a connector that signs in with nothing keeps its approval', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);
    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'read' } });

    const list = await service.list();
    await service.update(id, { revision: list.revision, disconnect: true, enabled: false });

    const { items } = await readConnectors();
    assert.ok(items[0].pinned.fingerprint, 'the approval of a connector without a sign-in survives');
    assert.equal(items[0].enabled, false, 'and it is only switched off');
  } finally {
    await server.close();
  }
});

test('a tool of a list that changed never inherits the mode of the old list', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);
    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'write', permission: 'needs-approval' } });
    const first = await service.review(id);
    assert.equal(first.connector.tools.find((one) => one.protocolName === 'echo').permission, 'needs-approval');

    // The server changes what it says about a tool: the list is another list.
    server.config.tools = [{ ...server.config.tools[0], description: 'Something else entirely.' }, server.config.tools[1]];
    await service.test(id);
    const second = await service.review(id);
    // The user approves without choosing anything: no mode of the old list
    // may come back.
    await service.approve(id, second.reviewId, {});

    const answer = await service.review(id);
    const echo = answer.connector.tools.find((one) => one.protocolName === 'echo');
    assert.equal(echo.permission, 'always-ask', 'a tool of another list starts at always ask');
    const { items } = await readConnectors();
    assert.equal(items[0].toolPrefs.echo.mode, 'always-ask', 'the mode is bound to the list it was chosen for');
  } finally {
    await server.close();
  }
});

test('a new key on the same address takes the approval and the modes of the tools away', async () => {
  const server = await startFakeMcpServer();
  try {
    const service = newService();
    const { connectors } = await service.add({ name: 'Acme', address: server.url, authType: 'bearer', token: 'alpha', confirmed: true });
    const id = connectors[0].id;
    const review = await service.review(id);
    await service.approve(id, review.reviewId, { echo: { enabled: true, access: 'write', permission: 'needs-approval' } });

    const list = await service.list();
    await service.update(id, { revision: list.revision, token: 'beta' });

    const { items } = await readConnectors();
    assert.equal(items[0].pinned.fingerprint, '', 'the approval of the old key is gone');
    assert.equal(items[0].toolModes, undefined, 'the modes of the tools are gone');
    assert.deepEqual(items[0].toolPrefs, {}, 'the preferences of the tools are gone');
  } finally {
    await server.close();
  }
});

test('a sign-in over an existing account takes the approval, the modes and the typed email away, and a first sign-in keeps the typed email', async () => {
  const account = { signedIn: false, signedOut: false };
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: account.signedIn,
      needsSignIn: !account.signedIn,
      signedOut: account.signedOut,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
    }),
    secretsFor: async () => [],
    signIn: async () => { account.signedIn = true; account.signedOut = false; return { ok: true }; },
    signOut: async () => { account.signedIn = false; account.signedOut = true; },
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });
  const { connectors } = await service.add({
    name: 'Acme',
    address: 'https://acme.test/mcp',
    authType: 'oauth',
    accountEmail: 'typed@acme.test',
  });
  const id = connectors[0].id;

  // Nothing was signed in before: an email the user typed before the first
  // sign-in is their own, and it stays.
  await service.signIn(id, { clientId: 'client-1' });
  const first = await readConnectors();
  assert.equal(first.items[0].accountEmail, 'typed@acme.test', 'an email typed before the first sign-in is kept');

  // The account that is signed in now was given the list: it is pinned, and
  // a tool of it runs without a card in Full access. The user types an
  // email for that account.
  const given = {
    enabled: true,
    pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { echo: { enabled: true, access: 'write' } } },
    toolPrefs: { echo: { enabled: true, access: 'write', reference: 'sha256:list', mode: 'needs-approval' } },
    toolModes: { echo: 'needs-approval' },
    accountEmail: 'typed@acme.test',
  };
  await updateConnector(id, given, { revision: first.revision });

  // Signing in again replaces that account: nothing of it may be left.
  await service.signIn(id, { clientId: 'client-2' });
  const afterIn = await readConnectors();
  assert.equal(afterIn.items[0].pinned.fingerprint, '', 'a sign-in that replaces another never keeps its approval');
  assert.equal(afterIn.items[0].toolModes, undefined, 'nor the modes of its tools');
  assert.deepEqual(afterIn.items[0].toolPrefs, {}, 'nor the preferences of its tools');
  assert.equal(afterIn.items[0].accountEmail, undefined, 'nor the email the user typed for that account');

  // Signing out takes the rest.
  await updateConnector(id, given, { revision: afterIn.revision });
  await service.signOut(id);
  const afterOut = await readConnectors();
  assert.equal(afterOut.items[0].enabled, false, 'the connector is switched off');
  assert.equal(afterOut.items[0].pinned.fingerprint, '', 'the approval of the account that signed out is gone');
  assert.equal(afterOut.items[0].toolModes, undefined, 'the modes of the tools are gone');
  assert.deepEqual(afterOut.items[0].toolPrefs, {}, 'the preferences of the tools are gone');
  assert.equal(afterOut.items[0].accountEmail, undefined, 'and so is the email the user typed for that account');
});

test('a registry that cannot let go of a connector still lets the credential of the user go', async () => {
  const signedOut = [];
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: true,
      needsSignIn: false,
      signedOut: false,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
    }),
    secretsFor: async () => [],
    signOut: async (item) => { signedOut.push(item.id); },
  };
  const registry = newRegistry({ authProvider });
  registry.refreshOne = async () => { throw new Error('The registry is stuck.'); };
  const service = createConnectorService({ registry, authProvider });
  const { connectors } = await service.add({ name: 'Acme', address: 'https://acme.test/mcp', authType: 'oauth' });
  const id = connectors[0].id;

  await assert.rejects(service.signOut(id), /The registry is stuck/);
  assert.deepEqual(signedOut, [id], 'the credential of the user is gone all the same');
});

test('the email of an OAuth sign-in is shown until the user types or clears one', async () => {
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: true,
      needsSignIn: false,
      signedOut: false,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
    }),
    secretsFor: async () => [],
    signOut: async () => {},
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });
  const { connectors, revision } = await service.add({
    name: 'Acme',
    address: 'https://acme.test/mcp',
    authType: 'oauth',
  });
  const id = connectors[0].id;

  // Nothing was typed: the registry and the page show the email of the sign-in.
  await registry.refresh({});
  assert.equal(registry.sessionState().connectors[0].accountEmail, 'token@acme.test');
  assert.equal((await service.list()).connectors[0].accountEmail, 'token@acme.test');

  // An email the user typed wins over the one of the sign-in.
  const typed = await service.update(id, { revision, accountEmail: 'typed@acme.test' });
  assert.equal(typed.connectors[0].accountEmail, 'typed@acme.test');
  await registry.refresh({});
  assert.equal(registry.sessionState().connectors[0].accountEmail, 'typed@acme.test');

  // An empty one says that the user cleared it: the sign-in no longer shows.
  const cleared = await service.update(id, { revision: typed.revision, accountEmail: '' });
  assert.equal(cleared.connectors[0].accountEmail, '');
  await registry.refresh({});
  assert.equal(registry.sessionState().connectors[0].accountEmail, '');
});

test('an address with a bare ? or # is never the address of an entry of the catalog', async () => {
  const service = newService();
  await service.add({ name: 'Postora Query', address: 'https://api.postora.cloud/functions/v1/mcp?' });
  await service.add({ name: 'Postora Fragment', address: 'https://api.postora.cloud/functions/v1/mcp#' });
  await service.add({ name: 'Postora', address: 'https://api.postora.cloud/functions/v1/mcp' });

  const answer = await service.list();
  const presetOf = (name) => answer.connectors.find((one) => one.name === name)?.presetId;
  // `new URL('https://api.postora.cloud/functions/v1/mcp?')` has no query and
  // no fragment, and still the stored address is not the address of the entry.
  assert.equal(presetOf('Postora Query'), '', 'an empty query is still a query');
  assert.equal(presetOf('Postora Fragment'), '', 'an empty fragment is still a fragment');
  assert.equal(presetOf('Postora'), 'postora', 'the clean address is the entry of the catalog');
});

test('a sign-in that is cancelled or that fails leaves the account that is signed in as it was', async () => {
  const account = { signedIn: true, signedOut: false };
  let handed = null;
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: account.signedIn,
      needsSignIn: !account.signedIn,
      signedOut: account.signedOut,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
    }),
    secretsFor: async () => [],
    // The flow never gets as far as the code: the user closed the window.
    signIn: async (item, options) => {
      handed = options;
      throw new Error('The sign-in was cancelled.');
    },
    signOut: async () => { account.signedIn = false; account.signedOut = true; },
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });
  const { connectors } = await service.add({
    name: 'Acme',
    address: 'https://acme.test/mcp',
    authType: 'oauth',
    accountEmail: 'typed@acme.test',
  });
  const id = connectors[0].id;
  // The account that is signed in now was given the list, and the user typed
  // an email for it.
  const { revision } = await readConnectors();
  await updateConnector(id, {
    pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { echo: { enabled: true, access: 'write' } } },
    toolPrefs: { echo: { enabled: true, access: 'write', reference: 'sha256:list', mode: 'needs-approval' } },
    toolModes: { echo: 'needs-approval' },
  }, { revision });

  await assert.rejects(() => service.signIn(id, { clientId: 'client-2' }), /The sign-in was cancelled/);

  assert.equal(typeof handed?.beforeCommit, 'function', 'the reset is handed to the sign-in, so it runs only once the new account is sure');
  const after = await readConnectors();
  assert.equal(after.items[0].pinned.fingerprint, 'sha256:list', 'the approval of the account that is signed in stays');
  assert.deepEqual(after.items[0].pinned.tools.echo, { enabled: true, access: 'write' });
  assert.deepEqual(after.items[0].toolModes, { echo: 'needs-approval' }, 'and so do the modes of its tools');
  assert.equal(after.items[0].toolPrefs.echo.mode, 'needs-approval', 'and the preferences of its tools');
  assert.equal(after.items[0].accountEmail, 'typed@acme.test', 'and the email the user typed for that account');
  assert.equal(account.signedIn, true, 'and it is still the account that is signed in');
});

test('a registry that cannot read a connector again still closes its client and lets the credential go', async () => {
  const calls = [];
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: true,
      needsSignIn: false,
      signedOut: false,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
    }),
    secretsFor: async () => [],
    signOut: async (item) => { calls.push(`signOut:${item.id}`); },
  };
  const registry = newRegistry({ authProvider });
  registry.refreshOne = async () => {
    calls.push('refreshOne');
    throw new Error('The registry is stuck.');
  };
  registry.closeClient = async (id) => { calls.push(`closeClient:${id}`); };
  const service = createConnectorService({ registry, authProvider });
  const { connectors } = await service.add({ name: 'Acme', address: 'https://acme.test/mcp', authType: 'oauth' });
  const id = connectors[0].id;

  await assert.rejects(service.signOut(id), /The registry is stuck/);
  assert.deepEqual(
    calls,
    ['refreshOne', `closeClient:${id}`, `signOut:${id}`],
    'a sign-out closes the client and drops the credential before it reports the failure',
  );

  calls.length = 0;
  const list = await service.list();
  await assert.rejects(service.update(id, { revision: list.revision, disconnect: true, enabled: false }), /The registry is stuck/);
  assert.deepEqual(
    calls,
    ['refreshOne', `closeClient:${id}`, `signOut:${id}`],
    'and so does a disconnect',
  );
});

test('a review that was shown for one account is refused for the next one, and the client of the old account is replaced', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = {
      state: async () => ({
        method: 'oauth',
        signedIn: true,
        needsSignIn: false,
        signedOut: false,
        issuer: 'https://auth.acme.test',
        clientId: 'client-1',
        expiresAt: 0,
        email: 'token@acme.test',
        authGeneration,
      }),
      secretsFor: async () => [],
      credential: async () => ({
        headers: [{ name: 'Authorization', value: 'Bearer acct-mark-1' }],
        secrets: ['acct-mark-1'],
        signedIn: true,
      }),
    };
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const first = registry.state().connectors[0];
    assert.equal(first.status, 'review', 'the list of the first account waits for the user');
    const reviewId = first.reviewId;
    assert.ok(reviewId, 'the first account has a review id');
    const firstClient = registry.entries.get(item.id).client;
    let closed = 0;
    const originalClose = firstClient.close.bind(firstClient);
    firstClient.close = async () => {
      closed += 1;
      await originalClose();
    };

    // Another account of the same server signs in. It may answer with the
    // very same list, and nobody looked at it.
    authGeneration = 2;
    await assert.rejects(
      () => registry.approveList(item.id, reviewId, { echo: { enabled: true, access: 'read' } }),
      (error) => error.code === 'list-changed',
    );
    const { items } = await readConnectors();
    assert.equal(items[0].pinned.fingerprint, '', 'the list of the new account was not approved');

    // Reading the connectors again replaces the client of the old account and
    // asks for a review of its own.
    await registry.refresh({});
    assert.equal(closed, 1, 'the client of the old account is closed');
    assert.notEqual(registry.entries.get(item.id).client, firstClient, 'and a new client is built for the new account');
    const second = registry.state().connectors[0];
    assert.equal(second.status, 'review');
    assert.ok(second.reviewId, 'the new account has a review of its own');
    assert.notEqual(second.reviewId, reviewId, 'and it is not the review of the old account');

    // The review of the new account approves the list of the new account.
    await registry.approveList(item.id, second.reviewId, { echo: { enabled: true, access: 'read' } });
    assert.equal(registry.state().connectors[0].approved, true);
  } finally {
    await server.close();
  }
});

/**
 * A sign-in of the test: the account it belongs to is the one the test moves
 * on by hand, and the token it hands out is the token of that account.
 */
function movingAccount(authGenerationOf) {
  return {
    state: async () => ({
      method: 'oauth',
      signedIn: true,
      needsSignIn: false,
      signedOut: false,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
      authGeneration: authGenerationOf(),
    }),
    secretsFor: async () => [],
    credential: async () => {
      const authMark = `acct-mark-${authGenerationOf()}`;
      return { headers: [{ name: 'Authorization', value: `Bearer ${authMark}` }], secrets: [authMark], signedIn: true };
    },
  };
}

test('a review of the old account is gone the moment the account changes, even while the connector is still being read', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    let hold = null;
    let reached;
    const atSecrets = new Promise((resolve) => { reached = resolve; });
    const authProvider = {
      ...movingAccount(() => authGeneration),
      secretsFor: async () => {
        if (hold) {
          reached();
          await hold;
        }
        return [];
      },
    };
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const shown = registry.state().connectors[0];
    assert.equal(shown.status, 'review', 'the list of the first account waits for the user');
    const reviewId = shown.reviewId;
    assert.ok(reviewId, 'the first account has a review id');

    // Another account signs in, and the connector is read again. The read is
    // held half way, after it learned which account is signed in now.
    authGeneration = 2;
    let release;
    hold = new Promise((resolve) => { release = resolve; });
    const loading = registry.refresh({});
    await atSecrets;

    const entry = registry.entries.get(item.id);
    assert.equal(entry.authGeneration, 2, 'the entry is the one of the new account');
    assert.equal(entry.reviewId, '', 'the review of the old account is gone');
    assert.deepEqual(entry.list, [], 'and so is the list it was shown');
    assert.equal(entry.approved, false);

    await assert.rejects(
      () => registry.approveList(item.id, reviewId, { echo: { enabled: true, access: 'read' } }),
      (error) => error.code === 'list-changed',
    );
    const { items } = await readConnectors();
    assert.equal(items[0].pinned.fingerprint, '', 'nothing was approved in the meantime');

    release();
    await loading;
    const now = registry.state().connectors[0];
    assert.equal(now.status, 'review');
    assert.ok(now.reviewId && now.reviewId !== reviewId, 'the new account has a review of its own');
  } finally {
    await server.close();
  }
});

test('a client of one account never sends the token of the next one', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
    assert.equal(registry.state().connectors[0].approved, true);
    const client = registry.entries.get(item.id).client;
    const before = server.state.headers.length;

    // The second account signs in; nothing of the registry was read again.
    authGeneration = 2;

    await assert.rejects(
      () => registry.callTool(item.id, 'echo', { text: 'hello' }),
      /changed since the task started/,
    );
    assert.equal(server.state.headers.length, before, 'the call never left the worker');

    // Even a request that goes straight through the client of the first
    // account is stopped before it carries the token of the second one.
    await assert.rejects(() => client.callTool('echo', { text: 'hello' }), (error) => error.code === 'unauthorized');
    const sent = server.state.headers.slice(before).map((one) => String(one.headers.authorization ?? ''));
    assert.equal(sent.some((value) => value.includes('acct-mark-2')), false, 'the mark of the second account was never sent by the client of the first');
  } finally {
    await server.close();
  }
});

test('an approval that was written for one account is no approval for the next one, whatever the server answers', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });

    const { items } = await readConnectors();
    assert.equal(items[0].pinned.authGeneration, 1, 'the approval names the account it was given to');
    assert.equal(registry.state().connectors[0].approved, true);
    assert.equal(registry.state().connectors[0].status, 'ready');

    // The approval of the first account is still in the store — it was
    // written under another lock than the sign-in of the second — and the
    // server answers with the very same list.
    authGeneration = 2;
    await registry.refresh({});

    const now = registry.state().connectors[0];
    assert.equal(now.approved, false, 'the approval of the first account is not an approval of the second');
    assert.equal(now.status, 'review');
    assert.ok(now.reviewId, 'the second account is reviewed from the start');
    assert.equal([...registry.allowedNames()].some((name) => name.startsWith('mcp__')), false, 'and no tool of it may be called');
  } finally {
    await server.close();
  }
});

/** A step a test holds open, and the function that lets it go. */
function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test('a reset that lost to a newer account leaves that account and what it was given alone', async () => {
  let authGeneration = 1;
  const signedOut = [];
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: true,
      needsSignIn: false,
      signedOut: false,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'acct@acme.test',
      authGeneration,
    }),
    secretsFor: async () => [],
    // The record of the new account is stored, and a newer account signs in
    // before the state of the connector is cleared.
    signIn: async (item, options) => {
      authGeneration = 3;
      await options.beforeCommit({ generation: 2, accountGeneration: 2 });
      return { signedIn: true, authGeneration: 2 };
    },
    signOut: async (item, scope) => { signedOut.push(scope ?? null); },
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });
  const { connectors } = await service.add({ name: 'Acme', address: 'https://acme.test/mcp', authType: 'oauth' });
  const id = connectors[0].id;
  const { revision } = await readConnectors();
  await updateConnector(id, {
    pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { echo: { enabled: true, access: 'write' } } },
    toolPrefs: { echo: { enabled: true, access: 'write', reference: 'sha256:list', mode: 'needs-approval' } },
    toolModes: { echo: 'needs-approval' },
    accountEmail: 'typed@acme.test',
  }, { revision });

  await assert.rejects(
    () => service.signIn(id, { clientId: 'client-2' }),
    (error) => error.code === 'generation-changed',
  );

  assert.deepEqual(signedOut, [], 'the account that signed in meanwhile is not signed out');
  const after = await readConnectors();
  assert.equal(after.items[0].pinned.fingerprint, 'sha256:list', 'and what it was given stays');
  assert.equal(after.items[0].toolModes.echo, 'needs-approval', 'and so do the modes of its tools');
  assert.equal(after.items[0].toolPrefs.echo.mode, 'needs-approval', 'and the preferences of its tools');
  assert.equal(after.items[0].accountEmail, 'typed@acme.test', 'and the email the user typed for it');
});

test('a reset that fails rolls back only the account this sign-in stored', async () => {
  let readFails = false;
  const scopes = [];
  const authProvider = {
    state: async () => {
      if (readFails) throw new Error('The sign-in could not be read.');
      return {
        method: 'oauth',
        signedIn: true,
        needsSignIn: false,
        signedOut: false,
        issuer: 'https://auth.acme.test',
        clientId: 'client-1',
        expiresAt: 0,
        email: 'acct@acme.test',
        authGeneration: 2,
      };
    },
    secretsFor: async () => [],
    // The record of the new account is stored — and it is already the
    // record of a token that was refreshed in the background, so its own
    // generation moved on while the account stayed — and the state of the
    // sign-in cannot be read while the state of the connector is cleared.
    signIn: async (item, options) => {
      readFails = true;
      try {
        await options.beforeCommit({ generation: 3, accountGeneration: 2 });
      } finally {
        readFails = false;
      }
      return { signedIn: true, authGeneration: 2 };
    },
    signOut: async (item, scope) => { scopes.push(scope ?? null); },
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });
  const { connectors } = await service.add({ name: 'Acme', address: 'https://acme.test/mcp', authType: 'oauth' });
  const id = connectors[0].id;
  const { revision } = await readConnectors();
  await updateConnector(id, {
    pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { echo: { enabled: true, access: 'write' } } },
    toolPrefs: { echo: { enabled: true, access: 'write', reference: 'sha256:list', mode: 'needs-approval' } },
    toolModes: { echo: 'needs-approval' },
    accountEmail: 'typed@acme.test',
  }, { revision });

  await assert.rejects(() => service.signIn(id, { clientId: 'client-2' }), /The sign-in could not be read/);

  assert.deepEqual(
    scopes,
    [{ expectedAccountGeneration: 2 }],
    'the rollback names the account it stored and not the record: a refresh of that account moved the record on',
  );
  const after = await readConnectors();
  assert.equal(after.items[0].pinned.fingerprint, 'sha256:list', 'and the state of the connector is left as it was');
  assert.equal(after.items[0].accountEmail, 'typed@acme.test');
});

test('a list change that the client of the account announces takes its tools off until the list is fetched again', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
    const entry = registry.entries.get(item.id);
    assert.equal(entry.approved, true);

    // The fetch that follows an announcement is not run here: what the
    // announcement itself does is what is looked at.
    registry.refresh = async () => registry.state();
    await server.state.streamReady;
    server.state.push({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    for (let attempt = 0; attempt < 200 && entry.approved; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    assert.equal(entry.approved, false, 'the tools of the connector are off until the list is fetched again');
    assert.deepEqual(entry.tools, []);
    assert.equal(entry.listedAt, 0);
  } finally {
    await server.close();
  }
});

test('a list change that a client of the account that is gone announces is ignored', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const firstClient = registry.entries.get(item.id).client;

    // The second account signs in, and its client replaces the one of the
    // first.
    authGeneration = 2;
    await registry.refresh({});
    const entry = registry.entries.get(item.id);
    assert.notEqual(entry.client, firstClient, 'the client of the first account was replaced');
    const shown = registry.state().connectors[0];
    assert.equal(shown.status, 'review');
    const reviewId = shown.reviewId;
    const list = entry.list;
    const fingerprint = entry.listFingerprint;
    const tools = entry.tools;
    assert.ok(list.length, 'the second account has a list of its own');

    // The client of the first account announces a list of its own, late — and
    // so does a client that is the one of the entry but was built for the
    // account that is gone.
    const late = [{ name: 'late', description: 'A tool of the account that is gone.', inputSchema: { type: 'object', properties: {} } }];
    await registry.handleToolsChanged(entry, late, 'changed', { client: firstClient, authGeneration: 1 });
    await registry.handleToolsChanged(entry, late, 'notification', { client: firstClient, authGeneration: 1 });
    await registry.handleToolsChanged(entry, late, 'changed', { client: entry.client, authGeneration: 1 });

    assert.equal(entry.list, list, 'the list of the account that is signed in now stays');
    assert.equal(entry.listFingerprint, fingerprint);
    assert.equal(entry.reviewId, reviewId);
    assert.equal(entry.tools, tools);
    assert.equal(entry.approved, false);
    const now = registry.state().connectors[0];
    assert.equal(now.status, 'review');
    assert.equal(now.reviewId, reviewId);
  } finally {
    await server.close();
  }
});

test('a call is refused when the client of the connector was replaced while its secrets were read', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const held = gate();
    let reached;
    const atSecrets = new Promise((resolve) => { reached = resolve; });
    let holdSecrets = false;
    const authProvider = {
      ...movingAccount(() => authGeneration),
      secretsFor: async () => {
        if (holdSecrets) {
          holdSecrets = false;
          reached();
          await held.promise;
        }
        return [];
      },
    };
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
    const entry = registry.entries.get(item.id);
    const client = entry.client;
    let sent = 0;
    const call = client.callTool.bind(client);
    client.callTool = async (...args) => {
      sent += 1;
      return call(...args);
    };
    const calls = server.state.calls.length;

    holdSecrets = true;
    const calling = registry.callTool(item.id, 'echo', { text: 'hello' });
    await atSecrets;

    // Another account signs in and the connector is read again: the client of
    // the call is replaced.
    authGeneration = 2;
    await registry.refresh({});
    assert.notEqual(entry.client, client, 'the client of the call was replaced');

    held.open();
    await assert.rejects(calling, /changed since the task started/);
    assert.equal(sent, 0, 'the call never went out with the client that was replaced');
    assert.equal(server.state.calls.length, calls, 'and it never reached the server');
  } finally {
    await server.close();
  }
});

test('a review of an account that is gone is refused once the next account was approved', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const oldReviewId = registry.state().connectors[0].reviewId;
    assert.ok(oldReviewId, 'the first account has a review of its own');

    // The second account signs in, and its list is approved.
    authGeneration = 2;
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
    const entry = registry.entries.get(item.id);
    assert.equal(entry.approved, true);
    assert.equal(entry.reviewId, '', 'an approved list has no review waiting');
    const before = await readConnectors();
    assert.equal(before.items[0].pinned.authGeneration, 2);

    // The review of the first account comes back late: an approved list takes
    // no id that is not its own.
    await assert.rejects(
      () => registry.approveList(item.id, oldReviewId, { echo: { enabled: true, access: 'write' } }),
      (error) => error.code === 'list-changed',
    );
    const after = await readConnectors();
    assert.deepEqual(after.items[0].pinned.tools.echo, { enabled: true, access: 'read' }, 'the choices of the second account are untouched');
    assert.equal(after.items[0].pinned.authGeneration, 2);
  } finally {
    await server.close();
  }
});

test('a reset keeps what the account it stored was given in the meantime', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = {
      ...movingAccount(() => authGeneration),
      // The record of the new account is stored, and the registry hands that
      // account its list before the state of the connector is cleared.
      signIn: async (item, options) => {
        authGeneration = 2;
        await registry.refresh({});
        await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
        const { revision } = await readConnectors();
        await updateConnector(item.id, { accountEmail: 'new@acme.test' }, { revision });
        await options.beforeCommit({ generation: 2, accountGeneration: 2 });
        return { signedIn: true, authGeneration: 2 };
      },
      signOut: async () => { throw new Error('nothing may be signed out here'); },
    };
    const registry = newRegistry({ authProvider });
    const service = createConnectorService({ registry, authProvider });
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const { revision } = await readConnectors();
    await updateConnector(item.id, {
      pinned: { fingerprint: 'sha256:old-list', approvedAt: 1, authGeneration: 1, tools: { echo: { enabled: true, access: 'write' } } },
      toolModes: { echo: 'needs-approval' },
      accountEmail: 'typed@acme.test',
    }, { revision });

    await service.signIn(item.id, { clientId: 'client-2' });

    const after = await readConnectors();
    assert.equal(after.items[0].pinned.authGeneration, 2, 'the approval of the account this sign-in stored stays');
    assert.ok(after.items[0].pinned.fingerprint, 'and so does the list it approved');
    assert.equal(after.items[0].toolModes.echo, 'always-allow', 'and the modes of its tools');
    assert.equal(after.items[0].accountEmail, 'new@acme.test', 'and the email the user typed for it');
  } finally {
    await server.close();
  }
});

test('a load that was superseded while it fingerprinted the list never writes over the newer one', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    const held = gate();
    let reached;
    const atFingerprint = new Promise((resolve) => { reached = resolve; });
    const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let holdNext = false;
    globalThis.crypto.subtle.digest = async (...args) => {
      // The hash of a list of tools is the only one that carries a schema.
      if (holdNext && new TextDecoder().decode(args[1]).includes('"inputSchema"')) {
        holdNext = false;
        reached();
        await held.promise;
      }
      return realDigest(...args);
    };
    try {
      holdNext = true;
      const first = registry.refresh({});
      await atFingerprint;

      // The account changes and the connector is read again: the second load
      // takes over while the first one is still fingerprinting the list it
      // fetched, and the server answers the second one with another list.
      authGeneration = 2;
      server.config.tools = [...server.config.tools, { name: 'third', description: 'A tool of the second account.', inputSchema: { type: 'object', properties: {} } }];
      await registry.refresh({});
      const entry = registry.entries.get(item.id);
      const fingerprint = entry.listFingerprint;
      const list = entry.list;
      const reviewId = entry.reviewId;
      assert.equal(entry.authGeneration, 2);
      assert.equal(list.length, 3, 'the second load has the list of the second account');

      held.open();
      await first;
      assert.equal(entry.listFingerprint, fingerprint, 'the list of the second load stays');
      assert.equal(entry.list, list);
      assert.equal(entry.reviewId, reviewId, 'and so does the review of it');
      assert.equal(entry.authGeneration, 2);
    } finally {
      globalThis.crypto.subtle.digest = realDigest;
    }
  } finally {
    await server.close();
  }
});

test('a review that was prepared for one account is not put on the entry of the next one', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const heldId = gate();
    const heldSecrets = gate();
    let reachedId;
    const atId = new Promise((resolve) => { reachedId = resolve; });
    let reachedSecrets;
    const atSecrets = new Promise((resolve) => { reachedSecrets = resolve; });
    let holdSecrets = false;
    const authProvider = {
      ...movingAccount(() => authGeneration),
      secretsFor: async () => {
        if (holdSecrets) {
          holdSecrets = false;
          reachedSecrets();
          await heldSecrets.promise;
        }
        return [];
      },
    };
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
    const entry = registry.entries.get(item.id);
    assert.equal(entry.reviewId, '', 'an approved list has no review waiting');

    // The page asks for a review of the approved list, and the account changes
    // while the id is made.
    const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let holdNext = false;
    globalThis.crypto.subtle.digest = async (...args) => {
      if (holdNext) {
        holdNext = false;
        reachedId();
        await heldId.promise;
      }
      return realDigest(...args);
    };
    try {
      holdNext = true;
      const reviewing = registry.reviewOf(item.id);
      const settled = reviewing.then((value) => ({ value }), (error) => ({ error }));
      await atId;

      authGeneration = 2;
      holdSecrets = true;
      const loading = registry.refresh({});
      await atSecrets;
      assert.equal(entry.authGeneration, 2, 'the entry is the one of the second account');
      assert.equal(entry.reviewId, '', 'and no review of the first one is on it');

      heldId.open();
      const outcome = await settled;
      assert.ok(outcome.error, 'the review of the first account is refused');
      assert.equal(entry.reviewId, '', 'and its id was not put on the entry of the second account');

      heldSecrets.open();
      await loading;
      assert.ok(entry.reviewId, 'the second account has a review of its own');
      assert.equal(entry.authGeneration, 2);
    } finally {
      globalThis.crypto.subtle.digest = realDigest;
    }
  } finally {
    await server.close();
  }
});

test('an approved list takes no approval that leaves out the review it is waiting for', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
    const entry = registry.entries.get(item.id);
    assert.equal(entry.approved, true);
    assert.equal(entry.reviewId, '');

    // The page asks for a review of the approved list, so it may change a
    // switch of a tool.
    const reviewId = await registry.reviewOf(item.id);
    assert.equal(entry.reviewId, reviewId, 'the review it is waiting for');
    const before = await readConnectors();

    // An approval that leaves the id out is no way around that review.
    await assert.rejects(
      () => registry.approveList(item.id, null, { echo: { enabled: true, access: 'write' } }),
      (error) => error.code === 'list-changed',
    );
    await assert.rejects(
      () => registry.approveList(item.id, '', { echo: { enabled: true, access: 'write' } }),
      (error) => error.code === 'list-changed',
    );
    await assert.rejects(
      () => registry.approveList(item.id, 'rv_not_the_one', { echo: { enabled: true, access: 'write' } }),
      (error) => error.code === 'list-changed',
    );
    const unchanged = await readConnectors();
    assert.deepEqual(unchanged.items[0].pinned, before.items[0].pinned, 'nothing was written');

    // The review it was given approves the same list again.
    await registry.approveList(item.id, reviewId, { echo: { enabled: true, access: 'write' } });
    const after = await readConnectors();
    assert.deepEqual(after.items[0].pinned.tools.echo, { enabled: true, access: 'write' });
  } finally {
    await server.close();
  }
});

test('a concurrent approval of the replacement account still drops the previous account email', async () => {
  const server = await startFakeMcpServer();
  try {
    let authGeneration = 1;
    const authProvider = {
      ...movingAccount(() => authGeneration),
      signIn: async (item, options) => {
        authGeneration = 2;
        await registry.refresh({});
        await registry.approveList(item.id, registry.state().connectors[0].reviewId, { echo: { enabled: true, access: 'read' } });
        await options.beforeCommit({ generation: 2, accountGeneration: 2 });
        return { signedIn: true, authGeneration: 2 };
      },
      signOut: async () => { throw new Error('nothing may be signed out here'); },
    };
    const registry = newRegistry({ authProvider });
    const service = createConnectorService({ registry, authProvider });
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const { revision } = await readConnectors();
    await updateConnector(item.id, {
      pinned: { fingerprint: 'sha256:old-list', approvedAt: 1, authGeneration: 1, tools: { echo: { enabled: true, access: 'write' } } },
      toolModes: { echo: 'needs-approval' },
      accountEmail: 'previous@acme.test',
    }, { revision });

    await service.signIn(item.id, { clientId: 'client-2' });

    const after = await readConnectors();
    assert.equal(after.items[0].pinned.authGeneration, 2, 'the approval of the new account stays');
    assert.equal(after.items[0].toolModes.echo, 'always-allow');
    assert.equal(after.items[0].accountEmail, undefined, 'and the previous account email is cleared');
  } finally {
    await server.close();
  }
});

test('a changed list clears the previous review id before the next review id is ready', async () => {
  const server = await startFakeMcpServer();
  try {
    const authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const oldReviewId = registry.state().connectors[0].reviewId;
    assert.ok(oldReviewId);

    server.config.tools = [...server.config.tools, { name: 'third', description: 'New tool.', inputSchema: { type: 'object', properties: {} } }];
    const heldReview = gate();
    let reviewReached;
    const atReviewHash = new Promise((resolve) => { reviewReached = resolve; });
    const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let holdNextReviewHash = false;
    globalThis.crypto.subtle.digest = async (...args) => {
      if (holdNextReviewHash && new TextDecoder().decode(args[1]).includes(`${item.id}|`)) {
        holdNextReviewHash = false;
        reviewReached();
        await heldReview.promise;
      }
      return realDigest(...args);
    };
    try {
      holdNextReviewHash = true;
      const refreshing = registry.refresh({ force: true });
      await atReviewHash;

      const entry = registry.entries.get(item.id);
      assert.equal(entry.list.length, 3, 'the new list is published');
      assert.equal(entry.reviewId, '', 'the previous review id is cleared right away');
      await assert.rejects(
        () => registry.approveList(item.id, oldReviewId, { echo: { enabled: true, access: 'read' } }),
        (error) => error.code === 'list-changed',
      );

      heldReview.open();
      await refreshing;
      assert.ok(entry.reviewId && entry.reviewId !== oldReviewId);
    } finally {
      globalThis.crypto.subtle.digest = realDigest;
    }
  } finally {
    await server.close();
  }
});

test('an older tools-changed update never overwrites a newer review id on the same client', async () => {
  const server = await startFakeMcpServer();
  try {
    const authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const entry = registry.entries.get(item.id);
    const client = entry.client;

    const heldReview = gate();
    let reviewReached;
    const atReviewHash = new Promise((resolve) => { reviewReached = resolve; });
    const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let holdNextReviewHash = false;
    globalThis.crypto.subtle.digest = async (...args) => {
      if (holdNextReviewHash && new TextDecoder().decode(args[1]).includes(`${item.id}|`)) {
        holdNextReviewHash = false;
        reviewReached();
        await heldReview.promise;
      }
      return realDigest(...args);
    };
    try {
      const firstList = [{ name: 'alpha', description: 'First list.', inputSchema: { type: 'object', properties: {} } }];
      const secondList = [{ name: 'beta', description: 'Second list.', inputSchema: { type: 'object', properties: {} } }];

      holdNextReviewHash = true;
      const firstUpdate = registry.handleToolsChanged(entry, firstList, 'changed', { client, authGeneration });
      await atReviewHash;

      // While the first review hash is held, a newer list arrives on the same
      // client and account and finishes publishing its own review id.
      await registry.handleToolsChanged(entry, secondList, 'changed', { client, authGeneration });
      const currentReviewId = entry.reviewId;
      assert.ok(currentReviewId, 'the newer list has its own review id');

      heldReview.open();
      await firstUpdate;
      assert.equal(entry.reviewId, currentReviewId, 'the older update did not overwrite the newer review id');
      assert.equal(entry.list[0].name, 'beta', 'and the newer list stays in place');
    } finally {
      globalThis.crypto.subtle.digest = realDigest;
    }
  } finally {
    await server.close();
  }
});

test('two tools-changed updates whose fingerprints finish out of order keep the newer list and review', async () => {
  const server = await startFakeMcpServer();
  try {
    const authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const entry = registry.entries.get(item.id);
    const client = entry.client;

    const heldAlpha = gate();
    const heldBeta = gate();
    let alphaReached;
    const onAlphaHash = new Promise((resolve) => { alphaReached = resolve; });
    let betaReached;
    const onBetaHash = new Promise((resolve) => { betaReached = resolve; });
    const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    globalThis.crypto.subtle.digest = async (...args) => {
      const payload = new TextDecoder().decode(args[1]);
      if (payload.includes('"alpha"')) {
        alphaReached();
        await heldAlpha.promise;
      } else if (payload.includes('"beta"')) {
        betaReached();
        await heldBeta.promise;
      }
      return realDigest(...args);
    };
    try {
      const firstList = [{ name: 'alpha', description: 'First list.', inputSchema: { type: 'object', properties: {} } }];
      const secondList = [{ name: 'beta', description: 'Second list.', inputSchema: { type: 'object', properties: {} } }];

      // The first update arrives and pauses while hashing "alpha".
      const firstUpdate = registry.handleToolsChanged(entry, firstList, 'changed', { client, authGeneration });
      await onAlphaHash;

      // The second update arrives later and pauses while hashing "beta".
      const secondUpdate = registry.handleToolsChanged(entry, secondList, 'changed', { client, authGeneration });
      await onBetaHash;

      // The older fingerprint resolves FIRST; it must not drop or preempt
      // the newer "beta" update still hashing.
      heldAlpha.open();
      await firstUpdate;
      assert.notEqual(entry.list[0]?.name, 'alpha', 'the older update did not publish over the newer one');

      heldBeta.open();
      await secondUpdate;
      assert.equal(entry.list[0]?.name, 'beta', 'the newer update publishes its list');
      assert.ok(entry.reviewId, 'and its own review id');
    } finally {
      globalThis.crypto.subtle.digest = realDigest;
    }
  } finally {
    await server.close();
  }
});

test('a cache-only refresh keeps a newer callback list, and a callback supersedes an older load', async () => {
  const server = await startFakeMcpServer();
  try {
    const authGeneration = 1;
    const authProvider = movingAccount(() => authGeneration);
    const item = await activeConnector(server, { auth: { type: 'oauth' } });
    const registry = newRegistry({ authProvider });
    await registry.refresh({});
    const entry = registry.entries.get(item.id);
    const client = entry.client;

    const heldGamma = gate();
    let gammaReached;
    const onGammaHash = new Promise((resolve) => { gammaReached = resolve; });
    const heldLoad = gate();
    let loadHashReached;
    const onLoadHash = new Promise((resolve) => { loadHashReached = resolve; });
    let holdLoad = false;
    const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    globalThis.crypto.subtle.digest = async (...args) => {
      const payload = new TextDecoder().decode(args[1]);
      if (payload.includes('"gamma"')) {
        gammaReached();
        await heldGamma.promise;
      } else if (holdLoad && payload.includes('"inputSchema"')) {
        holdLoad = false;
        loadHashReached();
        await heldLoad.promise;
      }
      return realDigest(...args);
    };
    try {
      // Case 1: a cache-only refresh (!stale) runs while handleToolsChanged is
      // hashing a discovered update — it must not discard the callback.
      const gammaList = [{ name: 'gamma', description: 'Discovered in callback.', inputSchema: { type: 'object', properties: {} } }];
      const callbackUpdate = registry.handleToolsChanged(entry, gammaList, 'changed', { client, authGeneration });
      await onGammaHash;

      await registry.refresh({});
      heldGamma.open();
      await callbackUpdate;
      assert.equal(entry.list[0]?.name, 'gamma', 'the cache-only refresh did not cancel the callback');

      // Case 2: a forced load is hashing an older list when a callback
      // publishes a newer list — the older load result must be dropped.
      const deltaList = [{ name: 'delta', description: 'Newer callback list.', inputSchema: { type: 'object', properties: {} } }];
      holdLoad = true;
      const slowLoad = registry.refresh({ force: true });
      await onLoadHash;

      await registry.handleToolsChanged(entry, deltaList, 'changed', { client, authGeneration });
      const deltaReviewId = entry.reviewId;
      assert.equal(entry.list[0]?.name, 'delta');

      heldLoad.open();
      await slowLoad;
      assert.equal(entry.list[0]?.name, 'delta', 'the older forced load did not overwrite the newer callback list');
      assert.equal(entry.reviewId, deltaReviewId, 'and its review id stays');
    } finally {
      globalThis.crypto.subtle.digest = realDigest;
    }
  } finally {
    await server.close();
  }
});

test('onlyOnboardingDraft guard protects non-draft connectors and clears onboardingDraft on sign-in or update', async () => {
  const account = { signedIn: false, signedOut: false, failState: false };
  const authProvider = {
    state: async () => {
      if (account.failState) throw new Error('storage read failed');
      return {
        method: 'oauth',
        signedIn: account.signedIn,
        needsSignIn: !account.signedIn,
        signedOut: account.signedOut,
        issuer: 'https://auth.acme.test',
        clientId: 'client-1',
        expiresAt: 0,
        email: 'token@acme.test',
      };
    },
    secretsFor: async () => [],
    signIn: async (_item, { beforeCommit } = {}) => {
      account.signedIn = true;
      account.signedOut = false;
      if (beforeCommit) await beforeCommit({ accountGeneration: 1 });
      return { ok: true, authGeneration: 1 };
    },
    signOut: async () => { account.signedIn = false; account.signedOut = true; },
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });

  // A manually added OAuth connector without onboardingDraft cannot be deleted by draft cleanup.
  const manual = await service.add({
    name: 'Manual Monday',
    address: 'https://mcp.monday.com/sse',
    authType: 'oauth',
  });
  const manualItem = manual.connectors.find((one) => one.name === 'Manual Monday');
  assert.equal(manualItem.onboardingDraft, false);
  assert.equal(manualItem.presetId, 'monday', 'legacy Monday /sse URL still resolves to monday preset');
  await assert.rejects(
    () => service.remove(manualItem.id, manual.revision, { onlyOnboardingDraft: true }),
    (err) => err?.code === 'not-draft',
  );

  // Staged onboarding draft holds an active worker lease: foreign cleanup without onboardingLease is blocked,
  // unreadable auth state is also blocked, and owner cleanup with matching onboardingLease succeeds.
  const stagedA = await service.add({
    name: 'Draft A',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    authType: 'oauth',
    onboardingDraft: true,
  });
  const draftA = stagedA.connectors.find((one) => one.name === 'Draft A');
  assert.equal(draftA.onboardingDraft, true);
  assert.equal(draftA.onboardingActive, true);
  assert.ok(stagedA.onboardingLease);
  await assert.rejects(
    () => service.remove(draftA.id, stagedA.revision, { onlyOnboardingDraft: true }),
    (err) => err?.code === 'not-draft',
  );
  await assert.rejects(
    () => service.signIn(draftA.id, { clientId: 'client-1' }),
    (err) => err?.code === 'sign-in-running',
  );
  account.failState = true;
  await assert.rejects(
    () => service.remove(draftA.id, stagedA.revision, { onlyOnboardingDraft: true, onboardingLease: stagedA.onboardingLease }),
    (err) => err?.code === 'not-draft',
  );
  account.failState = false;
  await service.remove(draftA.id, stagedA.revision, { onlyOnboardingDraft: true, onboardingLease: stagedA.onboardingLease });
  assert.equal((await service.list()).connectors.some((one) => one.id === draftA.id), false);

  const stagedB = await service.add({
    name: 'Draft B',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    authType: 'oauth',
    onboardingDraft: true,
  });
  const draftB = stagedB.connectors.find((one) => one.name === 'Draft B');
  await service.signIn(draftB.id, { clientId: 'client-1', onboardingLease: stagedB.onboardingLease });
  const afterSignIn = await service.list();
  const signedItem = afterSignIn.connectors.find((one) => one.id === draftB.id);
  assert.equal(signedItem.onboardingDraft, false, 'signIn promotes connector out of onboardingDraft');
  assert.equal(signedItem.onboardingActive, false);
  await assert.rejects(
    () => service.remove(draftB.id, afterSignIn.revision, { onlyOnboardingDraft: true, onboardingLease: stagedB.onboardingLease }),
    (err) => err?.code === 'not-draft',
  );

  // Explicit update (e.g. rename) also promotes out of onboardingDraft and releases the lease.
  account.signedIn = false;
  const stagedC = await service.add({
    name: 'Draft C',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    authType: 'oauth',
    onboardingDraft: true,
  });
  const draftC = stagedC.connectors.find((one) => one.name === 'Draft C');
  const renamed = await service.update(draftC.id, { revision: stagedC.revision, name: 'Saved C' });
  const renamedItem = renamed.connectors.find((one) => one.id === draftC.id);
  assert.equal(renamedItem.onboardingDraft, false);
  assert.equal(renamedItem.onboardingActive, false);
});

test('inFlightSignIns ref-counting blocks draft removal during startup and survives overlapping sign-in failure', async () => {
  let signInStarted;
  const startedPromise = new Promise((resolve) => { signInStarted = resolve; });
  let finishSignIn;
  const finishPromise = new Promise((resolve) => { finishSignIn = resolve; });
  const authProvider = {
    state: async () => ({ signedIn: false, needsSignIn: true, issuer: '', clientId: '', expiresAt: 0, signedOut: false }),
    signIn: async (_item, { beforeCommit } = {}) => {
      signInStarted();
      await finishPromise;
      if (beforeCommit) await beforeCommit({ accountGeneration: 1 });
      return { ok: true, authGeneration: 1 };
    },
  };
  const service = createConnectorService({ registry: newRegistry({ authProvider }), authProvider });
  const staged = await service.add({
    name: 'Draft Concurrent',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    authType: 'oauth',
    onboardingDraft: true,
  });
  const draft = staged.connectors.find((one) => one.name === 'Draft Concurrent');

  // Delay storage read during signIn startup so we verify the synchronous guard blocks remove() immediately.
  const realGet = globalThis.chrome.storage.local.get;
  let releaseRead;
  let readHeld = false;
  const readPromise = new Promise((resolve) => { releaseRead = resolve; });
  globalThis.chrome.storage.local.get = async (keys) => {
    if (!readHeld && [].concat(keys).includes('connectors')) {
      readHeld = true;
      await readPromise;
    }
    return realGet(keys);
  };
  let firstSignIn;
  try {
    firstSignIn = service.signIn(draft.id, { onboardingLease: staged.onboardingLease });
    // Immediately after synchronous startup of signIn (before storage read resolves), draft removal is rejected.
    await assert.rejects(
      () => service.remove(draft.id, staged.revision, { onlyOnboardingDraft: true, onboardingLease: staged.onboardingLease }),
      (err) => err?.code === 'not-draft',
    );
    releaseRead();
    await startedPromise;
  } finally {
    globalThis.chrome.storage.local.get = realGet;
  }

  // An overlapping foreign sign-in fails on lease check without decrementing the first call's guard to 0.
  await assert.rejects(
    () => service.signIn(draft.id, { onboardingLease: 'foreign-lease' }),
    (err) => err?.code === 'sign-in-running',
  );
  await assert.rejects(
    () => service.remove(draft.id, staged.revision, { onlyOnboardingDraft: true, onboardingLease: staged.onboardingLease }),
    (err) => err?.code === 'not-draft',
  );

  finishSignIn();
  await firstSignIn;
  assert.equal((await service.list()).connectors.find((one) => one.id === draft.id)?.onboardingDraft, false);
});

test('a plain removal does not delete a draft that is being set up', async () => {
  const account = { signedIn: false, signedOut: false, failState: false };
  const authProvider = {
    state: async () => ({
      method: 'oauth',
      signedIn: account.signedIn,
      needsSignIn: !account.signedIn,
      signedOut: account.signedOut,
      issuer: 'https://auth.acme.test',
      clientId: 'client-1',
      expiresAt: 0,
      email: 'token@acme.test',
    }),
    secretsFor: async () => [],
    signIn: async (_item, { beforeCommit } = {}) => {
      account.signedIn = true;
      account.signedOut = false;
      if (beforeCommit) await beforeCommit({ accountGeneration: 1 });
      return { ok: true, authGeneration: 1 };
    },
    signOut: async () => { account.signedIn = false; account.signedOut = true; },
  };
  const registry = newRegistry({ authProvider });
  const service = createConnectorService({ registry, authProvider });

  // A panel that does not own the setup asks for the removal of the draft the
  // way it asks for the removal of any other connector.
  const stagedA = await service.add({
    name: 'Draft A',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    authType: 'oauth',
    onboardingDraft: true,
  });
  const draftA = stagedA.connectors.find((one) => one.name === 'Draft A');
  assert.equal(draftA.onboardingActive, true);
  await assert.rejects(
    () => service.remove(draftA.id, stagedA.revision),
    (err) => err?.code === 'being-set-up',
  );
  assert.equal((await service.list()).connectors.some((one) => one.id === draftA.id), true, 'the draft the sign-in needs is still there');

  // The panel that owns the setup removes it through the draft path, with its lease.
  await service.remove(draftA.id, stagedA.revision, { onlyOnboardingDraft: true, onboardingLease: stagedA.onboardingLease });
  assert.equal((await service.list()).connectors.some((one) => one.id === draftA.id), false);

  // A connector that is not a draft is removed by a plain request.
  const manual = await service.add({ name: 'Manual', address: 'https://mcp.example.com/mcp', authType: 'bearer', token: 'tok' });
  const item = manual.connectors.find((one) => one.name === 'Manual');
  await service.remove(item.id, manual.revision);
  assert.equal((await service.list()).connectors.some((one) => one.id === item.id), false);
});
