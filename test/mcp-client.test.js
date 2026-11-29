import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeMcpServer, fakeTools } from './helpers/fake-mcp-server.js';
import { createClient, SUPPORTED_MCP_PROTOCOL_VERSIONS } from '../src/connectors/mcp-client.js';
import { readSse } from '../src/lib/sse.js';

// The client of a remote connector, tested against a fake MCP server that
// runs on the computer itself. No test here reaches the internet.

/** Waits for a while, so a test can see a thing that happens later. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until a thing is true, and gives up after two seconds. */
async function waitFor(predicate, label = 'the wait ran out') {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2000) throw new Error(label);
    await sleep(10);
  }
}

/** A clock a test can move by hand. */
function fakeClock(start = 1_000_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

/** Runs a test with a fake server and a client of it, and closes both. */
async function withClient(serverOptions, clientOptions, body) {
  const server = await startFakeMcpServer(serverOptions);
  const client = createClient({ url: server.url, ...clientOptions });
  try {
    return await body({ server, client });
  } finally {
    await client.close();
    await server.close();
  }
}

test('the handshake opens the session and the version follows the later requests', async () => {
  await withClient({}, {}, async ({ server, client }) => {
    const result = await client.connect();

    assert.equal(result.protocolVersion, '2025-11-25');
    assert.equal(result.serverInfo.name, 'fake-mcp');

    const initialize = server.state.messages[0];
    assert.equal(initialize.jsonrpc, '2.0');
    assert.equal(initialize.method, 'initialize');
    assert.equal(initialize.params.protocolVersion, SUPPORTED_MCP_PROTOCOL_VERSIONS[0]);
    assert.ok(initialize.params.clientInfo.name);

    // The notification that follows the handshake carries no id.
    assert.equal(server.state.messages[1].method, 'notifications/initialized');
    assert.equal(server.state.messages[1].id, undefined);

    // The session and the version travel with every later request.
    assert.ok(client.sessionId.startsWith('sess_'));
    await client.listTools();
    const last = server.state.headers.at(-1);
    assert.equal(last.headers['mcp-session-id'], client.sessionId);
    assert.equal(last.headers['mcp-protocol-version'], '2025-11-25');
    assert.equal(last.headers.accept, 'application/json, text/event-stream');
  });
});

test('every request has an id of its own', async () => {
  await withClient({}, {}, async ({ server, client }) => {
    await client.listTools();
    await client.callTool('echo', { text: 'hello' });

    const ids = server.state.messages.filter((message) => message.id !== undefined).map((message) => message.id);
    assert.deepEqual(ids, [1, 2, 3]);
    assert.equal(new Set(ids).size, ids.length);
  });
});

test('the tool list comes back whole and a tool is called', async () => {
  await withClient({}, {}, async ({ server, client }) => {
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'add']);

    const result = await client.callTool('echo', { text: 'hello' });
    assert.equal(result.content[0].text, 'Called echo.');
    assert.equal(server.state.calls.length, 1);
    assert.deepEqual(server.state.calls[0].params, { name: 'echo', arguments: { text: 'hello' } });
  });
});

test('a tool the server does not have is refused', async () => {
  await withClient({}, {}, async ({ server, client }) => {
    await assert.rejects(
      client.callTool('nothing', {}),
      (error) => error.code === 'unknown-tool',
    );
    assert.equal(server.state.calls.length, 0);
  });
});

test('a server that speaks another protocol version is refused', async () => {
  await withClient({ protocolVersion: '1999-01-01' }, {}, async ({ client }) => {
    await assert.rejects(
      client.connect(),
      (error) => error.code === 'protocol-version',
    );
  });
});

test('a server that names the versions it speaks is tried again with one of them', async () => {
  await withClient({ initSupported: ['2025-06-18'], protocolVersion: '2025-06-18' }, {}, async ({ server, client }) => {
    const result = await client.connect();
    assert.equal(result.protocolVersion, '2025-06-18');
    assert.equal(server.state.messages.filter((message) => message.method === 'initialize').length, 2);
  });
});

test('exactly twenty pages are accepted and a twenty-first is refused', async () => {
  await withClient({ tools: fakeTools(20), pageSize: 1 }, {}, async ({ client }) => {
    const tools = await client.listTools();
    assert.equal(tools.length, 20);
  });

  await withClient({ tools: fakeTools(21), pageSize: 1 }, {}, async ({ client }) => {
    await assert.rejects(
      client.listTools(),
      (error) => error.code === 'discovery-pages',
    );
  });
});

test('exactly two megabytes are accepted and one byte more is refused', async () => {
  const twoMegabytes = 2 * 1024 * 1024;

  await withClient({ exactBodyBytes: twoMegabytes }, {}, async ({ client }) => {
    const tools = await client.listTools();
    assert.equal(tools.length, 2);
  });

  await withClient({ exactBodyBytes: twoMegabytes + 1 }, {}, async ({ client }) => {
    await assert.rejects(
      client.listTools(),
      (error) => error.code === 'discovery-bytes',
    );
  });
});

test('more than five hundred tools are refused and five hundred are accepted', async () => {
  await withClient({ tools: fakeTools(501) }, {}, async ({ client }) => {
    await assert.rejects(
      client.listTools(),
      (error) => error.code === 'too-many-tools',
    );
  });

  await withClient({ tools: fakeTools(500) }, {}, async ({ client }) => {
    const tools = await client.listTools();
    assert.equal(tools.length, 500);
  });
});

test('a tool name that repeats is refused and the list is not cut', async () => {
  const tools = [
    { name: 'same', description: 'The first one.' },
    { name: 'same', description: 'The second one.' },
  ];
  await withClient({ tools }, {}, async ({ client }) => {
    await assert.rejects(
      client.listTools(),
      (error) => error.code === 'duplicate-tools',
    );
  });
});

test('a cursor that repeats is refused', async () => {
  await withClient({ tools: fakeTools(50), pageSize: 1, repeatCursor: true }, {}, async ({ client }) => {
    await assert.rejects(
      client.listTools(),
      (error) => error.code === 'discovery-cursor',
    );
  });
});

test('the discovery stops when the time budget is used up', async () => {
  const clock = fakeClock();
  await withClient(
    { tools: fakeTools(50), pageSize: 1, onMessage: () => clock.advance(11_000) },
    { now: clock.now },
    async ({ client }) => {
      await assert.rejects(
        client.listTools(),
        (error) => error.code === 'discovery-timeout',
      );
    },
  );
});

test('a session that was lost is opened again and the list is fetched once more', async () => {
  await withClient({ expireAfter: 1 }, {}, async ({ server, client }) => {
    const tools = await client.listTools();
    assert.equal(tools.length, 2);
    assert.equal(server.state.messages.filter((message) => message.method === 'initialize').length, 2);
    assert.equal(server.state.messages.filter((message) => message.method === 'tools/list').length, 2);
  });
});

test('a call is never sent again when the session is lost, and the outcome is unknown', async () => {
  await withClient({ expireAfter: 2 }, {}, async ({ server, client }) => {
    await client.listTools();

    await assert.rejects(
      client.callTool('echo', { text: 'once' }),
      (error) => error.code === 'session-expired' && error.outcome === 'unknown',
    );
    assert.equal(server.state.calls.length, 1);
  });
});

test('a request of the server is answered with method not supported, and a ping is answered', async () => {
  await withClient({}, {}, async ({ server, client }) => {
    await client.connect();
    await server.state.streamReady;

    server.state.pushRequest('sampling/createMessage', 99);
    server.state.pushRequest('roots/list', 98);
    server.state.pushRequest('ping', 100);
    await waitFor(() => server.state.answers.length >= 3);

    const answer = (id) => server.state.answers.find((entry) => entry.id === id);
    assert.equal(answer(99).error.code, -32601);
    assert.equal(answer(99).error.message, 'method not supported');
    assert.equal(answer(98).error.code, -32601);
    assert.deepEqual(answer(100).result, {});
  });
});

test('a list change on the server stream is noticed', async () => {
  const server = await startFakeMcpServer();
  let seen = null;
  const client = createClient({ url: server.url, onToolsChanged: (info) => { seen = info; } });
  try {
    await client.connect();
    await server.state.streamReady;
    server.state.push({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    await waitFor(() => seen !== null);
    assert.equal(seen.reason, 'notification');
  } finally {
    await client.close();
    await server.close();
  }
});

test('the list is fetched again before a call when it is older than a minute', async () => {
  const clock = fakeClock();
  await withClient({}, { now: clock.now }, async ({ server, client }) => {
    await client.listTools();
    const before = server.state.messages.filter((message) => message.method === 'tools/list').length;

    clock.advance(61_000);
    await client.callTool('echo', {});

    const after = server.state.messages.filter((message) => message.method === 'tools/list').length;
    assert.equal(after, before + 1);
  });
});

test('a list that changed stops the call', async () => {
  const clock = fakeClock();
  await withClient({}, { now: clock.now }, async ({ server, client }) => {
    await client.listTools();
    server.config.tools = [...server.config.tools, { name: 'new_one', description: 'A tool that was not there.' }];
    clock.advance(61_000);

    await assert.rejects(
      client.callTool('echo', {}),
      (error) => error.code === 'tools-changed',
    );
    assert.equal(server.state.calls.length, 0);
  });
});

test('a call the user stops is aborted and the server is told', async () => {
  await withClient({ callDelayMs: 1000 }, {}, async ({ server, client }) => {
    const controller = new AbortController();
    const call = client.callTool('echo', {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);

    await assert.rejects(call, (error) => error.code === 'cancelled');
    await waitFor(() => server.state.cancelled.length === 1);
    assert.equal(server.state.cancelled[0].method, 'notifications/cancelled');
    assert.ok(server.state.cancelled[0].params.requestId);
  });
});

test('a call that is not answered with a stream stops at the quick limit', async () => {
  await withClient({ callDelayMs: 1000 }, { timeouts: { nonStream: 200, call: 5000 } }, async ({ client }) => {
    await assert.rejects(
      client.callTool('echo', {}),
      (error) => error.code === 'timeout',
    );
  });
});

test('a call that is answered with a stream may take longer than the quick limit', async () => {
  await withClient({ reply: 'stream', callDelayMs: 300 }, { timeouts: { nonStream: 100, call: 5000 } }, async ({ client }) => {
    const result = await client.callTool('echo', {});
    assert.equal(result.content[0].text, 'Called echo.');
  });
});

test('a server that never answers gives a timeout', async () => {
  await withClient({ hang: true }, { timeouts: { connect: 200 } }, async ({ client }) => {
    await assert.rejects(
      client.connect(),
      (error) => error.code === 'timeout',
    );
  });
});

test('an answer over two megabytes is refused', async () => {
  await withClient({ oversized: true }, {}, async ({ client }) => {
    await assert.rejects(
      client.callTool('echo', {}),
      (error) => error.code === 'too-large',
    );
  });
});

test('at most four calls of one connector run at the same time', async () => {
  await withClient({ callDelayMs: 60 }, {}, async ({ server, client }) => {
    await Promise.all(Array.from({ length: 8 }, () => client.callTool('echo', {})));
    assert.equal(server.state.maxConcurrent, 4);
  });
});

test('closing the client closes the session of the server', async () => {
  const server = await startFakeMcpServer();
  const client = createClient({ url: server.url });
  try {
    await client.connect();
    await client.close();
    await waitFor(() => server.state.deletes === 1);
    const closed = server.state.headers.find((entry) => entry.method === 'DELETE');
    assert.ok(closed.headers['mcp-session-id']);
  } finally {
    await server.close();
  }
});

test('a server without a server stream is still a good server', async () => {
  await withClient({ getStream: false }, {}, async ({ server, client }) => {
    const tools = await client.listTools();
    assert.equal(tools.length, 2);
    assert.equal(server.state.gets, 1);
  });
});

test('the address rules are kept', () => {
  const refused = (url) => assert.throws(
    () => createClient({ url }),
    (error) => error.code === 'invalid-url',
  );

  refused('http://example.com/mcp');
  refused('https://user:pass@example.com/mcp');
  refused('https://example.com/mcp#part');
  refused('not an address at all');
  refused('ftp://example.com/mcp');

  // Plain http is allowed on the computer itself.
  assert.ok(createClient({ url: 'http://127.0.0.1:9/mcp' }));
  assert.ok(createClient({ url: 'http://localhost:9/mcp' }));
  assert.ok(createClient({ url: 'http://[::1]:9/mcp' }));
});

test('a header the user sets by hand is checked', () => {
  const refused = (headers) => assert.throws(
    () => createClient({ url: 'https://example.com/mcp', auth: { type: 'headers', headers } }),
    (error) => error.code === 'invalid-header',
  );

  refused({ 'X-Key': 'one\r\ntwo' });
  refused({ 'X-Key': 'one\ntwo' });
  refused({ Host: 'example.com' });
  refused({ Cookie: 'a=b' });
  refused({ 'Content-Length': '5' });
  refused({ Authorization: 'Bearer x' });
  refused({ 'Sec-Fetch-Mode': 'cors' });
  refused({ 'Proxy-Authorization': 'x' });
  refused({ 'Bad Name': 'x' });

  // A header of its own is fine.
  assert.ok(createClient({ url: 'https://example.com/mcp', auth: { type: 'headers', headers: { 'X-Key': 'one' } } }));
});

test('a redirect with a credential is an error and the credential never travels', async () => {
  const other = await startFakeMcpServer();
  const server = await startFakeMcpServer({ redirect: { status: 302, location: other.url } });
  const client = createClient({ url: server.url, auth: { type: 'bearer', token: 'tok-abc123' } });
  try {
    await assert.rejects(
      client.connect(),
      (error) => error.code === 'redirect',
    );
    // The other site never saw a request, and the key never left.
    assert.equal(other.state.headers.length, 0);
    assert.equal(other.state.messages.length, 0);
  } finally {
    await client.close();
    await server.close();
    await other.close();
  }
});

test('a redirect to another path of the same server is an error too', async () => {
  const server = await startFakeMcpServer();
  server.config.redirect = { status: 307, location: `http://127.0.0.1:${server.port}/another/path` };
  const client = createClient({ url: server.url, auth: { type: 'bearer', token: 'tok-abc123' } });
  try {
    await assert.rejects(
      client.connect(),
      (error) => error.code === 'redirect',
    );
    // Only the first request was made, so the key never went to the other path.
    assert.equal(server.state.headers.length, 1);
  } finally {
    await client.close();
    await server.close();
  }
});

test('an error never carries the key or the query of the address', async () => {
  const server = await startFakeMcpServer({
    errorText: 'the key tok-abc123 and the query ?token=tok-abc123 are wrong',
  });
  const client = createClient({
    url: `${server.url}?token=tok-abc123`,
    auth: { type: 'bearer', token: 'tok-abc123' },
  });
  try {
    await assert.rejects(client.callTool('echo', {}), (error) => {
      assert.equal(error.code, 'server-error');
      assert.ok(!error.message.includes('tok-abc123'));
      assert.ok(!error.message.includes('token='));
      return true;
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test('a signal of the client stops every call it holds', async () => {
  const controller = new AbortController();
  const server = await startFakeMcpServer({ callDelayMs: 1000 });
  const client = createClient({ url: server.url, signal: controller.signal });
  try {
    await client.listTools();
    const call = client.callTool('echo', {});
    controller.abort();
    await assert.rejects(call, (error) => error.code === 'cancelled');
  } finally {
    await client.close();
    await server.close();
  }
});

test('the shared stream reader stops at the byte limit before it parses', async () => {
  const encoder = new TextEncoder();
  const response = {
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: encoder.encode(`event: message\ndata: ${'x'.repeat(1000)}\n\n`) };
          },
          cancel: async () => {},
          releaseLock() {},
        };
      },
    },
  };

  await assert.rejects(
    (async () => {
      for await (const event of readSse(response, undefined, { maxBytes: 100 })) {
        void event;
      }
    })(),
    (error) => error.name === 'StreamTooLargeError',
  );

  // Without a limit the same stream is read as it was before.
  const events = [];
  for await (const event of readSse(response, undefined, {})) {
    events.push(event);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].data.length, 1000);
});

test('after a lost session the next call opens a new one and works', async () => {
  await withClient({ expireAfter: 2 }, {}, async ({ server, client }) => {
    await client.listTools();
    await assert.rejects(client.callTool('echo', { text: 'lost' }), { code: 'session-expired' });

    const result = await client.callTool('echo', { text: 'again' });
    assert.ok(result);
    assert.equal(server.state.messages.filter((message) => message.method === 'initialize').length, 2);
  });
});

test('calls that start together share one handshake', async () => {
  await withClient({}, {}, async ({ server, client }) => {
    await Promise.all([client.callTool('echo', {}), client.callTool('echo', {}), client.callTool('echo', {})]);
    assert.equal(server.state.messages.filter((message) => message.method === 'initialize').length, 1);
  });
});

test('a list that changed stays refused until the change is approved', async () => {
  const clock = fakeClock();
  await withClient({}, { now: clock.now }, async ({ server, client }) => {
    await client.listTools();
    server.config.tools = [...server.config.tools, { name: 'new_one', description: 'A tool that was not there.' }];
    clock.advance(61_000);
    await assert.rejects(client.callTool('echo', {}), { code: 'tools-changed' });
    // The next call is refused too, although the list was fetched just now.
    await assert.rejects(client.callTool('echo', {}), { code: 'tools-changed' });
    assert.equal(server.state.calls.length, 0);

    client.acknowledgeToolsChange();
    await client.callTool('echo', {});
    assert.equal(server.state.calls.length, 1);
  });
});

test('closing the client stops a call that is running', async () => {
  await withClient({ callDelayMs: 2000 }, {}, async ({ client }) => {
    const call = client.callTool('echo', {});
    setTimeout(() => client.close(), 50);
    await assert.rejects(call);
  });
});

test('a key that travels in the query is taken out of an error', async () => {
  const server = await startFakeMcpServer({ errorText: 'the value qq9 is wrong' });
  const client = createClient({ url: `${server.url}?key=qq9`, auth: { type: 'none' } });
  try {
    await assert.rejects(client.callTool('echo', {}), (error) => !String(error.message).includes('qq9'));
  } finally {
    await client.close();
    await server.close();
  }
});
