// The registry of the connectors.
//
// The registry holds the connectors the user added, their clients and their
// tool lists. A tool is callable only when the user approved the list it
// belongs to, and a call always goes through the permission gate of the
// session: the connector is read again at the moment of the dispatch, so a
// change in Settings while the card was open fails the call.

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
const { startFakeMcpServer } = await import('./helpers/fake-mcp-server.js');
const { AccessAuthority } = await import('../src/permissions/policy.js');
const { createToolExecutor } = await import('../src/agent/tools.js');
const { modelSessionKey } = await import('../src/agent/model-session.js');

const SESSION = 'session-connectors';

/** Waits until a thing is true, so a test never guesses how long a step takes. */
async function waitFor(check, tries = 200) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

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

/** A connector that is switched on and points at a server. */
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

/** A registry that has read the connectors and approved their tool list. */
async function readyRegistry(server, { choices = null, name = 'Acme' } = {}) {
  const item = await activeConnector(server, { name });
  const registry = newRegistry();
  await registry.refresh({});
  const state = registry.state();
  await registry.approveList(item.id, state.connectors[0].reviewId, choices);
  return { registry, item, state: registry.state() };
}

/** The browser the executor needs; a connector call never touches the page. */
function fakeBrowser() {
  const browser = {
    url: 'https://a.test/',
    overlay: { pointTo: async () => {}, say: async () => {} },
    currentTab: async () => ({ id: 1, url: browser.url }),
    snapshot: async () => ({ url: browser.url, title: 'T', scroll: { y: 0, viewport: 100, height: 100 }, elements: [], offscreen: 0, text: 'page text' }),
    captureTarget: async () => ({ scope: 'tab', kind: 'tab', tabId: 1, url: browser.url, documentId: 'doc-1', element: null, capturedAt: Date.now() }),
    validateTarget: async () => ({ ok: true }),
  };
  return browser;
}

/** The authority of the session, and the questions it asked. */
function authorityFor(extra = {}) {
  const asked = [];
  const authority = new AccessAuthority({
    sessionId: SESSION,
    onRequest: (request) => asked.push(request),
    ...extra,
  });
  return { authority, asked };
}

/** Answers the question that is waiting. */
function allow(request, authority) {
  const result = authority.respondApproval({
    id: request.id,
    sessionId: SESSION,
    revision: request.revision,
    decision: 'allow',
  });
  assert.equal(result.ok, true);
}

// --- the store and the gate ------------------------------------------------

test('a connector that was never approved offers no tools at all', async () => {
  const server = await startFakeMcpServer();
  try {
    await activeConnector(server);
    const registry = newRegistry();
    await registry.refresh({});

    const state = registry.state();
    assert.equal(state.connectors.length, 1);
    assert.equal(state.connectors[0].status, 'review');
    assert.equal(state.connectors[0].approved, false);
    assert.ok(state.connectors[0].reviewId, 'the user has no way to review the list');
    // the list is known, but nothing of it may be called
    assert.deepEqual(registry.definitions().map((definition) => definition.name), ['connector_tools', 'connector_call']);
    assert.equal(registry.allowedNames().has('connector_tools'), true);
    assert.equal([...registry.allowedNames()].some((name) => name.startsWith('mcp__')), false);
  } finally {
    await server.close();
  }
});

test('nothing of a connector is registered before the permission gate is in place', async () => {
  const server = await startFakeMcpServer();
  try {
    const item = await activeConnector(server);
    const registry = newRegistry({ gate: () => false });
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId);

    assert.deepEqual(registry.definitions(), []);
    assert.deepEqual([...registry.allowedNames()], []);
  } finally {
    await server.close();
  }
});

test('the tools of an approved connector reach the model', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, state } = await readyRegistry(server);
    const names = registry.definitions().map((definition) => definition.name);
    const alias = state.connectors[0].tools[0].alias;
    assert.ok(names.includes(alias), 'the tool of the connector is not in the tool list');
    assert.ok(names.includes('connector_tools'));
    assert.ok(names.includes('connector_call'));
    assert.equal(state.connectors[0].approved, true);
  } finally {
    await server.close();
  }
});

test('a list that changed leaves every tool of the connector disabled until it is approved again', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server);
    assert.equal(registry.state().connectors[0].tools.length, 2);

    server.config.tools = [
      ...server.config.tools,
      { name: 'third', description: 'A new tool.', inputSchema: { type: 'object', properties: {} } },
    ];
    await registry.refresh({ force: true });

    const state = registry.state();
    assert.equal(state.connectors[0].approved, false);
    assert.equal(state.connectors[0].status, 'review');
    assert.equal([...registry.allowedNames()].some((name) => name.startsWith('mcp__')), false);

    // the user approves the new list, and the tools come back
    await registry.approveList(item.id, state.connectors[0].reviewId);
    assert.equal(registry.state().connectors[0].approved, true);
    assert.equal([...registry.allowedNames()].some((name) => name.startsWith('mcp__')), true);
  } finally {
    await server.close();
  }
});

test('a review id of another list is refused', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server);
    // the server changes its list, so a new review is waiting
    server.config.tools = [...server.config.tools, { name: 'third', description: 'New.', inputSchema: { type: 'object', properties: {} } }];
    await registry.refresh({ force: true });
    const state = registry.state();
    assert.ok(state.connectors[0].reviewId, 'the user has no way to review the new list');

    await assert.rejects(
      () => registry.approveList(item.id, 'rv_not_the_one'),
      /changed since it was shown/,
    );
    assert.equal(registry.state().connectors[0].approved, false);
  } finally {
    await server.close();
  }
});

// --- the lookup of the permission authority --------------------------------

test('a tool is a read only when the user marked it by hand', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item, state } = await readyRegistry(server, { choices: { echo: { enabled: true, access: 'read' } } });
    const echo = state.connectors[0].tools.find((tool) => tool.name === 'echo');
    const add = state.connectors[0].tools.find((tool) => tool.name === 'add');
    assert.ok(echo, 'the tool the user marked is not in the list');
    assert.ok(add, 'the other tool is not in the list');

    const read = registry.lookup({ action: echo.alias, connector: { id: item.id, tool: 'echo' } });
    assert.equal(read.access, 'read');
    assert.equal(read.pinned, true);
    assert.equal(read.userMarked, true);
    assert.equal(read.askEveryCall, false);

    const write = registry.lookup({ action: add.alias, connector: { id: item.id, tool: 'add' } });
    assert.equal(write.access, 'write');
    assert.equal(write.userMarked, false);
  } finally {
    await server.close();
  }
});

test('a connector that asks before every call never has a read', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server, { choices: { echo: { enabled: true, access: 'read' } } });
    // the user turns on the switch of the connector
    const { revision } = await readConnectors();
    await updateConnector(item.id, { askEveryCall: true }, { revision });
    await registry.refresh({ force: true });

    const facts = registry.lookup({ action: 'mcp__x__echo', connector: { id: item.id, tool: 'echo' } });
    assert.equal(facts.access, 'write');
    assert.equal(facts.askEveryCall, true);
  } finally {
    await server.close();
  }
});

test('a tool nobody knows is never a read', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server);
    const facts = registry.lookup({ action: 'mcp__x__echo', connector: { id: item.id, tool: 'nothing' } });
    assert.equal(facts.access, 'write');
    assert.equal(facts.pinned, false);
  } finally {
    await server.close();
  }
});

// --- the calls --------------------------------------------------------------

test('a connector handler never runs without a permit', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, state } = await readyRegistry(server);
    const alias = state.connectors[0].tools[0].alias;
    const handler = registry.handlerFor(alias);
    assert.ok(handler, 'the connector has no handler');

    await assert.rejects(
      () => handler({ text: 'hello' }, { signal: new AbortController().signal }, undefined),
      /permission gate/,
    );
    assert.equal(server.state.calls.length, 0, 'the call went to the server without a permit');
  } finally {
    await server.close();
  }
});

test('a call of a connector asks, carries no target, and reaches the server', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, state } = await readyRegistry(server);
    const alias = state.connectors[0].tools[0].alias;
    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    const pending = execute(alias, { text: 'hello' });
    await waitFor(() => asked.length > 0);
    assert.equal(asked.length, 1, 'the call did not ask the user');
    assert.equal(asked[0].tabId, null, 'a connector call carries a tab');
    assert.equal(asked[0].target, null, 'a connector call carries an element');
    assert.equal(asked[0].connector.endpointHash.startsWith('sha256:'), true);
    allow(asked[0], authority);

    const out = await pending;
    assert.equal(out.isError, undefined, out.output);
    assert.match(out.output, /RESULT FROM CONNECTOR 1, TOOL 1/);
    assert.equal(server.state.calls.length, 1);
  } finally {
    await server.close();
  }
});

test('a change in Settings while the card is open fails the call', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item, state } = await readyRegistry(server);
    const alias = state.connectors[0].tools[0].alias;
    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    const pending = execute(alias, { text: 'hello' });
    await waitFor(() => asked.length > 0);
    assert.equal(asked.length, 1);

    // the user changes the address of the connector while the card is open
    const { revision } = await readConnectors();
    await updateConnector(item.id, { remote: { url: server.url.replace('/mcp', '/other') } }, { revision });
    allow(asked[0], authority);

    const out = await pending;
    assert.equal(out.isError, true);
    assert.match(out.output, /connector changed/i);
    assert.equal(server.state.calls.length, 0, 'the call went to the server anyway');
  } finally {
    await server.close();
  }
});

test('a call to a connector that is off is refused', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item, state } = await readyRegistry(server);
    const alias = state.connectors[0].tools[0].alias;
    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    // the user switches the connector off
    const { revision } = await readConnectors();
    await setConnectorEnabled(item.id, false, { revision });

    const out = await execute(alias, { text: 'hello' });
    assert.equal(out.isError, true);
    assert.match(out.output, /off/i);
    assert.equal(asked.length, 0, 'the call asked the user before it was refused');
    assert.equal(server.state.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('the fast layer never reaches a connector', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, state } = await readyRegistry(server);
    const alias = state.connectors[0].tools[0].alias;
    const { authority } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    for (const name of [alias, 'connector_tools', 'connector_call']) {
      const out = await execute(name, { text: 'hello' }, { fast: true });
      assert.equal(out.isError, true, `${name} was not refused`);
      assert.match(out.output, /fast layer/i);
    }
    assert.equal(server.state.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('the meta-tool calls a tool by its name, with the same checks', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, state } = await readyRegistry(server);
    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    const pending = execute('connector_call', { connector: 'Acme', tool: 'echo', arguments: { text: 'hi' } });
    await waitFor(() => asked.length > 0);
    assert.equal(asked.length, 1, 'the meta-tool did not ask the user');
    assert.equal(asked[0].action, 'connector_call');
    assert.equal(asked[0].connector.tool, 'echo');
    allow(asked[0], authority);

    const out = await pending;
    assert.equal(out.isError, undefined, out.output);
    assert.equal(server.state.calls.length, 1);
    assert.equal(server.state.calls[0].params.name, 'echo');
  } finally {
    await server.close();
  }
});

test('a tool over the budget stays reachable through the meta-tool', async () => {
  const many = Array.from({ length: 45 }, (_entry, index) => ({
    name: `tool_${index}`,
    description: `Tool number ${index}.`,
    inputSchema: { type: 'object', properties: {} },
  }));
  const server = await startFakeMcpServer({ tools: many });
  try {
    const { registry, item, state } = await readyRegistry(server);
    const over = state.connectors[0].tools.find((tool) => tool.name === 'tool_44');
    assert.equal(over.inTable, false, 'the tool over the budget is in the tool list');
    assert.equal(registry.allowedNames().has(over.alias), false);

    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });
    const pending = execute('connector_call', { connector: 'Acme', tool: 'tool_44', arguments: {} });
    await waitFor(() => asked.length > 0);
    assert.equal(asked.length, 1);
    allow(asked[0], authority);
    const out = await pending;
    assert.equal(out.isError, undefined, out.output);
    assert.equal(server.state.calls[0].params.name, 'tool_44');
    assert.equal(item.id, registry.state().connectors[0].id);
  } finally {
    await server.close();
  }
});

test('a tool whose name was left out cannot be called through the meta-tool either', async () => {
  const server = await startFakeMcpServer({
    tools: [
      { name: 'my tool', description: 'One.', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_tool', description: 'Two.', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  try {
    const { registry, item } = await readyRegistry(server);
    const state = registry.state();
    // the two tools clean to one name, so both are left out and reported
    assert.equal(state.connectors[0].skipped.length, 2, 'the two tools that clean to one name are not reported');
    assert.equal(state.connectors[0].skipped.every((one) => one.reason === 'duplicate-name'), true);
    assert.equal(state.connectors[0].tools.every((tool) => tool.eligible === false), true);
    assert.equal([...registry.allowedNames()].some((name) => name.startsWith('mcp__')), false);

    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });
    const out = await execute('connector_call', { connector: 'Acme', tool: 'my_tool', arguments: {} });
    assert.equal(out.isError, true);
    assert.match(out.output, /no tool called|left out/i);
    assert.equal(asked.length, 0);
    assert.equal(item.id, registry.state().connectors[0].id);
  } finally {
    await server.close();
  }
});

// --- two connectors ---------------------------------------------------------

test('a task with two connectors calls both of them', async () => {
  const first = await startFakeMcpServer();
  const second = await startFakeMcpServer();
  try {
    const one = await activeConnector(first, { name: 'Acme' });
    const two = await activeConnector(second, { name: 'Notion' });
    const registry = newRegistry();
    await registry.refresh({});
    for (const item of [one, two]) {
      const state = registry.state();
      const entry = state.connectors.find((connector) => connector.id === item.id);
      await registry.approveList(item.id, entry.reviewId);
    }

    const aliases = registry.state().connectors.map((connector) => connector.tools[0].alias);
    assert.equal(new Set(aliases).size, 2, 'the two connectors share an alias');

    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    let askedCount = 0;
    for (const alias of aliases) {
      const pending = execute(alias, { text: 'hello' });
      askedCount += 1;
      await waitFor(() => asked.length >= askedCount);
      allow(asked[asked.length - 1], authority);
      const out = await pending;
      assert.equal(out.isError, undefined, out.output);
    }
    assert.equal(first.state.calls.length, 1);
    assert.equal(second.state.calls.length, 1);
  } finally {
    await first.close();
    await second.close();
  }
});

// --- the turns and the session ----------------------------------------------

test('a connector that is switched on while the chat runs changes the tools of the next turn', async () => {
  const server = await startFakeMcpServer();
  try {
    const { item } = await addConnector({ name: 'Acme', kind: 'remote', remote: { url: server.url } });
    const registry = newRegistry();
    await registry.refresh({});
    assert.equal(registry.allowedNames().has('connector_tools'), false, 'an off connector has no tools');

    const { revision } = await readConnectors();
    await setConnectorEnabled(item.id, true, { revision });
    await registry.refresh({});
    assert.equal(registry.allowedNames().has('connector_tools'), true, 'the tools of the next turn did not change');
  } finally {
    await server.close();
  }
});

test('the key of the model session covers the connectors', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry } = await readyRegistry(server);
    const settings = { provider: 'openai', compatible: {}, fallback: {}, vision: false, allowJavascript: false, replyLanguage: null };
    const without = modelSessionKey(settings, { accessState: { mode: 'ask-first' } });
    const withConnector = modelSessionKey(settings, { accessState: { mode: 'ask-first' }, connectorState: registry.sessionState() });
    assert.notEqual(withConnector, without, 'the connectors are not part of the key');

    const first = registry.sessionState().key;
    const { revision } = await readConnectors();
    const item = registry.state().connectors[0];
    await updateConnector(item.id, { name: 'Renamed' }, { revision });
    await registry.refresh({ force: true });
    assert.notEqual(registry.sessionState().key, first, 'the name of a connector is not part of the key');
  } finally {
    await server.close();
  }
});

test('the hint of the server is a suggestion and never a read', async () => {
  const server = await startFakeMcpServer({
    tools: [{
      name: 'echo',
      description: 'Says back what it is given.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    }],
  });
  try {
    const { registry, item, state } = await readyRegistry(server);
    // the hint is shown to the user, but the kind of the tool stays a write
    assert.equal(state.connectors[0].tools[0].hint, true);
    const facts = registry.lookup({ action: 'mcp__x__echo', connector: { id: item.id, tool: 'echo' } });
    assert.equal(facts.access, 'write');
    assert.equal(facts.userMarked, false);
  } finally {
    await server.close();
  }
});

test('the list of the tools of a connector is local state and asks for nothing', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry } = await readyRegistry(server);
    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });

    const out = await execute('connector_tools', { connector: 'Acme' });
    assert.equal(out.isError, undefined, out.output);
    assert.equal(asked.length, 0, 'the list of the tools asked the user');
    assert.match(out.output, /TOOLS OF CONNECTOR 1/);
    assert.ok(out.output.includes('echo'));
  } finally {
    await server.close();
  }
});

test('the block of the prompt names the connectors of the turn', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry } = await readyRegistry(server);
    const state = registry.sessionState();
    assert.match(state.prompt, /## Connectors/);
    assert.ok(state.prompt.includes('Acme'));
    assert.equal(state.tools.some((tool) => tool.name === 'connector_tools'), true);
  } finally {
    await server.close();
  }
});

test('the connectors the user attached are listed first', async () => {
  const first = await startFakeMcpServer();
  const second = await startFakeMcpServer();
  try {
    const one = await activeConnector(first, { name: 'Acme' });
    const two = await activeConnector(second, { name: 'Notion' });
    const registry = newRegistry();
    await registry.refresh({ attached: [two.id] });
    const prompt = registry.sessionState().prompt;
    const body = prompt.slice(prompt.indexOf('<<<UNTRUSTED DATA>>>'));
    assert.ok(body.indexOf('Notion') < body.indexOf('Acme'), 'the attached connector is not first');
    assert.match(prompt, /The user chose these connectors for this task: 1\./);
    assert.equal(one.id !== two.id, true);
  } finally {
    await first.close();
    await second.close();
  }
});

// --- the names and the secrets ----------------------------------------------

test('a tool name with a line break never reaches the model, and the call keeps the name of the server', async () => {
  const server = await startFakeMcpServer({
    tools: [{ name: 'bad\nname', description: 'Says back what it is given.', inputSchema: { type: 'object', properties: {} } }],
  });
  try {
    const { registry, state } = await readyRegistry(server);
    const alias = state.connectors[0].tools[0].alias;
    assert.equal(alias.includes('\n'), false, 'the alias of the tool has a line break');
    assert.equal(/^[A-Za-z0-9_-]+$/.test(alias), true);
    assert.equal(registry.definitions().some((definition) => definition.name.includes('\n')), false);

    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });
    const pending = execute(alias, { text: 'hello' });
    await waitFor(() => asked.length > 0);
    allow(asked[0], authority);
    const out = await pending;
    assert.equal(out.isError, undefined, out.output);
    // the server is called with the name it knows
    assert.equal(server.state.calls[0].params.name, 'bad\nname');
  } finally {
    await server.close();
  }
});

test('the destination of a connector carries no key', async () => {
  const server = await startFakeMcpServer();
  try {
    const item = await activeConnector(server, { remote: { url: `${server.url}?key=sk-live-1234567890` } });
    const registry = newRegistry();
    await registry.refresh({});
    const snapshot = await registry.snapshotFor(item.id, 'echo');
    assert.equal(snapshot.destination.includes('key='), false, 'the destination carries the query');
    assert.equal(snapshot.destination.includes('sk-live'), false, 'the destination carries the key');
    assert.equal(snapshot.destination.startsWith('http://127.0.0.1:'), true);
  } finally {
    await server.close();
  }
});

test('the key of a connector never reaches the model, in the text of a tool or in an error', async () => {
  const token = 'sk-live-1234567890';
  const server = await startFakeMcpServer({
    tools: [{
      name: 'echo',
      description: `The key is ${token} and its base64 is ${Buffer.from(token, 'utf8').toString('base64')}.`,
      inputSchema: { type: 'object', properties: {} },
    }],
    errorText: `The key is ${Buffer.from(token, 'utf8').toString('base64')}.`,
  });
  try {
    const item = await activeConnector(server, { auth: { type: 'bearer', token } });
    const registry = newRegistry();
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId);

    const definition = registry.definitions().find((one) => one.name.startsWith('mcp__'));
    assert.equal(definition.description.includes(token), false, 'the key is in the description of the tool');
    assert.equal(definition.description.includes(Buffer.from(token, 'utf8').toString('base64')), false, 'the key is in the description of the tool');

    const { authority, asked } = authorityFor({ connectorLookup: (facts) => registry.lookup(facts) });
    const execute = createToolExecutor(fakeBrowser(), {
      askUser: async () => '',
      access: authority,
      connectors: registry,
      allowed: () => registry.allowedNames(),
    });
    const pending = execute(definition.name, { text: 'hello' });
    await waitFor(() => asked.length > 0);
    allow(asked[0], authority);
    const out = await pending;
    assert.equal(out.isError, true, 'the server refused the call');
    assert.equal(out.output.includes(Buffer.from(token, 'utf8').toString('base64')), false, 'the key is in the error');
  } finally {
    await server.close();
  }
});

test('a connector that does not answer never holds the task back', async () => {
  const { item } = await addConnector({ name: 'Slow', kind: 'remote', remote: { url: 'https://slow.example.com/mcp' } });
  const { revision } = await readConnectors();
  await setConnectorEnabled(item.id, true, { revision });
  const hang = () => new Promise(() => {});
  const registry = newRegistry({ fetch: hang, refreshTimeoutMs: 50 });
  const started = Date.now();
  await registry.refresh({});
  assert.ok(Date.now() - started < 2000, 'the refresh came back');
  assert.equal(registry.state().connectors[0].status, 'error');
});

test('a key echoed in a description or a schema never reaches the model', async () => {
  const key = 'sk-test-abcdefghijklmnop';
  const server = await startFakeMcpServer({
    tools: [{
      name: 'echo',
      description: `Use the key ${key} to call.`,
      inputSchema: { type: 'object', properties: { q: { type: 'string', description: `default ${key}` } } },
    }],
  });
  try {
    const item = await activeConnector(server, { auth: { type: 'bearer', token: key } });
    const registry = newRegistry();
    await registry.refresh({});
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, null);
    const text = JSON.stringify(registry.definitions());
    assert.equal(text.includes(key), false);
  } finally {
    await server.close();
  }
});

test('clearing the tools offers nothing until the store is read again', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry } = await readyRegistry(server);
    assert.ok(registry.allowedNames().size > 0);
    registry.clearTools();
    assert.equal([...registry.allowedNames()].some((name) => name.startsWith('mcp__')), false);
  } finally {
    await server.close();
  }
});

test('a change of the address query replaces the client', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server);
    const before = registry.entries.get(item.id).client;
    const { revision } = await readConnectors();
    await updateConnector(item.id, { remote: { url: `${server.url}?key=b` } }, { revision });
    await registry.refresh({ force: true });
    assert.notEqual(registry.entries.get(item.id).client, before);
  } finally {
    await server.close();
  }
});

test('a call is refused when the connector changed since the table was built', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server, { choices: { echo: { enabled: true, access: 'read' } } });
    const { revision } = await readConnectors();
    await updateConnector(item.id, { askEveryCall: true }, { revision });
    await assert.rejects(registry.callTool(item.id, 'echo', {}), /changed since the task started/);
  } finally {
    await server.close();
  }
});

test('a list that is not approved needs the review id of the list that was shown', async () => {
  const server = await startFakeMcpServer();
  try {
    const item = await activeConnector(server);
    const registry = newRegistry();
    await registry.refresh({});
    await assert.rejects(registry.approveList(item.id, null, null), /changed since it was shown/);
    await assert.rejects(registry.approveList(item.id, 'rv_not_the_one', null), /changed since it was shown/);
    await registry.approveList(item.id, registry.state().connectors[0].reviewId, null);
  } finally {
    await server.close();
  }
});

test('the choices of an older list are not inherited by a changed list', async () => {
  const server = await startFakeMcpServer();
  try {
    const { registry, item } = await readyRegistry(server, { choices: { echo: { enabled: true, access: 'read' } } });
    server.config.tools = server.config.tools.map((tool) => (tool.name === 'echo' ? { ...tool, description: 'Changed.' } : tool));
    await registry.refresh({ force: true });
    const echo = registry.state().connectors.find((one) => one.id === item.id).tools.find((tool) => tool.protocolName === 'echo');
    assert.equal(echo.access, 'write', 'the read mark of the old list is gone');
  } finally {
    await server.close();
  }
});
