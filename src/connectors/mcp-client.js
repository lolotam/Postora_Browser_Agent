// The MCP client of a remote connector.
//
// It speaks JSON-RPC 2.0 over the Streamable HTTP transport (see
// connectors/http-transport.js) and keeps the rules of the design:
// - the handshake, the session id and the protocol version,
// - a discovery with one budget: 30 seconds, 20 pages, 2 MB, and a cursor
//   that repeats is refused,
// - a tool list is complete or refused: more than 500 tools, or a name that
//   repeats, is an error and never a shorter list,
// - a call is never sent twice: when the session is lost after a call, the
//   outcome is unknown and the caller is told so,
// - the user stops a call with a signal: the request is aborted and the
//   server is told with a cancellation,
// - a server that asks the client for something is answered "not supported",
//   except for a ping,
// - an error never carries a secret.

import { HttpTransport, McpError } from './http-transport.js';

/**
 * The protocol revisions this client speaks, newest first. They are the
 * handshake-based revisions of the MCP specification, taken from its
 * versioning page on 2026-11-29:
 * https://modelcontextprotocol.io/specification/versioning
 * The revision 2026-07-28 is not among them: it drops the handshake and the
 * session, so a client that speaks it is a different one. The list moves with
 * the specification, which is why it is written in one place.
 */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** How long the handshake may take. */
export const CONNECT_TIMEOUT_MS = 20_000;

/** The whole budget of one discovery: the time, the pages and the bytes. */
export const DISCOVERY_BUDGET_MS = 30_000;
export const DISCOVERY_MAX_PAGES = 20;
export const DISCOVERY_MAX_BYTES = 2 * 1024 * 1024;

/** The most tools a server may list. More than that is refused, not cut. */
export const MAX_TOOLS = 500;

/** How long a tool call may take, and the most it may take. */
export const CALL_TIMEOUT_MS = 60_000;
export const CALL_TIMEOUT_MAX_MS = 180_000;

/**
 * A call that is not answered with an event stream stops after this. The
 * service worker sleeps after 30 seconds, and the keep-alive of a long call
 * is not verified in a browser yet, so a plain reply may not take longer.
 */
export const NON_STREAM_CALL_MS = 25_000;

/** How many calls one connector may have in flight at the same time. */
export const MAX_CONCURRENT_CALLS = 4;

/**
 * How often the worker calls a harmless extension API while a call is in
 * flight, so it does not sleep through it. This is not verified in a real
 * browser yet, which is why a call that is not answered with an event stream
 * still stops after 25 seconds.
 */
export const WORKER_KEEP_ALIVE_MS = 20_000;

/** A tool list older than this is fetched again before a call. */
export const LIST_MAX_AGE_MS = 60_000;

/** The name and the version the client gives the server in the handshake. */
const CLIENT_NAME = 'postora-browser-agent';

/** The limits of one client, as the design writes them. */
const DEFAULT_LIMITS = {
  maxPages: DISCOVERY_MAX_PAGES,
  maxBytes: DISCOVERY_MAX_BYTES,
  maxTools: MAX_TOOLS,
  maxConcurrentCalls: MAX_CONCURRENT_CALLS,
  responseBytes: 2 * 1024 * 1024,
};

/** The times of one client, as the design writes them. */
const DEFAULT_TIMEOUTS = {
  connect: CONNECT_TIMEOUT_MS,
  discovery: DISCOVERY_BUDGET_MS,
  call: CALL_TIMEOUT_MS,
  nonStream: NON_STREAM_CALL_MS,
  streamIdle: 10 * 60_000,
};

/** The version of the extension, when the manifest is there. */
function extensionVersion() {
  try {
    if (typeof chrome !== 'undefined' && chrome?.runtime?.getManifest) {
      return chrome.runtime.getManifest().version ?? '';
    }
  } catch {
    // there is no manifest outside the extension
  }
  return '';
}

/** The newest revision of the list that the server names as well. */
function sharedVersion(named) {
  if (!Array.isArray(named)) return '';
  for (const version of SUPPORTED_MCP_PROTOCOL_VERSIONS) {
    if (named.includes(version)) return version;
  }
  return '';
}

/** True when two tool lists hold the same tools, in any order. */
function sameTools(left, right) {
  if (left.length !== right.length) return false;
  const before = new Map(left.map((tool) => [tool?.name, JSON.stringify(tool)]));
  for (const tool of right) {
    if (before.get(tool?.name) !== JSON.stringify(tool)) return false;
  }
  return true;
}

/**
 * Keeps the service worker awake while a call is in flight, by calling a
 * harmless extension API every 20 seconds. Outside the extension there is
 * nothing to call, and the call is then bounded by the times of the client.
 */
function keepWorkerAwake() {
  if (typeof chrome === 'undefined' || !chrome?.runtime?.getPlatformInfo) return null;
  return setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch {
      // the worker is asleep, or the extension is gone
    }
  }, WORKER_KEEP_ALIVE_MS);
}

/**
 * The client of one remote connector. It holds no storage and no state
 * between calls: it opens a session, lists the tools of the server and calls
 * them. The registry (a later task) owns the list and the approval.
 *
 * `createClient({url, auth, fetch, signal, now})` gives a client with
 * `connect`, `listTools`, `callTool` and `close`.
 *
 * A local connector speaks the same protocol over the native channel, so it
 * brings its own transport instead of the HTTP one.
 */
export function createClient({
  url,
  auth,
  fetch: fetchImpl,
  signal,
  now = () => Date.now(),
  clientInfo = { name: CLIENT_NAME, version: extensionVersion() },
  timeouts = {},
  limits = {},
  onToolsChanged = null,
  // The sign-in of the connector. A connector that signs in with OAuth asks
  // it for the token of every request, so the token never sits in the list
  // of the connectors.
  authProvider = null,
  connector = null,
  transport: givenTransport = null,
} = {}) {
  const transport = givenTransport ?? new HttpTransport({ url, auth, fetch: fetchImpl, authProvider, connector });
  const limitsUsed = { ...DEFAULT_LIMITS, ...limits };
  const timesUsed = { ...DEFAULT_TIMEOUTS, ...timeouts };

  let nextId = 1;
  let connected = false;
  let closed = false;
  let tools = [];
  let toolsFetchedAt = 0;
  let serverInfo = null;
  let capabilities = {};
  let streamAbort = null;
  let connecting = null;
  let refreshing = null;
  let changed = false;
  // Closing the client stops every request it holds, queued or running.
  const lifetime = new AbortController();
  let active = 0;
  const waiting = [];

  /** Takes one of the free slots of the connector, waiting when there is none. */
  async function takeSlot() {
    if (active < limitsUsed.maxConcurrentCalls) {
      active += 1;
      return;
    }
    // The slot is handed over by freeSlot, which keeps the count as it is.
    await new Promise((resolve) => waiting.push(resolve));
  }

  /** Gives a slot back to the next call that waits for one. */
  function freeSlot() {
    const next = waiting.shift();
    if (next) {
      next();
      return;
    }
    active -= 1;
  }

  /** Sends one message and gives the answer of the server. */
  async function send(message, { timeoutMs, nonStreamMs = 0, idleMs = 0, maxBytes, signal: ownSignal } = {}) {
    return transport.post(message, {
      // Both the signal of the client and the one of the call stop the request.
      signal: AbortSignal.any([lifetime.signal, signal, ownSignal].filter(Boolean)),
      timeoutMs,
      nonStreamMs,
      // A stream that stays quiet for the whole time the request may take is
      // a stream that will not answer.
      idleMs: idleMs || timeoutMs,
      maxBytes,
      onMessage: handleIncoming,
    });
  }

  /**
   * A message the server sent that is not the answer to our request: a
   * notification, or a request the server makes of the client.
   */
  function handleIncoming(message) {
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string' && message.id !== undefined && message.id !== null) {
      // The server asks the client for something. This client does nothing
      // but ping, so every other request is answered "not supported".
      answerServerRequest(message).catch(() => {});
      return;
    }
    if (message.method === 'notifications/tools/list_changed') {
      onToolsChanged?.({ tools: tools.slice(), reason: 'notification' });
    }
  }

  /** The answer of the client to a request of the server. */
  async function answerServerRequest(message) {
    const id = message.id;
    if (message.method === 'ping') {
      await send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    await send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'method not supported' },
    });
  }

  /** The handshake: the initialize request and the notification that follows it. */
  async function handshake() {
    const sendInitialize = async (version) => {
      const request = {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'initialize',
        params: { protocolVersion: version, capabilities: {}, clientInfo },
      };
      const { reply } = await send(request, { timeoutMs: timesUsed.connect });
      return reply;
    };

    let reply = await sendInitialize(SUPPORTED_MCP_PROTOCOL_VERSIONS[0]);
    if (reply?.error) {
      // The server did not take the newest revision. If it named the ones it
      // speaks, the newest of them that this client knows is tried.
      const shared = sharedVersion(reply.error?.data?.supported);
      if (!shared) {
        throw new McpError(`The connector refused the handshake: ${transport.scrub(reply.error.message ?? 'no reason')}`, { code: 'protocol' });
      }
      reply = await sendInitialize(shared);
      if (reply?.error) {
        throw new McpError(`The connector refused the handshake: ${transport.scrub(reply.error.message ?? 'no reason')}`, { code: 'protocol' });
      }
    }
    if (!reply?.result) {
      throw new McpError('The connector did not answer the handshake.', { code: 'protocol' });
    }
    const agreed = reply.result.protocolVersion;
    if (!SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(agreed)) {
      throw new McpError(`The connector speaks a protocol version this extension does not know (${transport.scrub(String(agreed ?? 'none'))}).`, { code: 'protocol-version' });
    }
    transport.protocolVersion = agreed;
    // The server has answered the handshake; the client says it is ready.
    await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, { timeoutMs: timesUsed.connect });
    return {
      serverInfo: reply.result.serverInfo ?? null,
      capabilities: reply.result.capabilities ?? {},
      protocolVersion: agreed,
    };
  }

  /** Opens the session of the connector and starts the optional server stream. */
  async function connect() {
    if (closed) throw new McpError('This connector is closed.', { code: 'closed' });
    if (connected) {
      return { serverInfo, capabilities, protocolVersion: transport.protocolVersion };
    }
    // One handshake at a time: calls that arrive together share it, so they
    // never overwrite each other's session.
    connecting ??= (async () => {
      const result = await handshake();
      if (closed) throw new McpError('This connector is closed.', { code: 'closed' });
      connected = true;
      serverInfo = result.serverInfo;
      capabilities = result.capabilities;
      openServerStream();
      return result;
    })().finally(() => { connecting = null; });
    return connecting;
  }

  /** Opens a new session after the old one was lost. */
  async function reinitialize() {
    transport.sessionId = '';
    connected = false;
    streamAbort?.abort();
    streamAbort = null;
    const result = await handshake();
    connected = true;
    serverInfo = result.serverInfo;
    capabilities = result.capabilities;
    openServerStream();
    return result;
  }

  /**
   * The channel of the transport was replaced.
   *
   * A local connector that lost its channel opens a new one, and the program
   * of the new channel is a new program: the handshake runs again, so the
   * call that follows it goes to a server that was told who the client is.
   */
  async function channelReplaced() {
    if (closed) return;
    await reinitialize();
  }

  // A transport that opens a channel of its own tells the client, so the
  // handshake runs again on the new channel. The HTTP transport never does.
  transport.onNewChannel = channelReplaced;

  /**
   * The optional event stream of the server. A server that has no stream
   * answers 405, which is not a failure; the stream is closed with the client.
   */
  function openServerStream() {
    const controller = new AbortController();
    streamAbort = controller;
    const run = async () => {
      const stream = transport.openStream({
        signal: controller.signal,
        idleMs: timesUsed.streamIdle,
        maxBytes: limitsUsed.responseBytes,
      });
      for await (const message of stream) {
        handleIncoming(message);
      }
    };
    run().catch(() => {});
  }

  /**
   * The tool list of the server, fetched page by page. The whole discovery has
   * one budget: the time, the pages and the bytes. A cap that is reached
   * refuses the list, so nothing is pinned from a list that is not whole.
   */
  async function discover() {
    // A discovery of a local connector never starts a program: the transport
    // is told that a list is fetched, so a program that is not running stays
    // not running.
    const discovery = typeof transport.beginDiscovery === 'function';
    if (discovery) transport.beginDiscovery();
    try {
      return await runDiscovery();
    } finally {
      if (discovery && typeof transport.endDiscovery === 'function') transport.endDiscovery();
    }
  }

  /** The discovery itself, without the guard of the flag. */
  async function runDiscovery() {
    const started = now();
    const found = [];
    const cursors = new Set();
    let cursor = '';
    let bytes = 0;
    let pages = 0;
    for (;;) {
      const elapsed = now() - started;
      if (elapsed > timesUsed.discovery) {
        throw new McpError('The tool list took longer than the discovery budget allows.', { code: 'discovery-timeout' });
      }
      const remaining = Math.max(1, timesUsed.discovery - elapsed);
      const request = {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/list',
        params: cursor ? { cursor } : {},
      };
      let answer;
      try {
        answer = await send(request, {
          timeoutMs: Math.min(remaining, timesUsed.connect),
          maxBytes: Math.max(1, limitsUsed.maxBytes - bytes),
        });
      } catch (error) {
        if (error?.code === 'too-large') {
          throw new McpError('The tool list was larger than the discovery budget allows.', { code: 'discovery-bytes' });
        }
        throw error;
      }
      bytes += answer.bytes ?? 0;
      pages += 1;
      if (bytes > limitsUsed.maxBytes) {
        throw new McpError('The tool list was larger than the discovery budget allows.', { code: 'discovery-bytes' });
      }
      const reply = answer.reply;
      if (!reply || reply.error) {
        throw new McpError(`The connector did not answer with a tool list: ${transport.scrub(reply?.error?.message ?? 'no list')}`, { code: 'protocol' });
      }
      const page = reply.result?.tools;
      if (!Array.isArray(page)) {
        throw new McpError('The connector did not answer with a tool list.', { code: 'protocol' });
      }
      // A loop and not a spread: a big page must not pass the argument limit.
      for (const tool of page) found.push(tool);
      if (found.length > limitsUsed.maxTools) {
        throw new McpError(`The connector lists more than ${limitsUsed.maxTools} tools, so it is refused.`, { code: 'too-many-tools' });
      }
      const next = reply.result?.nextCursor;
      if (!next) break;
      if (cursors.has(next)) {
        throw new McpError('The connector repeated a page cursor, so the tool list is refused.', { code: 'discovery-cursor' });
      }
      if (pages >= limitsUsed.maxPages) {
        throw new McpError(`The connector lists more than ${limitsUsed.maxPages} pages, so the tool list is refused.`, { code: 'discovery-pages' });
      }
      cursors.add(next);
      cursor = next;
    }
    const names = new Set();
    for (const tool of found) {
      const name = tool?.name;
      if (typeof name !== 'string' || !name) {
        throw new McpError('A tool of the list has no name, so the tool list is refused.', { code: 'protocol' });
      }
      if (names.has(name)) {
        throw new McpError('The connector lists a tool name twice, so the tool list is refused.', { code: 'duplicate-tools' });
      }
      names.add(name);
    }
    return found;
  }

  /**
   * The tool list of the server. A session that was lost is opened again and
   * the list is fetched once more: a list is a read, so fetching it twice is
   * allowed.
   */
  async function listTools() {
    if (closed) throw new McpError('This connector is closed.', { code: 'closed' });
    if (!connected) await connect();
    let found;
    try {
      found = await discover();
    } catch (error) {
      if (error?.code !== 'session-expired') throw error;
      await reinitialize();
      found = await discover();
    }
    tools = found;
    toolsFetchedAt = now();
    return found;
  }

  /**
   * The tool list is fetched again when it is older than a minute. A list that
   * changed since the last fetch stops the call: the tools of a connector are
   * only callable while the user has approved the list they belong to.
   */
  async function refreshToolsIfOld() {
    // A list that changed stays refused until the registry says the user
    // approved the new one.
    if (changed) throw new McpError('The tool list of this connector changed, so the call was refused.', { code: 'tools-changed' });
    if (!toolsFetchedAt) {
      await listTools();
      return;
    }
    if (now() - toolsFetchedAt <= LIST_MAX_AGE_MS) return;
    // One refresh at a time: calls that arrive together share its answer.
    refreshing ??= (async () => {
      const before = tools;
      const fresh = await listTools();
      if (!sameTools(before, fresh)) {
        changed = true;
        onToolsChanged?.({ tools: fresh, reason: 'changed' });
        throw new McpError('The tool list of this connector changed, so the call was refused.', { code: 'tools-changed' });
      }
    })().finally(() => { refreshing = null; });
    await refreshing;
  }

  /** Tells the server that a call is over and will not be answered. */
  async function cancelCall(id, reason) {
    if (closed) return;
    try {
      await send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: {
          requestId: id,
          reason: reason === 'timeout' ? 'The call took longer than it may take.' : 'The user stopped the call.',
        },
      }, { timeoutMs: 5000 });
    } catch {
      // The server may be gone; the call is over either way.
    }
  }

  /**
   * Calls one tool of the server. A call is never sent twice: when the
   * session is lost after the call was sent, the outcome is unknown.
   */
  async function callTool(name, args, { signal: ownSignal } = {}) {
    if (closed) throw new McpError('This connector is closed.', { code: 'closed' });
    if (!connected) await connect();
    await takeSlot();
    try {
      if (closed) throw new McpError('This connector is closed.', { code: 'closed' });
      await refreshToolsIfOld();
      if (!tools.some((tool) => tool?.name === name)) {
        throw new McpError(`The connector has no tool called "${name}".`, { code: 'unknown-tool' });
      }
      const request = {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name, arguments: args ?? {} },
      };
      const keepAlive = keepWorkerAwake();
      const usedSession = transport.sessionId;
      let reply;
      try {
        const answer = await send(request, {
          timeoutMs: Math.min(timesUsed.call, CALL_TIMEOUT_MAX_MS),
          nonStreamMs: timesUsed.nonStream,
          maxBytes: limitsUsed.responseBytes,
          signal: ownSignal,
        });
        reply = answer.reply;
      } catch (error) {
        if (error?.code === 'session-expired') {
          // The call may have run on the server, so the outcome is unknown and
          // the call is not sent again. The session is gone, so the next call
          // opens a new one instead of failing the same way.
          // A late answer of an old session must not clear a newer one.
          if (transport.sessionId === usedSession) {
            connected = false;
            transport.sessionId = '';
            streamAbort?.abort();
            streamAbort = null;
          }
          throw new McpError('The session of this connector was lost during the call, so the outcome is unknown and the call was not sent again.', {
            code: 'session-expired',
            outcome: 'unknown',
          });
        }
        if (error?.code === 'cancelled' || error?.code === 'timeout') {
          await cancelCall(request.id, error.code);
        }
        throw error;
      } finally {
        if (keepAlive) clearInterval(keepAlive);
      }
      if (reply?.error) {
        throw new McpError(transport.scrub(reply.error.message ?? 'The connector refused the call.'), { code: 'server-error' });
      }
      if (!reply) {
        throw new McpError('The connector did not answer the call.', { code: 'protocol' });
      }
      return reply.result ?? {};
    } finally {
      freeSlot();
    }
  }

  /** Closes the session of the server and stops everything this client does. */
  async function close() {
    if (closed) return;
    closed = true;
    connected = false;
    lifetime.abort();
    streamAbort?.abort();
    streamAbort = null;
    try {
      await transport.deleteSession({ signal });
    } catch {
      // The server may not let the client close the session; it is closed
      // here either way.
    }
    transport.sessionId = '';
  }

  return {
    connect,
    listTools,
    callTool,
    close,
    /** The user approved the new tool list: calls may go on. */
    acknowledgeToolsChange() {
      changed = false;
    },
    /** The session the server gave, for the pages that show the state. */
    get sessionId() {
      return transport.sessionId;
    },
    /** The tools of the last list, for the pages that show them. */
    get tools() {
      return tools.slice();
    },
    /** The name and the version of the server, after the handshake. */
    get serverInfo() {
      return serverInfo;
    },
  };
}

export { McpError } from './http-transport.js';
