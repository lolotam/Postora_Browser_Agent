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
const { startFakeMcpServer } = await import('./helpers/fake-mcp-server.js');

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

test('the list of the page never holds a key', async () => {
  const service = newService();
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
