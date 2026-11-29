// A small MCP server for the tests.
//
// It speaks the Streamable HTTP transport over a socket on the computer
// itself, so no test reaches the internet. It answers with JSON or with an
// event stream, keeps sessions, pages the tool list, hangs when it is told
// to, and can answer with a redirect, with a body that is too large, or with
// a body of an exact size.

import http from 'node:http';

/** The tools a server lists when the test does not say otherwise. */
const DEFAULT_TOOLS = [
  {
    name: 'echo',
    description: 'Says back what it is given.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'add',
    description: 'Adds two numbers.',
    inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
  },
];

/** The tools of a list of the given size, each with its own name. */
export function fakeTools(count) {
  return Array.from({ length: count }, (_entry, index) => ({
    name: `tool_${index}`,
    description: `Tool number ${index}.`,
    inputSchema: { type: 'object', properties: {} },
  }));
}

/** Waits for a while, so a test can see a call that is still running. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The body of a request, as text. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * A body of exactly `target` characters: the description of the first tool
 * is padded until the whole body has that size. Everything is ASCII, so the
 * size in characters is the size in bytes.
 */
function bodyOfExactSize(payload, target) {
  const tools = payload?.result?.tools;
  if (!Array.isArray(tools) || !tools.length) return JSON.stringify(payload);
  const tool = { ...tools[0], description: '' };
  const withEmpty = { ...payload, result: { ...payload.result, tools: [tool, ...tools.slice(1)] } };
  const empty = JSON.stringify(withEmpty);
  const pad = target - empty.length;
  if (pad < 0) return empty;
  tool.description = 'x'.repeat(pad);
  return JSON.stringify(withEmpty);
}

/**
 * Starts a fake MCP server and gives back its address and its state. The
 * state holds what the server received, so a test can look at the handshake,
 * the session, the calls and the cancellations.
 */
export async function startFakeMcpServer(options = {}) {
  const config = {
    tools: DEFAULT_TOOLS,
    pageSize: 0,
    sessions: true,
    reply: 'json',
    getStream: true,
    hang: false,
    oversized: false,
    exactBodyBytes: 0,
    redirect: null,
    expireAfter: 0,
    callDelayMs: 0,
    protocolVersion: '2025-11-25',
    /** The versions the server names when it refuses the first handshake. */
    initSupported: null,
    /** The text of the error the server answers a call with. */
    errorText: '',
    /** True when the server always answers with the same page cursor. */
    repeatCursor: false,
    /** The request the server sends of its own before it answers. */
    serverRequest: null,
    onMessage: null,
    ...options,
  };
  // The list of the tools is copied, so a test that changes it does not
  // change the list of the next server.
  config.tools = [...config.tools];

  const state = {
    /** Every JSON-RPC message the server received. */
    messages: [],
    /** The headers of every request the server received. */
    headers: [],
    /** The cancellation notifications the server received. */
    cancelled: [],
    /** The tools/call requests the server received. */
    calls: [],
    /** The answers the client gave to the requests of the server. */
    answers: [],
    /** The sessions the server handed out. */
    sessions: new Set(),
    /** How many requests each session carried. */
    sessionCounts: new Map(),
    /** True once a session was lost. */
    expired: false,
    /** True once the server refused the first handshake on purpose. */
    handshakeRefused: false,
    /** How many calls run at the same time, and the most that ever did. */
    concurrent: 0,
    maxConcurrent: 0,
    /** How many DELETE requests the server received. */
    deletes: 0,
    /** How many GET requests the server received. */
    gets: 0,
    /** The open server streams. */
    streams: [],
  };

  let resolveStream;
  /** Resolves when the client has opened the server stream. */
  state.streamReady = new Promise((resolve) => {
    resolveStream = resolve;
  });

  /** Sends a message to the client on every open server stream. */
  state.push = (message) => {
    for (const stream of state.streams) {
      try {
        stream.res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      } catch {
        // the stream is gone
      }
    }
  };

  /** Sends a request of the server to the client on the server stream. */
  state.pushRequest = (method, id) => {
    state.push({ jsonrpc: '2.0', id, method });
  };

  let sessionCounter = 0;

  /**
   * The answer of the server to a request, in the style the test asked for.
   * A stream answers with its headers first, so the client learns that it is
   * a stream before the answer itself is ready.
   */
  async function sendResult(res, payload, extra = {}, huge = false, delayMs = 0) {
    if (config.reply === 'stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        ...extra,
      });
      res.flushHeaders?.();
      if (config.serverRequest) {
        res.write(`event: message\ndata: ${JSON.stringify(config.serverRequest)}\n\n`);
      }
      if (delayMs) await sleep(delayMs);
      res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
      return;
    }
    if (delayMs) await sleep(delayMs);
    let body = JSON.stringify(payload);
    if (config.exactBodyBytes) body = bodyOfExactSize(payload, config.exactBodyBytes);
    if (huge) {
      body = JSON.stringify({
        ...payload,
        result: { content: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] },
      });
    }
    res.writeHead(200, { 'content-type': 'application/json', ...extra });
    res.end(body);
  }

  /** The answer of the server to a request that it refuses. */
  function sendError(res, message, code, text, data = null) {
    const error = { code, message: text };
    if (data) error.data = data;
    sendResult(res, { jsonrpc: '2.0', id: message.id, error });
  }

  /** The tool list of one page. */
  function pageOfTools(cursor) {
    const start = cursor ? Number(cursor) : 0;
    const size = config.pageSize || config.tools.length;
    const slice = config.tools.slice(start, start + size);
    const result = { tools: slice };
    if (config.repeatCursor) {
      result.nextCursor = 'the_same_cursor';
      return result;
    }
    if (start + size < config.tools.length) result.nextCursor = String(start + size);
    return result;
  }

  async function handle(req, res) {
    state.headers.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    if (config.redirect) {
      res.writeHead(config.redirect.status ?? 302, { location: config.redirect.location });
      res.end();
      return;
    }
    if (config.hang) return; // the server never answers
    const body = req.method === 'POST' ? await readBody(req) : '';

    if (req.method === 'GET') {
      state.gets += 1;
      if (!config.getStream) {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders?.();
      const stream = { res };
      state.streams.push(stream);
      resolveStream?.();
      req.on('close', () => {
        state.streams = state.streams.filter((entry) => entry !== stream);
      });
      return;
    }

    if (req.method === 'DELETE') {
      state.deletes += 1;
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }

    let message;
    try {
      message = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    state.messages.push(message);
    config.onMessage?.(message, state);
    if (message.method === 'tools/call') state.calls.push(message);

    // A session that the server lost answers 404.
    const session = req.headers['mcp-session-id'];
    if (session && config.expireAfter && !state.expired) {
      const count = (state.sessionCounts.get(session) ?? 0) + 1;
      state.sessionCounts.set(session, count);
      if (count > config.expireAfter) {
        state.expired = true;
        state.sessions.delete(session);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'the session expired' }));
        return;
      }
    }

    // A notification and the answer of the client are both taken and closed.
    if (!message.method) {
      state.answers.push(message);
      res.writeHead(202);
      res.end();
      return;
    }
    if (message.id === undefined || message.id === null) {
      if (message.method === 'notifications/cancelled') state.cancelled.push(message);
      res.writeHead(202);
      res.end();
      return;
    }

    if (message.method === 'initialize') {
      // A server that names the versions it speaks refuses the first
      // handshake, so the client can try one of them.
      if (config.initSupported && !state.handshakeRefused) {
        state.handshakeRefused = true;
        sendError(res, message, -32602, 'unsupported protocol version', { supported: config.initSupported });
        return;
      }
      let sessionHeader = {};
      if (config.sessions) {
        sessionCounter += 1;
        const id = `sess_${sessionCounter}`;
        state.sessions.add(id);
        sessionHeader = { 'mcp-session-id': id };
      }
      await sendResult(res, {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: config.protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'fake-mcp', version: '1.0.0' },
          instructions: 'A fake server for the tests.',
        },
      }, sessionHeader);
      return;
    }

    if (message.method === 'tools/list') {
      await sendResult(res, { jsonrpc: '2.0', id: message.id, result: pageOfTools(message.params?.cursor) });
      return;
    }

    if (message.method === 'tools/call') {
      state.concurrent += 1;
      state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
      try {
        if (config.errorText) {
          await sendError(res, message, -32000, config.errorText);
          return;
        }
        await sendResult(res, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: `Called ${message.params?.name}.` }],
            isError: false,
          },
        }, {}, config.oversized, config.callDelayMs);
      } finally {
        state.concurrent -= 1;
      }
      return;
    }

    if (message.method === 'ping') {
      await sendResult(res, { jsonrpc: '2.0', id: message.id, result: {} });
      return;
    }

    await sendError(res, message, -32601, 'method not found');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      try {
        res.destroy();
      } catch {
        // the reply is gone
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  /** Stops the server and every stream it holds open. */
  async function close() {
    for (const stream of state.streams) {
      try {
        stream.res.destroy();
      } catch {
        // the stream is gone
      }
    }
    state.streams = [];
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    state,
    /** The settings of the server, so a test may change one while it runs. */
    config,
    close,
  };
}
