// The sign-in of a connector: the keys, the OAuth flow and the record of a
// sign-in.
//
// The flow is tested against a fake authorization server that runs on the
// computer itself. No test here reaches the internet.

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

const { createAuthProvider } = await import('../src/connectors/auth.js');
const { deleteAuthRecord, invalidationOf, readAuthRecord, signOutAuth } = await import('../src/connectors/auth-store.js');
const { canonicalUri, privateAddressKind } = await import('../src/connectors/oauth.js');
const { endpointHash } = await import('../src/connectors/model.js');
const {
  addConnector,
  readConnectors,
  removeConnector,
  setConnectorEnabled,
  updateConnector,
} = await import('../src/connectors/store.js');
const { createConnectorRegistry } = await import('../src/connectors/registry.js');
const { startFakeOAuthServer } = await import('./helpers/fake-oauth-server.js');

/** A clock a test can move by hand. */
function fakeClock(start = 1_700_000_000_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

/** A step a test holds open, and the function that lets it go. */
function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * The sign-in of the test. The window of the sign-in is answered by the
 * fake server, and every address is confirmed.
 */
function newProvider(over = {}) {
  const asked = [];
  const provider = createAuthProvider({
    fetch: globalThis.fetch,
    launchWebAuthFlow: async ({ url }) => {
      const response = await fetch(url);
      const body = await response.json();
      return body.url;
    },
    getRedirectUrl: (path) => `https://extension.test/${path}`,
    confirm: async (info) => {
      asked.push(info);
      return true;
    },
    ...over,
  });
  return { provider, asked };
}

/** A connector of the store, switched on, with a sign-in of its own. */
async function oauthConnector(url, over = {}) {
  const { revision, item } = await addConnector({
    name: 'Acme',
    kind: 'remote',
    remote: { url },
    auth: { type: 'oauth' },
    ...over,
  });
  await setConnectorEnabled(item.id, true, { revision });
  return (await readConnectors()).items.find((one) => one.id === item.id);
}

/** The servers of the tests, closed when the run is over. */
const servers = [];
after(async () => {
  for (const server of servers) await server.close();
});

/** A fake server that is closed when the run is over. */
async function fakeServer(options = {}) {
  const server = await startFakeOAuthServer(options);
  servers.push(server);
  return server;
}

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});

// --- the discovery -----------------------------------------------------------

test('a private address is named as one, and a public name is not', () => {
  assert.equal(privateAddressKind('localhost'), 'loopback');
  assert.equal(privateAddressKind('127.0.0.1'), 'loopback');
  assert.equal(privateAddressKind('::1'), 'loopback');
  assert.equal(privateAddressKind('10.1.2.3'), 'private-ip');
  assert.equal(privateAddressKind('172.16.0.1'), 'private-ip');
  assert.equal(privateAddressKind('192.168.1.5'), 'private-ip');
  assert.equal(privateAddressKind('169.254.1.1'), 'private-ip');
  assert.equal(privateAddressKind('fd00::1'), 'private-ip');
  assert.equal(privateAddressKind('printer.local'), 'local-name');
  assert.equal(privateAddressKind('fileserver'), 'single-label');
  assert.equal(privateAddressKind('mcp.example.com'), '');
  assert.equal(privateAddressKind('8.8.8.8'), '');
  assert.equal(privateAddressKind(''), '');
});

test('a public server whose metadata points at an internal address is stopped before any request', async () => {
  const internal = await fakeServer();
  const asked = [];
  // The public server is answered by a stub, so no test reaches the internet.
  const stubFetch = async (input, init) => {
    const url = new URL(String(input));
    asked.push(url.href);
    if (url.hostname !== 'mcp.example.com') return fetch(input, init);
    if (url.pathname.includes('/.well-known/oauth-protected-resource')) {
      return new Response(JSON.stringify({
        resource: 'https://mcp.example.com/mcp',
        authorization_servers: [internal.issuer],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('', {
      status: 401,
      headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"' },
    });
  };
  const { provider } = newProvider({ fetch: stubFetch, confirm: async () => false });
  const item = {
    id: 'c_public00001',
    kind: 'remote',
    remote: { url: 'https://mcp.example.com/mcp' },
    auth: { type: 'oauth', token: '', headers: {}, env: {} },
  };

  await assert.rejects(provider.signIn(item), (error) => error.code === 'needs-approval');

  assert.deepEqual(internal.state.requests, [], 'the internal address got no request at all');
  assert.ok(!asked.some((url) => url.includes('127.0.0.1')), 'the internal address was never asked for');
});

test('the discovery finds the sign-in server of the metadata of the resource', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await provider.signIn(item);

  const record = await readAuthRecord(item.id);
  assert.equal(record.issuer, server.issuer, 'the issuer is the one of the sign-in server');
  assert.notEqual(record.issuer, item.remote.url, 'the issuer is not the address of the MCP server');
  assert.ok(server.state.metadata.includes('/.well-known/oauth-protected-resource/mcp'));
  assert.ok(server.state.metadata.includes('/.well-known/oauth-authorization-server'));
});

test('a sign-in server that names another issuer is refused', async () => {
  const server = await fakeServer({ metadataIssuer: 'http://127.0.0.1:1/other' });
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await assert.rejects(provider.signIn(item), (error) => error.code === 'issuer-mismatch');
  assert.equal(server.state.tokens.length, 0, 'no token was asked for');
});

test('a sign-in server that says nothing about the secure code check is refused', async () => {
  const server = await fakeServer({ noPkce: true });
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await assert.rejects(provider.signIn(item), (error) => error.code === 'no-pkce');
  assert.equal(server.state.authorizations.length, 0, 'the user was not sent to the sign-in');
});

test('a sign-in that comes back with another state is refused', async () => {
  const server = await fakeServer({ wrongState: true });
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await assert.rejects(provider.signIn(item), (error) => error.code === 'bad-state');
  assert.equal(server.state.tokens.length, 0, 'no token was exchanged');
  assert.equal(await readAuthRecord(item.id), null, 'no record of a sign-in was left');
});

// --- the requests of the flow ------------------------------------------------

test('the resource parameter is in the authorization request and in the token request', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await provider.signIn(item);

  const authorization = server.state.authorizations[0];
  const token = server.state.tokens[0];
  assert.equal(authorization.response_type, 'code');
  assert.equal(authorization.resource, server.url, 'the resource is in the authorization request');
  assert.equal(token.resource, server.url, 'the resource is in the token request');
  assert.equal(token.grant_type, 'authorization_code');
  assert.ok(authorization.client_id, 'the client id is in the authorization request');
  assert.equal(token.client_id, authorization.client_id);
  assert.equal(server.state.registrations.length, 1, 'the client registered itself');
});

test('the sign-in uses PKCE with S256 and the verifier never leaves the extension', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await provider.signIn(item);

  const authorization = server.state.authorizations[0];
  const token = server.state.tokens[0];
  assert.equal(authorization.code_challenge_method, 'S256');
  assert.ok(authorization.code_challenge, 'the challenge is in the authorization request');
  assert.ok(token.code_verifier, 'the verifier is in the token request');
  assert.notEqual(token.code_verifier, authorization.code_challenge, 'the challenge is not the verifier');
});

test('a server that registers no client needs a client id from the user', async () => {
  const server = await fakeServer({ registration: false });
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  await assert.rejects(provider.signIn(item), (error) => error.code === 'client-id-needed');

  // With a client id of the user the sign-in goes on.
  await provider.signIn(item, { clientId: 'client_of_the_user' });
  assert.equal(server.state.authorizations[0].client_id, 'client_of_the_user');
  assert.equal(server.state.registrations.length, 0, 'nothing was registered');
});

// --- the secret address of the connector -------------------------------------

test('an address the user calls a secret is not given to the sign-in server as the resource', async () => {
  const server = await fakeServer();
  server.config.resource = `${server.url}/private-path`;
  const { provider } = newProvider({
    confirm: async ({ kind }) => kind !== 'secret-resource',
  });
  const item = await oauthConnector(`${server.url}/private-path`, {
    remote: { url: `${server.url}/private-path`, secretAddress: true },
  });

  await provider.signIn(item);

  const origin = new URL(server.url).origin;
  assert.equal(server.state.authorizations[0].resource, origin, 'only the origin is given');
  assert.equal(server.state.tokens[0].resource, origin, 'only the origin is given');
  assert.ok(!JSON.stringify(server.state.authorizations).includes('private-path'), 'the secret part is not given');
});

test('the user may confirm that the whole address is given as the resource', async () => {
  const server = await fakeServer();
  server.config.resource = `${server.url}/private-path`;
  const { provider, asked } = newProvider();
  const item = await oauthConnector(`${server.url}/private-path`, {
    remote: { url: `${server.url}/private-path`, secretAddress: true },
  });

  await provider.signIn(item);

  assert.equal(server.state.authorizations[0].resource, `${server.url}/private-path`);
  assert.ok(asked.some((info) => info.kind === 'secret-resource'), 'the user was asked about the secret address');
});

test('the consent of a secret address names the server that would get it', async () => {
  const server = await fakeServer();
  server.config.resource = `${server.url}/private-path`;
  const { provider, asked } = newProvider();
  const item = await oauthConnector(`${server.url}/private-path`, {
    remote: { url: `${server.url}/private-path`, secretAddress: true },
  });

  await provider.signIn(item);

  const consent = asked.find((info) => info.kind === 'secret-resource');
  assert.ok(consent, 'the user was asked about the secret address');
  assert.equal(consent.recipient, server.issuer, 'the consent names the sign-in server');
  assert.equal(consent.url, `${server.url}/private-path`, 'the consent names the address');
});

test('the consent of a secret address is asked again for another sign-in server', async () => {
  const server = await fakeServer();
  const other = await fakeServer();
  server.config.resource = `${server.url}/private-path`;
  const { provider, asked } = newProvider();
  const item = await oauthConnector(`${server.url}/private-path`, {
    remote: { url: `${server.url}/private-path`, secretAddress: true },
  });

  await provider.signIn(item);
  const first = asked.filter((info) => info.kind === 'secret-resource');
  assert.equal(first.length, 1);

  // The same address, but another sign-in server: the user is asked again,
  // because the other server would get the address.
  server.config.authorizationServers = [other.issuer];
  await provider.signIn(item);

  const consents = asked.filter((info) => info.kind === 'secret-resource');
  assert.equal(consents.length, 2, 'the user was asked again');
  assert.equal(consents[0].recipient, server.issuer);
  assert.equal(consents[1].recipient, other.issuer, 'the second consent names the other server');
});

// --- the record of a sign-in -------------------------------------------------

test('a record that does not belong to the connector is dropped', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  // A record of another endpoint is of no use for this connector.
  const record = await readAuthRecord(item.id);
  local[`connectorAuth.${item.id}`] = { ...record, endpointHash: 'sha256:another-endpoint' };

  const credential = await provider.credential(item);
  assert.equal(credential.signedIn, false, 'the token of the record is not used');
  assert.deepEqual(credential.headers, []);
  assert.equal(await readAuthRecord(item.id), null, 'the record is dropped');

  // A record of another shape is dropped as well.
  local[`connectorAuth.${item.id}`] = { generation: 1, credential: { access: 'old-shape' } };
  const other = await provider.credential(item);
  assert.equal(other.signedIn, false);
  assert.equal(await readAuthRecord(item.id), null);
});

// --- the refresh -------------------------------------------------------------

test('an expired token is refreshed once when two calls arrive together', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  assert.equal(server.state.tokens.length, 1, 'the sign-in asked for a token once');

  // The token is at the end of its life.
  clock.advance(3700 * 1000);

  const [first, second] = await Promise.all([provider.credential(item), provider.credential(item)]);

  assert.equal(server.state.tokens.length, 2, 'the token was refreshed once');
  assert.equal(server.state.tokens[1].grant_type, 'refresh_token');
  assert.equal(first.signedIn, true);
  assert.equal(second.signedIn, true);
  assert.equal(first.headers[0].value, second.headers[0].value, 'both calls use the same token');
  assert.equal(first.headers[0].value, `Bearer ${server.state.issued[1].access}`);
});

test('a refresh that fails does not try again and leaves the connector asking to sign in again', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600, refreshFails: true });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  clock.advance(3700 * 1000);

  const failed = await provider.credential(item);
  assert.equal(failed.signedIn, false, 'the sign-in is over');
  assert.equal(server.state.tokens.length, 2, 'the refresh was tried once');

  const state = await provider.state(item);
  assert.equal(state.signedIn, false);
  assert.equal(state.needsSignIn, true, 'the connector asks to sign in again');

  const again = await provider.credential(item);
  assert.equal(again.signedIn, false);
  assert.equal(server.state.tokens.length, 2, 'the refresh did not try again');
});

test('a refresh does not use another token endpoint that a rediscovery names', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  const stored = await readAuthRecord(item.id);

  // The metadata of the sign-in names another token endpoint.
  server.config.tokenEndpoint = 'http://127.0.0.1:1/token';
  clock.advance(3700 * 1000);

  const result = await provider.credential(item);
  assert.equal(result.signedIn, false, 'the refresh is refused');
  assert.equal(server.state.tokens.length, 1, 'no token was asked for the other endpoint');
  assert.equal((await readAuthRecord(item.id))?.tokens, null, 'the sign-in is over');
  assert.notEqual(stored.tokenEndpoint, 'http://127.0.0.1:1/token');
});

// --- signing out and editing the address -------------------------------------

test('signing out leaves no token behind', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  assert.ok((await readAuthRecord(item.id)).tokens.access, 'the sign-in has a token');

  await provider.signOut(item);

  const record = await readAuthRecord(item.id);
  assert.equal(record.tokens, null, 'the record has no token any more');
  const credential = await provider.credential(item);
  assert.equal(credential.signedIn, false);
  assert.deepEqual(credential.headers, []);
});

test('an endpoint edit clears the key of the connector and the record of the sign-in', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url, { auth: { type: 'oauth', token: '', headers: {}, env: {} } });
  await provider.signIn(item);
  assert.ok(local[`connectorAuth.${item.id}`], 'the sign-in has a record');

  const { revision } = await readConnectors();
  const changed = await updateConnector(item.id, { remote: { url: 'https://other.example.com/mcp' } }, { revision });

  assert.equal(local[`connectorAuth.${item.id}`], undefined, 'the record of the old address is gone');
  assert.equal(changed.item.auth.token, '', 'the key of the old address is gone');
});

test('removing a connector takes its sign-in with it', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  assert.ok(local[`connectorAuth.${item.id}`], 'the sign-in has a record');

  const { revision } = await readConnectors();
  await removeConnector(item.id, { revision });

  assert.equal(local[`connectorAuth.${item.id}`], undefined, 'the record of the removed connector is gone');
});

// --- the whole flow ----------------------------------------------------------

test('a fake sign-in server signs in, calls a tool, refreshes and signs out', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  const registry = createConnectorRegistry({ authProvider: provider, now: clock.now });
  try {
    await registry.refresh({});
    const state = registry.state();
    assert.equal(state.connectors[0].status, 'review', 'the list of the tools waits for the user');
    await registry.approveList(item.id, state.connectors[0].reviewId);
    assert.equal(registry.state().connectors[0].status, 'ready');

    // A tool of the connector is called with the token of the sign-in.
    const result = await registry.callTool(item.id, 'echo', { text: 'hello' });
    assert.match(JSON.stringify(result.result), /Called echo/);
    assert.ok(server.state.accepted.length >= 1, 'the call carried the token');
    assert.ok(
      server.state.accepted.every((token) => token === server.state.issued[0].access),
      'every request carried the token of the sign-in',
    );

    // The token is refreshed when it is at the end of its life.
    clock.advance(3700 * 1000);
    await registry.callTool(item.id, 'echo', { text: 'again' });
    assert.equal(server.state.tokens.length, 2, 'the token was refreshed');
    assert.equal(server.state.accepted.at(-1), server.state.issued[1].access, 'the call carried the new token');

    // The token is in no tool definition and in no result.
    const token = server.state.issued[1].access;
    assert.ok(!JSON.stringify(registry.definitions()).includes(token), 'the token is in no tool definition');
    assert.ok(!JSON.stringify(registry.state()).includes(token), 'the token is in no state of the connector');
    assert.ok(!JSON.stringify(result).includes(token), 'the token is in no result');
  } finally {
    await registry.close();
  }

  // Signing out leaves no token behind.
  await provider.signOut(item);
  assert.equal((await readAuthRecord(item.id)).tokens, null);
});

test('the token is in no log line', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const name of Object.keys(original)) {
    console[name] = (...args) => lines.push(args.map((entry) => String(entry)).join(' '));
  }
  let token = '';
  try {
    await provider.signIn(item);
    const credential = await provider.credential(item);
    token = credential.headers[0]?.value.replace('Bearer ', '') ?? '';
    const record = await readAuthRecord(item.id);
    assert.equal(record.tokens.access, token, 'the token of the record is the token of the request');
  } finally {
    for (const [name, fn] of Object.entries(original)) console[name] = fn;
  }
  assert.ok(token, 'the sign-in gave a token');
  assert.ok(!lines.join('\n').includes(token), 'the token is in no log line');
});

test('a private address written as a mapped IPv6 in hexadecimal is still private', async () => {
  const { privateAddressKind } = await import('../src/connectors/oauth.js');
  assert.notEqual(privateAddressKind(new URL('https://[::ffff:127.0.0.1]/').hostname), '');
  assert.notEqual(privateAddressKind(new URL('https://[::ffff:10.0.0.5]/').hostname), '');
  assert.equal(privateAddressKind('example.com'), '');
});

test('a trailing dot does not hide a private name, and a public IPv6 is public', async () => {
  const { privateAddressKind, checkDiscoveredAddress } = await import('../src/connectors/oauth.js');
  assert.notEqual(privateAddressKind('localhost.'), '');
  assert.notEqual(privateAddressKind('printer.local.'), '');
  assert.equal(privateAddressKind(new URL('https://[2606:4700:4700::1111]/').hostname), '');
  // An approved private network is still not an approval for plain http.
  await assert.rejects(checkDiscoveredAddress('http://192.168.1.5/token', { confirm: async () => true }), { code: 'invalid-url' });
  await assert.doesNotReject(checkDiscoveredAddress('http://127.0.0.1/token', { confirm: async () => true }));
});

test('the callback of another issuer is refused', async () => {
  const { parseAuthorizationCallback } = await import('../src/connectors/oauth.js');
  const url = 'https://ext.example/mcp/callback?code=abc&state=s1&iss=https%3A%2F%2Fevil.example';
  assert.throws(
    () => parseAuthorizationCallback(url, { expectedState: 's1', redirectUri: 'https://ext.example/mcp/callback', expectedIssuer: 'https://good.example' }),
    { code: 'bad-callback' },
  );
});

test('an exchange or a refresh result older than the sign-in is dropped', async () => {
  const { writeAuthRecord, deleteAuthRecord } = await import('../src/connectors/auth-store.js');
  await writeAuthRecord('c_gen000000001', { connectorId: 'c_gen000000001' });
  await deleteAuthRecord('c_gen000000001');
  await assert.rejects(
    writeAuthRecord('c_gen000000001', { connectorId: 'c_gen000000001' }, { expectedGeneration: 1 }),
    { code: 'generation-changed' },
  );
});

test('a refresh in the background asks nobody and trusts only the sign-in server of the record', async () => {
  // The shape of the rule: only the origins the user already agreed to are allowed.
  const { checkDiscoveredAddress } = await import('../src/connectors/oauth.js');
  const allowed = async (info) => new URL(info.url).origin === 'http://127.0.0.1:9999';
  await assert.doesNotReject(checkDiscoveredAddress('http://127.0.0.1:9999/token', { confirm: allowed }));
  await assert.rejects(checkDiscoveredAddress('http://127.0.0.1:1111/token', { confirm: allowed }), { code: 'needs-approval' });
});

// --- the generation of the account ------------------------------------------

test('the caller is asked once the code was exchanged and the record of the new account is stored', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  const seen = [];
  const remember = async (next) => {
    seen.push({ tokens: server.state.tokens.length, record: await readAuthRecord(item.id), next });
  };

  const first = await provider.signIn(item, { beforeCommit: remember });

  assert.equal(seen.length, 1, 'the caller was asked once');
  assert.equal(seen[0].tokens, 1, 'the code was exchanged for tokens before it');
  assert.equal(seen[0].record.generation, 1, 'the record of the new account is stored when it is asked');
  assert.equal(seen[0].record.accountGeneration, 1);
  assert.equal(seen[0].next.accountGeneration, 1, 'and the stored record is the one it is given');
  assert.equal(first.authGeneration, 1, 'the first account of a connector is generation 1');

  // A second sign-in: the caller is asked with the record of the second
  // account already stored, so a result that is refused never clears
  // anything of the first one.
  await provider.signIn(item, { beforeCommit: remember });

  assert.equal(seen.length, 2, 'the caller was asked again');
  assert.equal(seen[1].tokens, 2, 'the second code was exchanged before it');
  assert.equal(seen[1].record.generation, 2);
  assert.equal(seen[1].record.accountGeneration, 2, 'and the second account is the one that is stored');
  assert.equal(seen[1].next.accountGeneration, 2);
});

test('a sign-in that fails is never asked to clear what the caller keeps for the old account', async () => {
  const server = await fakeServer({ wrongState: true });
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  let asked = 0;

  await assert.rejects(
    provider.signIn(item, { beforeCommit: async () => { asked += 1; } }),
    (error) => error.code === 'bad-state',
  );

  assert.equal(asked, 0, 'nothing was cleared for a flow that failed');
  assert.equal(await readAuthRecord(item.id), null, 'and no record of a sign-in was left');
});

test('a sign-in and a sign-out move the generation of the account on', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  const plain = { id: 'c_plain000001', kind: 'remote', remote: { url: server.url }, auth: { type: 'none', token: '', headers: {}, env: {} } };
  assert.equal((await provider.state(item)).authGeneration, 0, 'a connector that never signed in has no account');
  assert.equal((await provider.state(plain)).authGeneration, 0, 'and neither has one that signs in with nothing');

  const first = await provider.signIn(item);
  assert.equal(first.authGeneration, 1, 'the first sign-in is the first account');
  assert.equal((await provider.state(item)).authGeneration, 1);

  await provider.signOut(item);
  assert.equal((await provider.state(item)).authGeneration, 2, 'signing out ends that account');

  const second = await provider.signIn(item);
  assert.equal(second.authGeneration, 3, 'and the next sign-in is another account');
  assert.equal((await provider.state(item)).authGeneration, 3);
});

test('a refresh in the background is the same account, so the generation does not move', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  const first = await provider.signIn(item);
  const before = await provider.state(item);
  assert.equal(before.authGeneration, first.authGeneration);

  // The token is at the end of its life, so the next call refreshes it.
  clock.advance(3700 * 1000);
  const credential = await provider.credential(item);
  assert.equal(credential.signedIn, true, 'the token was refreshed');
  assert.equal(server.state.tokens.length, 2, 'the sign-in server was asked for a new token');

  const after = await provider.state(item);
  assert.equal(after.signedIn, true);
  assert.equal(after.authGeneration, before.authGeneration, 'a refresh in the background is not another account');
});

test('a refresh that fails after another account signed in does not sign that account out', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const held = gate();
  let reached;
  const atToken = new Promise((resolve) => { reached = resolve; });
  const { provider } = newProvider({
    now: clock.now,
    fetch: async (input, init) => {
      if (String(init?.body ?? '').includes('grant_type=refresh_token')) {
        reached();
        await held.promise;
        // The server refuses the refresh of the first account.
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return fetch(input, init);
    },
  });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  clock.advance(3700 * 1000);

  // The refresh of the first account is on its way, and the second account
  // signs in while it is.
  const refreshing = provider.credential(item);
  await atToken;
  await provider.signIn(item);
  const secondToken = server.state.issued.at(-1).access;

  held.open();
  const failed = await refreshing;
  assert.equal(failed.signedIn, false, 'the refresh of the first account failed');

  const state = await provider.state(item);
  assert.equal(state.signedIn, true, 'the account that signed in meanwhile stays signed in');
  assert.equal(state.authGeneration, 2, 'and it is the second account');
  const credential = await provider.credential(item);
  assert.equal(credential.signedIn, true);
  assert.equal(credential.headers[0].value, `Bearer ${secondToken}`, 'with the token of the second account');
  assert.ok((await readAuthRecord(item.id)).tokens?.access, 'the record still holds a token');
});

test('a refresh that comes back after another account signed in is dropped, and that account stays', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const held = gate();
  let reached;
  const atToken = new Promise((resolve) => { reached = resolve; });
  const { provider } = newProvider({
    now: clock.now,
    fetch: async (input, init) => {
      if (String(init?.body ?? '').includes('grant_type=refresh_token')) {
        reached();
        await held.promise;
      }
      return fetch(input, init);
    },
  });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  clock.advance(3700 * 1000);

  const refreshing = provider.credential(item);
  await atToken;
  await provider.signIn(item);
  const secondToken = server.state.issued.at(-1).access;

  held.open();
  const late = await refreshing;
  assert.equal(late.signedIn, false, 'the answer of the refresh of the first account is dropped');

  const state = await provider.state(item);
  assert.equal(state.signedIn, true, 'the account that signed in meanwhile stays signed in');
  assert.equal(state.authGeneration, 2);
  const credential = await provider.credential(item);
  assert.equal(credential.headers[0].value, `Bearer ${secondToken}`, 'with the token of the second account');
});

test('a refresh in the background while the sign-in window is open does not cost the user the sign-in', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const held = gate();
  let opened;
  const windowOpen = new Promise((resolve) => { opened = resolve; });
  let holdWindow = false;
  const { provider } = newProvider({
    now: clock.now,
    launchWebAuthFlow: async ({ url }) => {
      if (holdWindow) {
        opened();
        await held.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  clock.advance(3700 * 1000);

  // The window of the second sign-in is open.
  holdWindow = true;
  let asked = 0;
  const signingIn = provider.signIn(item, { beforeCommit: async () => { asked += 1; } });
  await windowOpen;

  // The token of the first account is at the end of its life, and it is
  // refreshed while the user is still signing in.
  const refreshed = await provider.credential(item);
  assert.equal(refreshed.signedIn, true, 'the token of the first account was refreshed');
  const during = await readAuthRecord(item.id);
  assert.equal(during.generation, 2, 'the record moved on');
  assert.equal(during.accountGeneration, 1, 'but it is still the first account');

  held.open();
  const result = await signingIn;
  assert.equal(result.signedIn, true, 'the sign-in went through');
  assert.equal(result.authGeneration, 2);
  assert.equal(asked, 1, 'and the caller was asked once, when the record was stored');
  assert.equal((await readAuthRecord(item.id)).accountGeneration, 2);
});

test('a sign-out while the sign-in window is open refuses the result, and nothing is cleared', async () => {
  const server = await fakeServer();
  const held = gate();
  let opened;
  const windowOpen = new Promise((resolve) => { opened = resolve; });
  let holdWindow = false;
  const { provider } = newProvider({
    launchWebAuthFlow: async ({ url }) => {
      if (holdWindow) {
        opened();
        await held.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  holdWindow = true;
  let asked = 0;
  const signingIn = provider.signIn(item, { beforeCommit: async () => { asked += 1; } });
  await windowOpen;

  // Another panel signs the connector out while the window is open: the
  // record of the sign-in goes, and the attempt of this flow — which lives in
  // the memory of this worker — is still there.
  await signOutAuth(item.id);

  held.open();
  await assert.rejects(signingIn, (error) => error.code === 'generation-changed');
  assert.equal(asked, 0, 'nothing was cleared for a result that was refused');
  const record = await readAuthRecord(item.id);
  assert.equal(record.tokens, null, 'the connector stays signed out');
  assert.equal(record.accountGeneration, 2);
  assert.equal((await provider.state(item)).signedIn, false);
});

test('a credential that was decided for one account is refused once another account signed in', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  const first = await provider.credential(item, { expectedAuthGeneration: 1 });
  assert.equal(first.signedIn, true, 'the credential of the first account is handed out for the first account');
  assert.equal(first.headers[0].value, `Bearer ${server.state.issued[0].access}`);

  await provider.signIn(item);

  const stale = await provider.credential(item, { expectedAuthGeneration: 1 });
  assert.equal(stale.signedIn, false, 'the credential of the second account is not handed out for the first');
  assert.deepEqual(stale.headers, []);
  assert.equal(stale.error, 'The sign-in of this connector changed.');

  const second = await provider.credential(item, { expectedAuthGeneration: 2 });
  assert.equal(second.signedIn, true);
  assert.equal(second.headers[0].value, `Bearer ${server.state.issued[1].access}`, 'the second account gets its own');
});

test('a token that was refused for one account does not sign the next account out', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  await provider.signIn(item);

  await provider.invalidate(item, { expectedAuthGeneration: 1 });

  const state = await provider.state(item);
  assert.equal(state.signedIn, true, 'the second account keeps its sign-in');
  assert.equal(state.authGeneration, 2);

  await provider.invalidate(item, { expectedAuthGeneration: 2 });
  assert.equal((await provider.state(item)).signedIn, false, 'a refusal of the second account ends it');
});

test('a sign-in asks for the scopes the sign-in server offers when the protected resource names none', async () => {
  const server = await fakeServer({ scopes: ['accounts:read', 'posts:read'], resourceScopes: null, challengeScopes: null });
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);

  const signed = await provider.signIn(item);

  assert.equal(signed.signedIn, true);
  const asked = server.state.authorizations.at(-1);
  assert.equal(asked.scope, 'accounts:read posts:read', 'the sign-in asks for what the sign-in server offers');
  const record = await readAuthRecord(item.id);
  assert.equal(record.scopes, 'accounts:read posts:read', 'and the record keeps what was asked for');
});

test('a refresh renews the token of a connector whose address is not the address of the sign-in server', async () => {
  const clock = fakeClock();
  // The connector lives on one site and the sign-in server on another: the
  // metadata of the protected resource is read again from the site of the
  // connector, which is not the site of the sign-in.
  const auth = await fakeServer({ expiresIn: 3600 });
  const resource = await fakeServer({ authorizationServers: [auth.issuer], expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(resource.url);
  await provider.signIn(item);

  clock.advance(3700 * 1000);
  const refreshed = await provider.credential(item);

  assert.equal(refreshed.signedIn, true, 'the token is renewed without asking the user');
  assert.equal(refreshed.headers[0].value, `Bearer ${auth.state.issued.at(-1).access}`);
  assert.equal((await provider.state(item)).signedIn, true);
});

test('a late 401 for a refreshed token does not sign out the replacement token of the same account', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  const stale = await provider.credential(item);
  assert.equal(stale.signedIn, true);
  assert.equal(stale.authGeneration, 1);
  assert.ok(Number.isSafeInteger(stale.recordGeneration), 'credential carries the record generation');

  clock.advance(3700 * 1000);
  const refreshed = await provider.credential(item);
  assert.equal(refreshed.signedIn, true);
  assert.equal(refreshed.authGeneration, 1);
  assert.notEqual(refreshed.recordGeneration, stale.recordGeneration, 'refresh writes a newer record generation');

  await provider.invalidate(item, {
    expectedAuthGeneration: stale.authGeneration,
    expectedRecordGeneration: stale.recordGeneration,
  });

  const state = await provider.state(item);
  assert.equal(state.signedIn, true, 'the refreshed token stays signed in');
  assert.equal(state.authGeneration, 1);

  await provider.invalidate(item, {
    expectedAuthGeneration: refreshed.authGeneration,
    expectedRecordGeneration: refreshed.recordGeneration,
  });
  assert.equal((await provider.state(item)).signedIn, false, 'a refusal for the current token signs out');
});

// --- the upgrade, a dropped record and the refresh of another account -------

test('a sign-in of the old shape keeps its approval across the upgrade and its refreshes, and the next account is reviewed from the start', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  const registry = createConnectorRegistry({ authProvider: provider, now: clock.now });
  try {
    // The record of a connector that signed in before the generation of the
    // account existed: a generation of its own, and no account at all.
    local[`connectorAuth.${item.id}`] = {
      version: 1,
      connectorId: item.id,
      generation: 2,
      resource: canonicalUri(item.remote.url),
      resourceFull: canonicalUri(item.remote.url),
      resourceConfirmed: true,
      issuer: server.issuer,
      clientId: 'client_of_the_test',
      endpointHash: await endpointHash(item),
      tokenEndpoint: `${server.issuer}/token`,
      authorizationEndpoint: `${server.issuer}/authorize`,
      scopes: 'files:read',
      tokens: {
        access: 'access_of_the_old_shape',
        refresh: 'refresh_of_the_old_shape',
        expiresAt: clock.now() + 3600 * 1000,
        email: 'old@acme.test',
      },
      signedOut: false,
    };
    // The approval of that account, and the mode the user chose for its tool,
    // carry no account either.
    await registry.refresh({});
    const shown = registry.state().connectors[0];
    assert.equal(shown.status, 'review', 'nothing is approved in this worker yet');
    const { revision } = await readConnectors();
    await updateConnector(item.id, {
      pinned: { fingerprint: shown.fingerprint, approvedAt: 1, tools: { echo: { enabled: true, access: 'write' } } },
      toolPrefs: { echo: { enabled: true, access: 'write', reference: shown.fingerprint, mode: 'needs-approval' } },
    }, { revision });

    await registry.refresh({});
    const ready = registry.state().connectors[0];
    assert.equal(ready.approved, true, 'the approval of the old shape is still an approval');
    assert.equal(ready.status, 'ready');
    assert.equal(
      ready.tools.find((tool) => tool.protocolName === 'echo')?.permission,
      'needs-approval',
      'and the mode the user chose for its tool is kept',
    );

    // A refresh in the background is not another account: nothing of the
    // approval may go because the token was renewed.
    clock.advance(3700 * 1000);
    const refreshed = await provider.credential(item);
    assert.equal(refreshed.signedIn, true, 'the token of the old record is refreshed');
    const during = await readAuthRecord(item.id);
    assert.equal(during.generation, 3, 'the record moved on');
    assert.equal(during.accountGeneration, 0, 'but no account was invented for a record of the old shape');
    assert.equal((await provider.state(item)).authGeneration, 0);
    await registry.refresh({});
    const afterRefresh = registry.state().connectors[0];
    assert.equal(afterRefresh.approved, true, 'the approval is still there after the refresh');
    assert.equal(afterRefresh.status, 'ready');

    // The next account is numbered past everything the record of the old
    // shape went through, and it is reviewed from the start.
    const next = await provider.signIn(item);
    assert.ok(next.authGeneration > 2, 'the next account is not the account of the old record');
    assert.equal(next.authGeneration, 4, 'the refresh moved the record to generation 3, and the next account is past it');
    await registry.refresh({});
    const review = registry.state().connectors[0];
    assert.equal(review.approved, false, 'the approval of the old account is no approval of the next one');
    assert.equal(review.status, 'review');
    assert.ok(review.reviewId, 'and the next account has a review of its own');
  } finally {
    await registry.close();
  }
});

test('a sign-in whose record was dropped while the window was open is refused, and the next sign-in is not the first account again', async () => {
  const server = await fakeServer();
  const held = gate();
  let opened;
  const windowOpen = new Promise((resolve) => { opened = resolve; });
  let holdWindow = false;
  const { provider } = newProvider({
    launchWebAuthFlow: async ({ url }) => {
      if (holdWindow) {
        opened();
        await held.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);
  let asked = 0;

  // The first sign-in of the connector: there is no account yet.
  holdWindow = true;
  const signingIn = provider.signIn(item, { beforeCommit: async () => { asked += 1; } });
  await windowOpen;

  // The record of the connector goes while the window is open.
  await deleteAuthRecord(item.id);

  held.open();
  await assert.rejects(signingIn, (error) => error.code === 'generation-changed');
  assert.equal(asked, 0, 'the caller was never asked to clear anything');
  assert.equal(await readAuthRecord(item.id), null, 'and no token was stored');

  // The next sign-in is not the first account again: the account that was
  // dropped keeps its number.
  const second = await provider.signIn(item);
  assert.ok(second.authGeneration >= 2, 'the generation of the account that is gone is not handed out again');
  assert.equal(second.authGeneration, 2);
  assert.equal((await provider.state(item)).authGeneration, 2);
});

test('a sign-in whose connector was edited while the window was open is refused', async () => {
  const server = await fakeServer();
  const held = gate();
  let opened;
  const windowOpen = new Promise((resolve) => { opened = resolve; });
  let holdWindow = false;
  const { provider } = newProvider({
    launchWebAuthFlow: async ({ url }) => {
      if (holdWindow) {
        opened();
        await held.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);
  let asked = 0;

  holdWindow = true;
  const signingIn = provider.signIn(item, { beforeCommit: async () => { asked += 1; } });
  await windowOpen;

  // The address of the connector is edited while the window is open: the
  // tokens that come back were made for the address that is gone.
  const { revision } = await readConnectors();
  await updateConnector(item.id, { remote: { url: 'https://other.example.com/mcp' } }, { revision });

  held.open();
  await assert.rejects(signingIn, (error) => error.code === 'generation-changed');
  assert.equal(asked, 0, 'the caller was never asked to clear anything');
  assert.equal(await readAuthRecord(item.id), null, 'and no token was stored for the address that is gone');
  const { items } = await readConnectors();
  assert.equal(items[0].remote.url, 'https://other.example.com/mcp', 'the connector is left as the edit made it');
  assert.equal(items[0].enabled, true);
});

test('a sign-in never reuses the generation of an account whose record was dropped', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  const first = await provider.signIn(item);
  assert.equal(first.authGeneration, 1, 'the first account of a connector is generation 1');

  // The record goes: the connector was removed and added again, or its
  // sign-in was dropped.
  await deleteAuthRecord(item.id);
  assert.equal(await readAuthRecord(item.id), null);

  const second = await provider.signIn(item);
  assert.ok(second.authGeneration >= 2, 'the next account is not the first one again');
  assert.equal(second.authGeneration, 3);
  assert.equal((await provider.state(item)).authGeneration, 3);
});

test('a refresh of one account never stands for the refresh of the next one', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const held = gate();
  let reached;
  const atToken = new Promise((resolve) => { reached = resolve; });
  let heldOnce = false;
  const { provider } = newProvider({
    now: clock.now,
    fetch: async (input, init) => {
      if (!heldOnce && String(init?.body ?? '').includes('grant_type=refresh_token')) {
        heldOnce = true;
        reached();
        await held.promise;
        // The server refuses the refresh of the first account.
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return fetch(input, init);
    },
  });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  clock.advance(3700 * 1000);

  // The refresh of the first account is on its way, and it stays there.
  const refreshing = provider.credential(item);
  await atToken;

  // The second account signs in with a token that is at the end of its life.
  server.config.expiresIn = 1;
  const second = await provider.signIn(item);
  assert.equal(second.authGeneration, 2);
  const asked = server.state.tokens.length;

  // Its own refresh is not the one of the first account: it goes through
  // while that one is still waiting.
  const credential = await provider.credential(item);
  assert.equal(credential.signedIn, true, 'the second account refreshed its own token');
  assert.equal(server.state.tokens.length, asked + 1, 'and the sign-in server was asked for it once');
  assert.equal(credential.headers[0].value, `Bearer ${server.state.issued.at(-1).access}`);

  // The refresh of the first account fails afterwards, and that is not the
  // failure of the second one.
  held.open();
  const failed = await refreshing;
  assert.equal(failed.signedIn, false, 'the refresh of the first account failed');
  const state = await provider.state(item);
  assert.equal(state.signedIn, true, 'the second account stays signed in');
  assert.equal(state.authGeneration, 2);
  assert.ok((await readAuthRecord(item.id)).tokens?.access, 'and its record still holds a token');
});

// --- a write that fails ------------------------------------------------------

test('a refresh whose record cannot be stored leaves the connector asking to sign in again', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  const stored = await readAuthRecord(item.id);
  assert.equal(stored.generation, 1);
  assert.equal(stored.accountGeneration, 1);

  // The token is at the end of its life, so the next call refreshes it, and
  // the storage refuses the record of the refresh once.
  clock.advance(3700 * 1000);
  const realSet = globalThis.chrome.storage.local.set;
  let failWrite = true;
  globalThis.chrome.storage.local.set = async (obj) => {
    if (failWrite) {
      failWrite = false;
      throw new Error('the storage is full');
    }
    return realSet(obj);
  };
  let credential;
  try {
    credential = await provider.credential(item);
  } finally {
    globalThis.chrome.storage.local.set = realSet;
  }
  assert.equal(server.state.tokens.length, 2, 'the sign-in server was asked for a new token');
  assert.equal(credential.signedIn, false, 'a refresh that could not be stored is a refresh that failed');

  // The sign-out that ends the failed refresh was decided for the record that
  // is stored, so it reaches it: a floor that had moved past the record would
  // have refused that sign-out and left an expired token in place for ever.
  const record = await readAuthRecord(item.id);
  assert.equal(record.tokens, null, 'the connector asks to sign in again');
  assert.equal(record.generation, 2);
  assert.equal(record.accountGeneration, 2);
  const state = await provider.state(item);
  assert.equal(state.signedIn, false);
  assert.equal(state.needsSignIn, true);
});

test('a removal that fails leaves the record, the generations and the invalidation where they were', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  const before = invalidationOf(item.id);

  const realRemove = globalThis.chrome.storage.local.remove;
  globalThis.chrome.storage.local.remove = async () => { throw new Error('the storage is locked'); };
  try {
    await assert.rejects(deleteAuthRecord(item.id), /the storage is locked/);
  } finally {
    globalThis.chrome.storage.local.remove = realRemove;
  }

  // Nothing was dropped: a refresh that is running may still store its
  // result, and the next write starts from the record that is there.
  assert.equal(invalidationOf(item.id), before, 'no refresh was told that the sign-in ended');
  const stored = await readAuthRecord(item.id);
  assert.ok(stored.tokens?.access, 'the record is still there');
  assert.equal(stored.generation, 1);
  assert.equal(stored.accountGeneration, 1);

  const signedOut = await signOutAuth(item.id, { expectedGeneration: 1 });
  assert.equal(signedOut.tokens, null, 'a sign-out that was decided for the stored record still reaches it');
  assert.equal(signedOut.generation, 2);
  assert.equal(signedOut.accountGeneration, 2);
});

test('a sign-out whose record cannot be stored leaves the sign-in as it was', async () => {
  const server = await fakeServer();
  const { provider } = newProvider();
  const item = await oauthConnector(server.url);
  await provider.signIn(item);
  const before = invalidationOf(item.id);

  const realSet = globalThis.chrome.storage.local.set;
  globalThis.chrome.storage.local.set = async () => { throw new Error('the storage is full'); };
  try {
    await assert.rejects(signOutAuth(item.id), /the storage is full/);
  } finally {
    globalThis.chrome.storage.local.set = realSet;
  }

  // The sign-out did not happen, so nothing of it may be remembered: a
  // refresh that is running was not told that the sign-in ended, and the
  // generations are the ones of the record that is stored.
  assert.equal(invalidationOf(item.id), before, 'no refresh was told that the sign-in ended');
  const stored = await readAuthRecord(item.id);
  assert.ok(stored.tokens?.access, 'the connector is still signed in');
  assert.equal(stored.generation, 1);
  assert.equal(stored.accountGeneration, 1);
  assert.equal((await provider.state(item)).signedIn, true);

  const signedOut = await signOutAuth(item.id, { expectedGeneration: 1 });
  assert.equal(signedOut.tokens, null, 'the sign-out that was asked for is not lost');
  assert.equal(signedOut.generation, 2);
  assert.equal(signedOut.accountGeneration, 2);
});

// --- the popup that opened meanwhile, and the account of a sign-out ----------

test('a sign-in that is dropped after its callback never ends the popup that opened meanwhile', async () => {
  const server = await fakeServer();
  const atExchange = gate();
  let exchanging;
  const exchangeReached = new Promise((resolve) => { exchanging = resolve; });
  let holdExchange = true;
  const secondWindow = gate();
  let opened;
  const secondOpen = new Promise((resolve) => { opened = resolve; });
  let windows = 0;
  const { provider } = newProvider({
    fetch: async (input, init) => {
      if (holdExchange && String(init?.body ?? '').includes('grant_type=authorization_code')) {
        holdExchange = false;
        exchanging();
        await atExchange.promise;
      }
      return fetch(input, init);
    },
    launchWebAuthFlow: async ({ url }) => {
      windows += 1;
      if (windows === 2) {
        opened();
        await secondWindow.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);

  // The first sign-in is on its way: its callback came back, so its own
  // attempt is used up, and the code is being exchanged for tokens.
  const first = provider.signIn(item);
  await exchangeReached;

  // The record of the connector goes, so the result of the first sign-in is
  // void, and a second popup opens for the next account while the exchange
  // of the first one is still waiting.
  await deleteAuthRecord(item.id);
  const second = provider.signIn(item);
  await secondOpen;

  // The first sign-in is refused now. The attempt of the second popup is not
  // its own, so it has to stay where it is.
  atExchange.open();
  await assert.rejects(first, (error) => error.code === 'generation-changed');

  secondWindow.open();
  const signedIn = await second;
  assert.equal(signedIn.authGeneration, 2, 'the second sign-in went through, and it is the next account');
  assert.equal((await provider.state(item)).authGeneration, 2);
  assert.ok((await readAuthRecord(item.id)).tokens?.access, 'and its token is stored');
});

test('a sign-out that was decided for an account reaches it after its token was refreshed, and never the next account', async () => {
  const clock = fakeClock();
  const server = await fakeServer({ expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  // The token of the account is refreshed in the background: the record
  // moves on, the account stays.
  clock.advance(3700 * 1000);
  const refreshed = await provider.credential(item);
  assert.equal(refreshed.signedIn, true, 'the token was refreshed');
  const during = await readAuthRecord(item.id);
  assert.equal(during.generation, 2, 'the record moved on');
  assert.equal(during.accountGeneration, 1, 'and it is still the same account');

  // A sign-out that was decided for the record of before the refresh reaches
  // nothing any more: the record it was decided for is gone.
  const stale = await signOutAuth(item.id, { expectedGeneration: 1 });
  assert.equal(stale.generation, 2, 'the record is left as the refresh stored it');
  assert.equal(stale.tokens?.access, during.tokens.access);

  // The one that was decided for the account does reach it, whatever its
  // token did in the meantime.
  await provider.signOut(item, { expectedAccountGeneration: 1 });
  const signedOut = await readAuthRecord(item.id);
  assert.equal(signedOut.tokens, null, 'the account is signed out');
  assert.equal(signedOut.generation, 3);
  assert.equal(signedOut.accountGeneration, 2);
  assert.equal((await provider.state(item)).signedIn, false);

  // The next account signs in, and a sign-out that was decided for the
  // account before it never reaches it.
  const next = await provider.signIn(item);
  assert.equal(next.authGeneration, 3);
  await provider.signOut(item, { expectedAccountGeneration: 2 });
  assert.ok((await readAuthRecord(item.id)).tokens?.access, 'the next account keeps its token');
  assert.equal((await provider.state(item)).authGeneration, 3);
});

test('a sign-out whose storage write fails leaves an open popup running', async () => {
  const server = await fakeServer();
  const held = gate();
  let opened;
  const windowOpen = new Promise((resolve) => { opened = resolve; });
  let holdWindow = false;
  const { provider } = newProvider({
    launchWebAuthFlow: async ({ url }) => {
      if (holdWindow) {
        holdWindow = false;
        opened();
        await held.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);
  await provider.signIn(item);

  holdWindow = true;
  const signingIn = provider.signIn(item);
  await windowOpen;

  const realSet = globalThis.chrome.storage.local.set;
  let failSet = true;
  globalThis.chrome.storage.local.set = async (obj) => {
    if (failSet) {
      failSet = false;
      throw new Error('the storage is full');
    }
    return realSet(obj);
  };
  try {
    await assert.rejects(provider.signOut(item), /the storage is full/);
  } finally {
    globalThis.chrome.storage.local.set = realSet;
  }

  held.open();
  const result = await signingIn;
  assert.equal(result.signedIn, true, 'the open popup still finishes after the failed sign-out');
  assert.equal(result.authGeneration, 2);
});

test('a callback of a cancelled popup rejects as no-attempt even after a newer popup opened', async () => {
  const server = await fakeServer();
  const firstPopup = gate();
  const secondPopup = gate();
  let firstOpened;
  const onFirstOpen = new Promise((resolve) => { firstOpened = resolve; });
  let secondOpened;
  const onSecondOpen = new Promise((resolve) => { secondOpened = resolve; });
  let windows = 0;
  const { provider } = newProvider({
    launchWebAuthFlow: async ({ url }) => {
      windows += 1;
      if (windows === 1) {
        firstOpened();
        await firstPopup.promise;
      } else if (windows === 2) {
        secondOpened();
        await secondPopup.promise;
      }
      const response = await fetch(url);
      return (await response.json()).url;
    },
  });
  const item = await oauthConnector(server.url);

  const first = provider.signIn(item);
  await onFirstOpen;

  // An explicit sign-out cancels the first popup and clears its attempt.
  await provider.signOut(item);

  // A second popup opens before the first window returns a callback.
  const second = provider.signIn(item);
  await onSecondOpen;

  firstPopup.open();
  await assert.rejects(first, (error) => error.code === 'no-attempt');

  secondPopup.open();
  const signedIn = await second;
  assert.equal(signedIn.signedIn, true, 'the second popup keeps its own attempt and completes');
  assert.equal(signedIn.authGeneration, 2);
});

test('DCR client_secret_post sends client_secret in body on exchange and refresh, is scrubbed by secretsFor, and cleared on sign-out', async () => {
  const clock = fakeClock();
  const dcrCred = 'dcr-post-verifier-value';
  const server = await fakeServer({ clientSecret: dcrCred, tokenAuthMethod: 'client_secret_post', expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(server.url);

  await provider.signIn(item);

  assert.equal(server.state.tokens.length, 1);
  assert.equal(server.state.tokens[0].client_secret, dcrCred);
  assert.ok((await provider.secretsFor(item)).includes(dcrCred), 'secretsFor scrubs DCR client_secret');

  clock.advance(3700 * 1000);
  const refreshed = await provider.credential(item);
  assert.equal(refreshed.signedIn, true, 'refresh passes DCR client_secret');
  assert.equal(server.state.tokens.length, 2);
  assert.equal(server.state.tokens[1].grant_type, 'refresh_token');
  assert.equal(server.state.tokens[1].client_secret, dcrCred);

  await provider.signOut(item);
  assert.equal((await readAuthRecord(item.id)).clientSecret, '', 'signOut clears DCR clientSecret');
});

test('DCR omitted or client_secret_basic uses RFC 6749 form-urlencoded Basic auth across spaces and punctuation', async () => {
  const clock = fakeClock();
  const dcrId = "client id!(')*";
  const dcrCred = "cred val!('):+";
  // Expected per RFC 6749 §2.3.1 (URLSearchParams serialization: space -> '+', '*', '-', '_', '.' kept).
  const expectedBasic = `Basic ${Buffer.from("client+id%21%28%27%29*:cred+val%21%28%27%29%3A%2B").toString('base64')}`;

  // Omitted token_endpoint_auth_method with client_secret defaults per RFC 7591 §2 to client_secret_basic.
  const supabaseLike = await fakeServer({ clientId: dcrId, clientSecret: dcrCred, expiresIn: 3600 });
  const { provider } = newProvider({ now: clock.now });
  const item = await oauthConnector(supabaseLike.url);

  await provider.signIn(item);

  assert.equal(supabaseLike.state.tokens[0]._authorization, expectedBasic);
  assert.equal(supabaseLike.state.tokens[0].client_id, undefined, 'does not duplicate client_id in form body');
  assert.equal(supabaseLike.state.tokens[0].client_secret, undefined, 'does not duplicate client_secret in form body');

  clock.advance(3700 * 1000);
  const refreshed = await provider.credential(item);
  assert.equal(refreshed.signedIn, true);
  assert.equal(supabaseLike.state.tokens[1]._authorization, expectedBasic);
  assert.equal(supabaseLike.state.tokens[1].client_id, undefined);
  assert.equal(supabaseLike.state.tokens[1].client_secret, undefined);

  // Explicit token_endpoint_auth_method: client_secret_basic produces the exact same header.
  const basicServer = await fakeServer({ clientId: dcrId, clientSecret: dcrCred, tokenAuthMethod: 'client_secret_basic' });
  const itemBasic = await oauthConnector(basicServer.url, { name: 'Basic' });
  await provider.signIn(itemBasic);
  assert.equal(basicServer.state.tokens[0]._authorization, expectedBasic);
});

test('DCR explicit none ignores stray secret and unsupported token_endpoint_auth_method fails registration', async () => {
  const strayCred = ['stray', 'ignored'].join('-');
  const noneWithSecret = await fakeServer({ clientSecret: strayCred, tokenAuthMethod: 'none' });
  const { provider } = newProvider();
  const itemA = await oauthConnector(noneWithSecret.url, { name: 'None' });
  await provider.signIn(itemA);
  assert.equal(noneWithSecret.state.tokens[0].client_secret, undefined);
  assert.equal((await readAuthRecord(itemA.id)).clientSecret, undefined);

  const jwtServer = await fakeServer({ tokenAuthMethod: 'private_key_jwt' });
  const itemB = await oauthConnector(jwtServer.url, { name: 'JWT' });
  await assert.rejects(() => provider.signIn(itemB), (err) => err?.code === 'registration-failed');
});

test('Streamable HTTP POST challenge cancels long-lived GET event stream immediately in headers-only mode', async () => {
  const server = await fakeServer();
  let getStreamCancelled = false;
  const stubFetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'mcp.streamable.test' && url.pathname === '/mcp') {
      if ((init.method ?? 'GET') === 'GET') {
        const neverEnding = new ReadableStream({
          cancel() {
            getStreamCancelled = true;
          },
        });
        return new Response(neverEnding, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (init.method === 'POST') {
        return new Response('', {
          status: 401,
          headers: {
            'www-authenticate': `Bearer resource_metadata="${server.issuer}/custom/pr-meta", scope="ads_read"`,
          },
        });
      }
    }
    if (url.href === `${server.issuer}/custom/pr-meta`) {
      return new Response(JSON.stringify({
        resource: 'https://mcp.streamable.test/mcp',
        authorization_servers: [server.issuer],
        scopes_supported: ['ads_read'],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return fetch(input, init);
  };
  const { provider } = newProvider({ fetch: stubFetch });
  const item = await oauthConnector('https://mcp.streamable.test/mcp');

  await provider.signIn(item);

  assert.equal(getStreamCancelled, true, 'headers-only GET probe cancels streaming body immediately');
  assert.equal(server.state.authorizations[0].scope, 'ads_read');
  assert.equal(server.state.tokens[0].resource, 'https://mcp.streamable.test/mcp');
});

test('401 without resource_metadata falls back to origin RFC 8414, while broken explicit advertisement fails', async () => {
  const server = await fakeServer({ metadataIssuer: 'https://mcp.rfc8414.test' });
  let advertiseBrokenUrl = false;
  const stubFetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'mcp.rfc8414.test') {
      const proxied = new URL(url.pathname + url.search, server.issuer);
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource') || url.pathname === '/missing-pr') {
        return new Response('Not Found', { status: 404 });
      }
      if (url.pathname === '/v1/mcp') {
        return new Response('', advertiseBrokenUrl
          ? { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.rfc8414.test/missing-pr"' } }
          : { status: 401 });
      }
      return fetch(proxied, init);
    }
    return fetch(input, init);
  };
  const { provider } = newProvider({ fetch: stubFetch });
  const item = await oauthConnector('https://mcp.rfc8414.test/v1/mcp');

  await provider.signIn(item);

  const record = await readAuthRecord(item.id);
  assert.equal(record.resource, 'https://mcp.rfc8414.test/v1/mcp');
  assert.equal(server.state.authorizations.length, 1);

  advertiseBrokenUrl = true;
  await assert.rejects(() => provider.signIn(item), (err) => err?.code === 'no-metadata');
});
