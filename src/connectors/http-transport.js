// The Streamable HTTP transport of an MCP server.
//
// One endpoint takes the JSON-RPC messages as POST requests and answers with
// a JSON body or with an event stream. This module owns the parts of the
// wire that are not the protocol: the rules of the address, the headers the
// user may set by hand, the redirect that never carries a credential, the
// size and the time limits of a reply, and the session id.
//
// The rules come from the design of the connectors:
// - the address is https, or http on the computer itself, and it carries
//   neither a name and a password nor a # part,
// - a request that carries a credential or a payload is never redirected, and
//   a credential never leaves the origin and the path it belongs to,
// - a reply over 2 MB is stopped,
// - an error never carries a secret.

import { readSse } from '../lib/sse.js';
import { requestJson } from '../lib/json.js';
import { AUTH_TYPES } from './model.js';

/** The largest reply the client reads. A bigger one is stopped. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** How many redirects a request without a credential may follow. */
export const MAX_REDIRECTS = 3;

/** The hosts the address may be plain http on: the computer itself. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The characters a header name may hold. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The headers the extension sets itself, and the ones a user may never set.
 * Host, Content-Length and Cookie are refused by the design, and the rest
 * are the headers that would change what the request is.
 */
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'cookie',
  'content-type',
  'accept',
  'authorization',
  'mcp-session-id',
  'mcp-protocol-version',
]);

/** A failure the caller can act on. Its message never holds a secret. */
export class McpError extends Error {
  constructor(message, { code = 'error', outcome = '' } = {}) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    if (outcome) this.outcome = outcome;
  }
}

/**
 * The address of a connector, checked against the rules of the design. The
 * address is returned as a URL; an address that breaks a rule is refused with
 * a code the panel can explain.
 */
export function validateConnectorUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new McpError('This connector address is not a valid URL.', { code: 'invalid-url' });
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase()))) {
    throw new McpError('A connector address must use https, or http on the computer itself.', { code: 'invalid-url' });
  }
  if (url.username || url.password) {
    throw new McpError('A connector address cannot carry a name and a password.', { code: 'invalid-url' });
  }
  if (url.hash) {
    throw new McpError('A connector address cannot carry a # part.', { code: 'invalid-url' });
  }
  return url;
}

/**
 * Whether an address needs the user to say that they know it.
 *
 * An address that is not https travels in the clear, and an address that
 * points into a network of the user's own may be a machine nobody else may
 * reach. Both are asked about in the add dialog, with the address shown.
 */
export function addressNeedsConfirmation(raw) {
  let url = null;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return true;
  const host = url.hostname.toLowerCase();
  // A literal address, a name of the local network and a name with one part
  // all point at something the user knows and the world cannot name.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return true;
  if (host === 'localhost' || host.endsWith('.local')) return true;
  return !host.includes('.');
}

/**
 * One header the user set by hand, checked against the rules of the design:
 * a real header name, no line break and no other control character in the
 * value, and none of the headers the extension sets itself.
 */
export function validateHeader(name, value) {
  const key = String(name ?? '').trim();
  if (!HEADER_NAME.test(key)) {
    throw new McpError(`The header name "${key}" is not a usable header name.`, { code: 'invalid-header' });
  }
  const lower = key.toLowerCase();
  if (RESERVED_HEADERS.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-')) {
    throw new McpError(`The header "${key}" cannot be set by hand.`, { code: 'invalid-header' });
  }
  const text = String(value ?? '');
  if (/[\r\n]/.test(text)) {
    throw new McpError(`The header "${key}" cannot hold a line break.`, { code: 'invalid-header' });
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
    throw new McpError(`The header "${key}" cannot hold a control character.`, { code: 'invalid-header' });
  }
  return { name: key, value: text };
}

/**
 * The credential of a connector: the headers it adds to every request, and
 * the secret values that must never show up in a message. The oauth method
 * has no token here yet; the sign-in module supplies it through the auth
 * provider, so the token never sits in the list of the connectors.
 */
export function buildAuth(auth) {
  const type = AUTH_TYPES.includes(auth?.type) ? auth.type : 'none';
  const headers = [];
  const secrets = [];
  if (type === 'bearer') {
    const token = typeof auth?.token === 'string' ? auth.token.trim() : '';
    if (token) {
      headers.push({ name: 'Authorization', value: `Bearer ${token}` });
      secrets.push(token);
    }
  }
  if (type === 'headers') {
    for (const [name, value] of Object.entries(auth?.headers ?? {})) {
      if (typeof value !== 'string') continue;
      const header = validateHeader(name, value);
      headers.push(header);
      if (header.value) secrets.push(header.value);
    }
  }
  return { type, headers, secrets, needsProvider: type === 'oauth' };
}

/** The content type of a reply, in lower case. */
function contentType(response) {
  return (response.headers.get('content-type') ?? '').toLowerCase();
}

/** True for a reply that asks for another address. */
function isRedirect(response) {
  return (response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect';
}

/** The failure of a reply that is not a good one. */
/**
 * The reason a server gave for refusing a token, from its WWW-Authenticate
 * header: the `error` and the `error_description` only, short, and with no
 * control characters. It holds no secret: the header is the server's words.
 */
export function challengeReason(header, scrub = (text) => text) {
  const text = String(header ?? '');
  const pick = (name) => {
    // Whitespace around the equals sign, and escaped quotes inside a quoted
    // value, are both valid in an authentication parameter.
    const quoted = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'i').exec(text);
    if (quoted) return quoted[1].replace(/\\(.)/g, '$1');
    const bare = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*([^,\\s"]+)`, 'i').exec(text);
    return bare ? bare[1] : '';
  };
  // The two values are joined first and scrubbed as one text, so a secret
  // that was split across them is found, and scrubbed before it is cut, so a
  // token that was echoed is never left half in the text.
  const joined = [pick('error'), pick('error_description')].filter(Boolean).join(': ');
  // Scrubbed again after the control characters became spaces, so a challenge
  // that spells a credential with a tab cannot turn into it.
  const clean = scrub(scrub(joined).replace(/[\u0000-\u001f\u007f]/g, ' ')).trim();
  return clean.slice(0, 200);
}

// The mask of a redacted span has no letters, so a short credential cannot
// match the mask itself when a text is scrubbed a second time.
const MASK = '\u2022\u2022\u2022';

/**
 * A header value the way fetch sends it: without the spaces and tabs around
 * it. A server that echoes the value it received echoes this form, so it is a
 * form of the credential like the stored one. An empty text when nothing was
 * stripped.
 */
export function sentHeaderValue(value) {
  const text = String(value ?? '');
  const trimmed = text.replace(/^[\t ]+|[\t ]+$/g, '');
  return trimmed === text ? '' : trimmed;
}

/**
 * The values of a query the way they travel: still percent-encoded, as the
 * address holds them. A server that echoes one echoes this form and not the
 * decoded one.
 */
export function encodedQueryValues(search) {
  const values = [];
  for (const pair of String(search ?? '').replace(/^\?/, '').split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    const value = equals === -1 ? '' : pair.slice(equals + 1);
    if (value) values.push(value);
  }
  return values;
}

/**
 * One pass over a text that replaces every needle with its own replacement.
 *
 * The ranges the needles cover are merged, so a shorter secret that sits
 * inside a longer form of another one can never break the match of the longer
 * one, and nothing a replacement changed can hide another match. Every needle
 * must be a text that is not empty.
 */
function replaceNeedles(text, needles) {
  const ranges = [];
  for (const [needle, replacement] of needles) {
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      ranges.push([at, at + needle.length, replacement]);
    }
  }
  ranges.sort((a, b) => (a[0] - b[0]) || (b[1] - a[1]));
  let out = '';
  let cursor = 0;
  for (const [start, end, replacement] of ranges) {
    if (end <= cursor) continue;
    out += text.slice(cursor, Math.max(start, cursor)) + replacement;
    cursor = end;
  }
  return out + text.slice(cursor);
}

function statusError(status, hadSession, reason = '') {
  if (status === 404 && hadSession) {
    return new McpError('The session of this connector expired.', { code: 'session-expired' });
  }
  if (status === 401) {
    const error = new McpError(`The connector refused the key of this connector.${reason ? ` (${reason})` : ''}`, { code: 'unauthorized' });
    if (reason) error.reason = reason;
    return error;
  }
  if (status === 403) return new McpError('The connector refused the request.', { code: 'forbidden' });
  return new McpError(`The connector answered with ${status}.`, { code: 'http' });
}

/** The failure of a request that never got a reply. */
function requestFailure(error, signal) {
  if (signal?.aborted) return new McpError('The call was cancelled.', { code: 'cancelled' });
  if (error instanceof McpError) return error;
  if (error?.name === 'AbortError') return new McpError('The connector did not answer in time.', { code: 'timeout' });
  if (error?.name === 'StalledError') return new McpError('The connector did not answer in time.', { code: 'timeout' });
  if (error?.name === 'StreamTooLargeError') return new McpError('The connector answered with too much.', { code: 'too-large' });
  return new McpError('The connector could not be reached.', { code: 'network' });
}

/** True for a well-formed JSON-RPC answer to the request with this id. */
function isReplyTo(message, id) {
  return message.jsonrpc === '2.0'
    && message.id === id
    && !('method' in message)
    && ('result' in message) !== ('error' in message);
}

/** One JSON-RPC message out of a text, or null when the text is not one. */
function parseJsonRpc(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The text of a reply, read in pieces so that a body over the limit is
 * stopped before it is held in memory.
 */
async function readText(response, maxBytes) {
  const body = response.body;
  if (!body) return { text: '', bytes: 0 };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new McpError(`The connector answered with more than ${maxBytes} bytes.`, { code: 'too-large' });
      }
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), bytes };
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * The transport of one remote connector. It speaks the Streamable HTTP
 * transport of the MCP specification and keeps the session the server gave.
 */
export class HttpTransport {
  #url;
  #auth;
  #fetch;
  #secrets;
  #baseSecrets;
  #authProvider;
  #connector;
  #credentialHeaders = [];

  /** The session the server gave. It goes with every later request. */
  sessionId = '';

  /** The protocol version the handshake agreed on. */
  protocolVersion = '';

  constructor({ url, auth, fetch: fetchImpl, authProvider = null, connector = null } = {}) {
    this.#url = validateConnectorUrl(url);
    this.#auth = buildAuth(auth);
    // The browser's fetch needs its own global object as `this`: a call that
    // carries the transport as `this` is an illegal invocation, and the
    // request never leaves the browser. The wrapper keeps the call legal in
    // the browser and in Node.
    this.#fetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.#authProvider = authProvider;
    this.#connector = connector;
    this.#baseSecrets = [...this.#auth.secrets];
    this.#secrets = [...this.#baseSecrets];
    this.#credentialHeaders = [...this.#auth.headers];
    // A key that travels in the query is a secret like any other, and it
    // stays one when the credential is read again.
    for (const value of this.#url.searchParams.values()) {
      if (value) {
        this.#baseSecrets.push(value);
        this.#secrets.push(value);
      }
    }
    // The same key as it travels: a server that echoes it echoes it encoded.
    for (const value of encodedQueryValues(this.#url.search)) {
      this.#baseSecrets.push(value);
      this.#secrets.push(value);
    }
  }

  /** The address as it may be shown: the origin and the path, without the query. */
  get safeUrl() {
    return `${this.#url.origin}${this.#url.pathname}`;
  }

  /** True when a request of this transport carries a credential. */
  get hasCredential() {
    return this.#credentialHeaders.length > 0 || Boolean(this.sessionId);
  }

  /**
   * The credential of this connector, as the headers of a request. A
   * sign-in made with OAuth is asked of the auth provider, which keeps the
   * token out of the list of the connectors and refreshes it when it is at
   * the end of its life.
   */
  async credential() {
    if (!this.#auth.needsProvider) return this.#auth;
    // A sign-in that is missing stops the request here: nothing is sent to a
    // server that would only be asked to refuse it.
    if (!this.#authProvider) throw new McpError('This connector needs you to sign in.', { code: 'unauthorized' });
    const result = await this.#authProvider.credential(this.#connector);
    const headers = Array.isArray(result?.headers) ? result.headers : [];
    const secrets = Array.isArray(result?.secrets) ? result.secrets : [];
    if (!headers.length) throw new McpError('This connector needs you to sign in.', { code: 'unauthorized' });
    this.#credentialHeaders = headers;
    // The token is a secret like any other: it never shows up in a message.
    this.#secrets = [...this.#baseSecrets, ...secrets];
    return { headers, secrets };
  }

  /**
   * A text with the secrets of this connector taken out of it: the key, the
   * values of the headers and the query of the address never survive. The
   * address goes first, because the key may be part of the query.
   */
  scrub(text) {
    let out = String(text ?? '');
    if (this.#url.href) out = out.split(this.#url.href).join(this.safeUrl);
    if (this.#url.search) out = out.split(this.#url.search).join('');
    // Every form of every credential goes in one pass: a shorter secret that
    // sits inside a longer form of another one can never break the match of
    // the longer one.
    const needles = [];
    for (const secret of this.#secrets) {
      if (secret.length >= 3) needles.push([secret, '[redacted]']);
    }
    // A header value as fetch sends it is a form of the credential too: a
    // server that echoes what it received echoes it without the spaces and
    // tabs around it.
    for (const { value } of this.#credentialHeaders) {
      const sent = sentHeaderValue(value);
      if (sent.length >= 3) needles.push([sent, '[redacted]']);
    }
    return replaceNeedles(out, needles);
  }

  /** The headers of one request: the ones of the credential, the session and the version. */
  async #headers(extra = {}) {
    return (await this.#headersAndSecrets(extra)).headers;
  }

  /**
   * The headers of one request with the secrets that were sent in them: the
   * pair belongs to that request, so a reply is scrubbed with what its own
   * request carried even when another request refreshed the credential.
   */
  async #headersAndSecrets(extra = {}) {
    const headers = { ...extra };
    const credential = await this.credential();
    for (const { name, value } of credential.headers) headers[name] = value;
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;
    return {
      headers,
      secrets: [
        ...this.#baseSecrets,
        ...credential.secrets,
        // The header values of this request as fetch sends them, so a reply
        // that quotes one is scrubbed with the form it was sent in.
        ...credential.headers.map(({ value }) => sentHeaderValue(value)).filter(Boolean),
      ],
      recordGeneration: Number.isSafeInteger(credential?.recordGeneration) ? credential.recordGeneration : null,
      authGeneration: Number.isSafeInteger(credential?.authGeneration) ? credential.authGeneration : null,
    };
  }

  /**
   * The server refused the credential of this connector. A sign-in that was
   * made with OAuth is over then: the page of the connector says so.
   *
   * The generation belongs to the token this request actually sent: a late
   * 401 for an old token must not sign out a token that was refreshed after
   * this request started.
   */
  async #refused({ recordGeneration = null, authGeneration = null } = {}) {
    if (!this.#auth.needsProvider || !this.#authProvider) return;
    try {
      await this.#authProvider.invalidate?.(this.#connector, {
        ...(recordGeneration !== null ? { expectedRecordGeneration: recordGeneration } : {}),
        ...(authGeneration !== null ? { expectedAuthGeneration: authGeneration } : {}),
      });
    } catch {
      // the record stays as it is; the state of the sign-in is read again
    }
  }

  /**
   * One request to the server, with the timers that bound it. The `read`
   * callback gets the reply and reads it; it tells the transport when the
   * headers are in, so a stream may run longer than the quick limit.
   */
  async #send(method, { body, headers, signal, timeoutMs, nonStreamMs, allowRedirect, adoptSession = false, recordGeneration = null, authGeneration = null }, read) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const overall = timeoutMs > 0
      ? setTimeout(() => controller.abort(new McpError('The connector did not answer in time.', { code: 'timeout' })), timeoutMs)
      : null;
    const quick = nonStreamMs > 0
      ? setTimeout(() => controller.abort(new McpError('The connector did not answer in time.', { code: 'timeout' })), nonStreamMs)
      : null;
    const hadSession = Boolean(this.sessionId);
    try {
      let response = await this.#fetch(this.#url, {
        method,
        headers,
        body,
        signal: controller.signal,
        // The browser never follows the redirect on its own: the client looks
        // at it, because a credential or a payload must never travel to
        // another address.
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
      });
      response = await this.#redirects(response, { method, body, headers, controller, allowRedirect });
      // Only a good answer to the handshake may give the session: an error,
      // a tool answer or a late answer of an old session never replaces it.
      const given = response.headers.get('mcp-session-id');
      if (given && adoptSession && response.status >= 200 && response.status < 300) this.sessionId = given;
      return await read(response, {
        signal: controller.signal,
        hadSession,
        recordGeneration,
        authGeneration,
        headersSeen: () => {
          if (quick) clearTimeout(quick);
        },
      });
    } catch (error) {
      throw requestFailure(error, signal);
    } finally {
      if (overall) clearTimeout(overall);
      if (quick) clearTimeout(quick);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The redirects of one reply. A request that carries a credential or a
   * payload is never redirected; a request without either may follow a
   * redirect to the same origin, up to three times.
   */
  async #redirects(response, { method, body, headers, controller, allowRedirect }) {
    let current = response;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isRedirect(current)) return current;
      if (!allowRedirect) {
        throw new McpError('The connector asked for a redirect, which is not followed when a credential or a payload is sent.', { code: 'redirect' });
      }
      if (current.type === 'opaqueredirect') {
        throw new McpError('The connector asked for a redirect, and the browser does not let this client see where to.', { code: 'redirect' });
      }
      const location = current.headers.get('location');
      if (!location) {
        throw new McpError('The connector asked for a redirect without saying where to.', { code: 'redirect' });
      }
      let target;
      try {
        target = new URL(location, this.#url);
      } catch {
        throw new McpError('The connector asked for a redirect to an address that cannot be read.', { code: 'redirect' });
      }
      if (target.origin !== this.#url.origin) {
        throw new McpError('The connector asked for a redirect to another site, which is not followed.', { code: 'redirect' });
      }
      if (hop === MAX_REDIRECTS) {
        throw new McpError('The connector asked for too many redirects.', { code: 'redirect' });
      }
      current = await this.#fetch(target, {
        method: current.status === 303 ? 'GET' : method,
        headers,
        body: current.status === 303 ? undefined : body,
        signal: controller.signal,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
      });
    }
    return current;
  }

  /**
   * Sends one JSON-RPC message and reads the answer. The answer is a JSON
   * body or an event stream; both are read here. A notification has no id and
   * the server answers it with 202 and no body.
   */
  async post(message, { signal, timeoutMs = 60_000, nonStreamMs = 0, idleMs = 60_000, maxBytes = MAX_RESPONSE_BYTES, onMessage } = {}) {
    const body = requestJson(message);
    const { headers, secrets: sentSecrets, recordGeneration, authGeneration } = await this.#headersAndSecrets({
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    });
    // One pass over the original text: the secrets this request sent, the
    // session it carried and the ones the transport holds now are all found
    // there, overlapping matches are merged, and nothing a replacement
    // changed can hide another match.
    const scrubSent = (text) => {
      const source = String(text ?? '');
      const needles = [];
      // Only the query is cut out of an echoed address: a whole-address
      // replacement would hide a credential that sits inside it.
      if (this.#url.search) needles.push([this.#url.search, '']);
      // Every nonempty credential counts, short ones included: a reason that
      // is hard to read is better than one that holds a credential.
      for (const secret of [...sentSecrets, ...this.#secrets]) {
        if (typeof secret === 'string' && secret) needles.push([secret, MASK]);
      }
      // A session id is short and still a credential: every nonempty one counts.
      const session = headers['Mcp-Session-Id'];
      if (typeof session === 'string' && session) needles.push([session, MASK]);
      return replaceNeedles(source, needles);
    };
    const id = message?.id;
    let reply = null;
    const read = async (response, ctx) => {
      const status = response.status;
      if (status === 202 || status === 204) {
        await response.body?.cancel?.().catch(() => {});
        return { status, reply: null, bytes: 0 };
      }
      if (status < 200 || status >= 300) {
        await response.body?.cancel?.().catch(() => {});
        if (status === 401) await this.#refused({ recordGeneration: ctx.recordGeneration, authGeneration: ctx.authGeneration });
        throw statusError(status, ctx.hadSession, status === 401 ? challengeReason(response.headers?.get?.('www-authenticate'), (text) => scrubSent(text)) : '');
      }
      if (contentType(response).includes('text/event-stream')) {
        // The headers are in, so the quick limit no longer applies: a stream
        // may take the time the call was given.
        ctx.headersSeen();
        let streamBytes = 0;
        for await (const event of readSse(response, ctx.signal, { idleMs, maxBytes })) {
          // The bytes of a stream count toward the budget of a discovery too.
          streamBytes += new TextEncoder().encode(event.data ?? '').byteLength;
          const received = parseJsonRpc(event.data);
          if (!received) continue;
          onMessage?.(received);
          if (reply === null && id !== undefined && isReplyTo(received, id)) {
            reply = received;
            break;
          }
        }
        return { status, reply, bytes: streamBytes };
      }
      const { text, bytes } = await readText(response, maxBytes);
      const received = parseJsonRpc(text);
      if (received) {
        onMessage?.(received);
        if (id !== undefined && isReplyTo(received, id)) reply = received;
      }
      return { status, reply, bytes };
    };
    // A payload is never redirected.
    return this.#send('POST', { body, headers, signal, timeoutMs, nonStreamMs, allowRedirect: false, adoptSession: message?.method === 'initialize', recordGeneration, authGeneration }, read);
  }

  /**
   * The optional event stream of the server, opened with a GET. The server
   * answers 405 when it has no stream, which is not a failure.
   */
  async *openStream({ signal, idleMs = 600_000, maxBytes = MAX_RESPONSE_BYTES } = {}) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const headers = await this.#headers({ accept: 'text/event-stream' });
    try {
      let response = await this.#fetch(this.#url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
      });
      response = await this.#redirects(response, {
        method: 'GET',
        body: undefined,
        headers,
        controller,
        // The session id is a credential of its own, so it never travels to
        // another address.
        allowRedirect: !this.hasCredential && !this.#url.search,
      });
      if (response.status === 405) return;
      if (response.status < 200 || response.status >= 300) throw statusError(response.status, Boolean(this.sessionId));
      if (!contentType(response).includes('text/event-stream')) {
        await response.body?.cancel?.().catch(() => {});
        return;
      }
      for await (const event of readSse(response, controller.signal, { idleMs, maxBytes })) {
        const received = parseJsonRpc(event.data);
        if (!received) continue;
        yield received;
      }
    } catch (error) {
      throw requestFailure(error, signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Closes the session of the server. The server may answer 405, which means
   * it does not let the client close the session.
   */
  async deleteSession({ signal } = {}) {
    if (!this.sessionId) return false;
    const headers = await this.#headers();
    const read = async (response) => ({ status: response.status, reply: null, bytes: 0 });
    await this.#send('DELETE', { headers, signal, timeoutMs: 10_000, nonStreamMs: 0, allowRedirect: false }, read);
    return true;
  }
}
