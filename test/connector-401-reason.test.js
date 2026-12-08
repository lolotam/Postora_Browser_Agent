// The reason a server gives when it refuses a credential (401) explains the
// refusal of one address, so it is never shown for another one.
//
// No test here reaches the internet: every server is a stub.

import { test, beforeEach } from 'node:test';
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
const { createConnectorRegistry, secretsOf } = await import('../src/connectors/registry.js');

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});

/** A fake credential built at run time, so no scanner takes it for a real one. */
function fakeCredential(name) {
  return ['test', name, 'x'.repeat(20)].join('-');
}

/** A server that refuses the credential and says why. */
function refusing(challenge) {
  return async () => new Response('', { status: 401, headers: { 'www-authenticate': challenge } });
}

/** The sign-in of the tests: it has a token until a server refuses it. */
function fakeAuthProvider() {
  const state = { signedIn: true, generation: 1 };
  return {
    state: async () => ({ signedIn: state.signedIn, authGeneration: state.generation, email: 'me@example.com' }),
    credential: async () => (state.signedIn
      ? { headers: [{ name: 'Authorization', value: 'Bearer tok-1' }], secrets: ['tok-1'], recordGeneration: 1, authGeneration: state.generation }
      : { headers: [], secrets: [], signedIn: false }),
    invalidate: async () => { state.signedIn = false; },
    secretsFor: async () => (state.signedIn ? ['tok-1'] : []),
  };
}

/** A connector that signs in, switched on, whose address names a project. */
async function projectConnector(project) {
  const { revision, item } = await addConnector({
    name: 'Acme',
    kind: 'remote',
    remote: { url: `https://mcp.example.com/mcp?project=${project}` },
    auth: { type: 'oauth' },
  });
  await setConnectorEnabled(item.id, true, { revision });
  return item.id;
}

/** The state of one connector after the registry read it again. */
async function readAgain(registry, id, options = {}) {
  const state = await registry.refreshOne(id, options);
  return state.connectors.find((one) => one.id === id);
}

/** The address of a connector after it was changed to another project. */
async function pointAt(id, project) {
  const { revision } = await readConnectors();
  await updateConnector(id, { remote: { url: `https://mcp.example.com/mcp?project=${project}` } }, { revision });
}

test('a reason the server gave for one project is not shown for the next one', async () => {
  const id = await projectConnector('one');
  const registry = createConnectorRegistry({
    authProvider: fakeAuthProvider(),
    fetch: refusing('Bearer error="invalid_token", error_description="the first project is closed"'),
  });

  const before = await readAgain(registry, id);
  assert.equal(before.status, 'sign-in');
  assert.match(before.error, /the first project is closed/);

  await pointAt(id, 'two');

  const after = await readAgain(registry, id);
  assert.equal(after.status, 'sign-in');
  assert.ok(!after.error.includes('the first project is closed'), after.error);
});

test('a reason the server gave for one project is not shown for the next one while the connector is off', async () => {
  const id = await projectConnector('one');
  const registry = createConnectorRegistry({
    authProvider: fakeAuthProvider(),
    fetch: refusing('Bearer error="invalid_token", error_description="the first project is closed"'),
  });

  const before = await readAgain(registry, id);
  assert.match(before.error, /the first project is closed/);

  const { revision } = await readConnectors();
  await setConnectorEnabled(id, false, { revision });
  const off = await readAgain(registry, id, { connect: false });
  assert.equal(off.status, 'off');
  assert.match(off.error, /the first project is closed/, 'the connector that was switched off keeps what it was told');

  await pointAt(id, 'two');

  const after = await readAgain(registry, id, { connect: false });
  assert.ok(!after.error.includes('the first project is closed'), after.error);
});

test('a reason stays while the address it was given for stays', async () => {
  const id = await projectConnector('one');
  const registry = createConnectorRegistry({
    authProvider: fakeAuthProvider(),
    fetch: refusing('Bearer error="invalid_token", error_description="the first project is closed"'),
  });

  const before = await readAgain(registry, id);
  assert.match(before.error, /the first project is closed/);

  const { revision } = await readConnectors();
  await updateConnector(id, { name: 'Acme renamed' }, { revision });

  const after = await readAgain(registry, id);
  assert.match(after.error, /the first project is closed/, 'the same address was refused, so its reason stays');
});

test('the secrets of a connector hold the forms its credentials travel in', () => {
  const key = fakeCredential('header');
  const query = `${fakeCredential('query')}/with space`;
  const encoded = encodeURIComponent(query);

  const secrets = secretsOf({
    auth: { headers: { 'X-Api-Key': `  ${key}  ` } },
    remote: { url: `https://mcp.example.com/mcp?api_key=${encoded}` },
  });

  assert.ok(secrets.includes(`  ${key}  `), 'the header value as it is stored');
  assert.ok(secrets.includes(key), 'the header value as fetch sends it');
  assert.ok(secrets.includes(query), 'the query value as it is read');
  assert.ok(secrets.includes(encoded), 'the query value as it travels');
});
