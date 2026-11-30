// The native transport of a local connector.
//
// The program of a local connector is started by the private native host, and
// the JSON-RPC messages travel over the native channel in both directions.
// The shape of this module is the shape of the HTTP transport (see
// connectors/http-transport.js), so the client of the MCP speaks both
// without knowing which one it has.
//
// The rules of the design:
// - the channel is opened only after the user asked for it: the agent never
//   starts a program,
// - a channel that was lost is opened again on the next call, and the client
//   handshakes again, because a new program is a new session,
// - a message over the limit of the host is refused, and a tool list that
//   does not fit is never pinned,
// - the values of the environment variables never show up in a message.
//
// The store build has no native host: this file is empty there.
// @store-strip-start
import { HOST_NAME } from '../native/client.js';
import { McpError } from './http-transport.js';

/** The most of a reply the client reads. A bigger one is refused. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** The size of a text in bytes, as it is written. */
function sizeOf(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value ?? null)).length;
  } catch {
    return Infinity;
  }
}

/**
 * Looks at the program of a local connector without starting it.
 *
 * The host resolves the command, hashes the program file and hashes the
 * command. The card of the user shows what it found, and the same two
 * hashes are what the host checks again before every start.
 */
export async function inspectLocal(connector = {}, { runtime = globalThis.chrome?.runtime, hostName = HOST_NAME, timeoutMs = 20_000 } = {}) {
  if (!runtime?.connectNative) {
    throw new McpError('The private native host is not installed.', { code: 'no-host' });
  }
  const port = runtime.connectNative(hostName);
  try {
    return await new Promise((resolve, reject) => {
      const done = (error, value) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(
        () => done(new McpError('The private native host did not answer.', { code: 'timeout' })),
        timeoutMs,
      );
      port.onMessage.addListener((reply) => {
        if (reply?.type === 'connector-inspected') {
          done(null, reply);
          return;
        }
        if (reply?.type === 'connector-error') {
          done(new McpError(String(reply?.error ?? 'The program could not be found.'), { code: String(reply?.code ?? 'error') }));
        }
      });
      port.onDisconnect.addListener(() => done(new McpError('The private native host is not installed.', { code: 'no-host' })));
      port.postMessage({
        type: 'connector-inspect',
        connector: {
          command: String(connector.command ?? ''),
          args: Array.isArray(connector.args) ? connector.args : [],
          cwd: String(connector.cwd ?? ''),
          envNames: Array.isArray(connector.envNames) ? connector.envNames : [],
        },
      });
    });
  } finally {
    try {
      port.disconnect();
    } catch {
      // The port is gone anyway.
    }
  }
}

/**
 * The transport of one local connector.
 *
 * `connector` holds the command, the arguments, the working directory, the
 * names of the variables and their values. `approval` gives the approval the
 * user gave, and the host checks it again before the program starts.
 */
export class NativeTransport {
  /** The id of the connector, as the session of the channel. */
  sessionId = '';

  /** The protocol version the handshake agreed on. */
  protocolVersion = '';

  /**
   * Whether the channel may be opened. It is false until the user asked for
   * the program to start: the agent never starts one.
   */
  allowStart = false;

  /**
   * Told when a channel was replaced by a new one. The client of the MCP
   * handshakes again, because the new channel is a new program and a new
   * session.
   */
  onNewChannel = null;

  #runtime;
  #hostName;
  #connector;
  #approval;
  #port = null;
  #pending = new Map();
  #epoch = 0;
  #opening = null;
  /** True while the client says who it is on a channel that was just opened. */
  #inHandshake = false;
  #ready = null;
  #onMessage = null;
  #queue = [];
  #waiters = [];
  #secrets = [];
  #stderr = '';
  // Whether a discovery is running. A discovery never starts a program that
  // is not running: it asks for the start card instead.
  #discovery = false;

  constructor({ connector = null, approval = null, runtime = globalThis.chrome?.runtime, hostName = HOST_NAME } = {}) {
    this.#runtime = runtime;
    this.#hostName = hostName;
    this.#connector = connector ?? {};
    this.#approval = typeof approval === 'function' ? approval : async () => approval;
    this.sessionId = typeof this.#connector.id === 'string' ? this.#connector.id : '';
    const env = this.#connector.env && typeof this.#connector.env === 'object' ? this.#connector.env : {};
    this.#secrets = Object.values(env).filter((value) => typeof value === 'string' && value.length > 0);
  }

  /** How many channels this transport has opened. A new one is a new session. */
  get channelEpoch() {
    return this.#epoch;
  }

  /** Told that a discovery is running: it never starts a program. */
  beginDiscovery() {
    this.#discovery = true;
  }

  /** The discovery is over. */
  endDiscovery() {
    this.#discovery = false;
  }

  /** The address as it may be shown: the program of the connector. */
  get safeUrl() {
    return String(this.#connector.program ?? this.#connector.command ?? '');
  }

  /** The last standard error of the program, for the page of the connector. */
  get stderrText() {
    return this.#stderr;
  }

  /** A text with the secrets of this connector taken out of it. */
  scrub(text) {
    let out = String(text ?? '');
    for (const secret of this.#secrets) {
      if (secret.length >= 3) out = out.split(secret).join('[redacted]');
    }
    return out;
  }

  /**
   * Sends one JSON-RPC message and gives the answer of the server.
   *
   * A message without an id is a notification: the server does not answer it,
   * and the call ends as soon as the message is on its way.
   */
  async post(message, { signal = null, timeoutMs = 60_000, maxBytes = MAX_RESPONSE_BYTES, onMessage = null } = {}) {
    if (onMessage) this.#onMessage = onMessage;
    // A call that was cancelled before it started is never sent.
    if (signal?.aborted) throw new McpError('The call was cancelled.', { code: 'cancelled' });
    // The messages of the handshake of a new channel go through the channel
    // that is being made; every other call waits until it is ready.
    const ownHandshake = this.#inHandshake
      && (message?.method === 'initialize'
        || message?.method === 'notifications/initialized'
        // The answer of the client to a request the server made meanwhile.
        || (message?.method === undefined && message?.id !== undefined));
    if (!ownHandshake) await this.#ensureChannel();
    if (signal?.aborted) throw new McpError('The call was cancelled.', { code: 'cancelled' });
    if (!this.#port) throw new McpError('This local connector is not running.', { code: 'not-started' });
    const id = message?.id;
    if (id === undefined || id === null) {
      this.#port.postMessage({ type: 'connector-send', message });
      return { status: 202, reply: null, bytes: 0 };
    }
    const key = String(id);
    const answer = new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.#pending.delete(key);
          reject(new McpError('The local connector did not answer in time.', { code: 'timeout' }));
        }, timeoutMs)
        : null;
      const onAbort = () => {
        this.#pending.delete(key);
        if (timer) clearTimeout(timer);
        reject(new McpError('The call was cancelled.', { code: 'cancelled' }));
      };
      this.#pending.set(key, { resolve, reject, timer, onAbort });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      this.#port.postMessage({ type: 'connector-send', message });
    } catch {
      this.#pending.delete(key);
      throw new McpError('The local connector could not be reached.', { code: 'network' });
    }
    const reply = await answer;
    const bytes = sizeOf(reply);
    if (bytes > maxBytes) {
      throw new McpError(`The local connector answered with more than ${bytes} bytes.`, { code: 'too-large' });
    }
    return { status: 200, reply, bytes };
  }

  /**
   * The messages the server sends on its own: a notification, or a request
   * the server makes of the client. The local server has no stream of its
   * own, so these are the frames that arrive between two calls.
   */
  async *openStream({ signal = null } = {}) {
    for (;;) {
      const next = await this.#nextMessage(signal);
      if (!next) return;
      yield next;
    }
  }

  /** The next message of the server that is not the answer to a call. */
  #nextMessage(signal) {
    if (this.#queue.length) return Promise.resolve(this.#queue.shift());
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { resolve: null, onAbort: null, signal: null };
      waiter.onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        waiter.resolve(null);
      };
      waiter.resolve = (message) => {
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        resolve(message);
      };
      waiter.signal = signal;
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  /**
   * Closes the channel. The program of the connector goes with it: the host
   * stops it when the channel closes.
   */
  async deleteSession() {
    const port = this.#port;
    this.#port = null;
    this.#failPending(new McpError('The local connector was closed.', { code: 'closed' }));
    try {
      port?.postMessage({ type: 'connector-close' });
    } catch {
      // The channel is gone anyway.
    }
    try {
      port?.disconnect();
    } catch {
      // The channel is gone anyway.
    }
    return true;
  }

  /** Opens the channel, when it is not open. */
  async #ensureChannel() {
    // A channel that is still opening is not ready: a second call waits for
    // the first one to finish the handshake.
    if (this.#opening) {
      await this.#opening;
      return;
    }
    if (this.#port) return;
    if (!this.allowStart) {
      throw new McpError('This local connector is not running. Open it in Settings and press Test connection.', { code: 'not-started' });
    }
    // A discovery does not start a program that is not running: the list is
    // only fetched while the program runs.
    if (this.#discovery && this.#epoch > 0) {
      throw new McpError('The program of this local connector is not running. Open it in Settings and press Test connection.', { code: 'not-started' });
    }
    if (this.#opening) {
      await this.#opening;
      return;
    }
    this.#opening = this.#open();
    try {
      await this.#opening;
    } finally {
      this.#opening = null;
    }
  }

  /** Opens the channel and waits for the program to be ready. */
  async #open() {
    if (!this.#runtime?.connectNative) {
      throw new McpError('The private native host is not installed.', { code: 'no-host' });
    }
    const approval = await this.#approval();
    const port = this.#runtime.connectNative(this.#hostName);
    this.#port = port;
    this.#epoch += 1;
    const ready = new Promise((resolve, reject) => {
      this.#ready = { resolve, reject };
    });
    port.onMessage.addListener((reply) => this.#onFrame(reply));
    port.onDisconnect.addListener(() => this.#onDisconnect());
    try {
      port.postMessage({
        type: 'connector-open',
        connector: {
          id: this.#connector.id ?? '',
          command: String(this.#connector.command ?? ''),
          args: Array.isArray(this.#connector.args) ? this.#connector.args : [],
          cwd: String(this.#connector.cwd ?? ''),
          envNames: Array.isArray(this.#connector.envNames) ? this.#connector.envNames : [],
          env: this.#connector.env && typeof this.#connector.env === 'object' ? this.#connector.env : {},
        },
        approval: approval && typeof approval === 'object' ? {
          program: String(approval.program ?? ''),
          programHash: String(approval.programHash ?? ''),
          commandHash: String(approval.commandHash ?? ''),
        } : {},
      });
    } catch {
      this.#port = null;
      throw new McpError('The local connector could not be reached.', { code: 'network' });
    }
    await ready;
    // A channel that replaced another one is a new program: the client has
    // to say who it is again before the next call goes out.
    if (this.#epoch > 1 && typeof this.onNewChannel === 'function') {
      this.#inHandshake = true;
      try {
        await this.onNewChannel();
      } finally {
        this.#inHandshake = false;
      }
    }
  }

  /** One frame of the host. */
  #onFrame(reply) {
    const type = String(reply?.type ?? '');
    if (type === 'connector-ready') {
      this.#ready?.resolve(reply);
      this.#ready = null;
      return;
    }
    if (type === 'connector-error') {
      const error = new McpError(this.scrub(String(reply?.error ?? 'The local connector could not be started.')), {
        code: String(reply?.code ?? 'error'),
      });
      if (this.#ready) {
        this.#ready.reject(error);
        this.#ready = null;
        return;
      }
      this.#failPending(error);
      return;
    }
    if (type === 'connector-stderr') {
      this.#stderr = String(reply?.text ?? '');
      return;
    }
    if (type === 'connector-closed') {
      this.#port = null;
      // A program that stopped is started again only by the user's click: a
      // tool call of the agent never opens a new one.
      this.allowStart = false;
      this.#failPending(new McpError('The program of the local connector stopped.', { code: 'closed' }));
      return;
    }
    if (type !== 'connector-message') return;
    const message = reply?.message;
    if (!message || typeof message !== 'object') return;
    // Every message goes to the client, the answer of a call and the others.
    this.#onMessage?.(message);
    const id = message.id;
    // A request of the server has an id of its own: it is never taken for the
    // answer to a call of the client, whatever the id is.
    if (id !== undefined && id !== null && message.method === undefined) {
      const key = String(id);
      const waiting = this.#pending.get(key);
      if (waiting) {
        this.#pending.delete(key);
        if (waiting.timer) clearTimeout(waiting.timer);
        waiting.resolve(message);
        return;
      }
    }
    // A message that is not the answer to a call: the server sends it on its
    // own, and the stream of the client gives it to the client.
    this.#queue.push(message);
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve(message);
  }

  /** The channel is gone. */
  #onDisconnect() {
    this.#port = null;
    // A lost channel is not a license to start again from a tool call.
    this.allowStart = false;
    const error = new McpError('The private native host closed the channel.', { code: 'network' });
    if (this.#ready) {
      this.#ready.reject(error);
      this.#ready = null;
      return;
    }
    this.#failPending(error);
  }

  /** Every call that waits for an answer is told the channel is gone. */
  #failPending(error) {
    const waiting = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of waiting) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
// @store-strip-end
