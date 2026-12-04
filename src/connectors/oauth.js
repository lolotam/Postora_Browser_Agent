// The OAuth 2.1 sign-in of a connector.
//
// This is the flow of the MCP authorization specification, revision
// 2025-11-25 (https://modelcontextprotocol.io/specification/2025-11-25/basic/
// authorization), written as the steps the worker follows:
//
// 1. The server is asked without a credential. Its answer is 401 with a
//    `WWW-Authenticate` header that names the address of its protected
//    resource metadata. Without that header the well-known addresses of
//    RFC 9728 are tried, in the order the specification names.
// 2. The metadata of the protected resource names the authorization servers
//    and the scopes the server wants. The resource it names has to be the
//    server of this connector, or the sign-in is refused.
// 3. The metadata of the authorization server (RFC 8414, or OpenID Connect
//    Discovery) names the authorization endpoint, the token endpoint and the
//    registration endpoint. The issuer it names has to be the issuer the
//    protected resource metadata named. It never is the address of the MCP
//    server: the two normally differ.
// 4. The client registers itself (RFC 7591) when the server allows it, or the
//    user gives a client id.
// 5. The user signs in: an authorization request with PKCE (S256), a
//    single-use state and the `resource` parameter.
// 6. The code is exchanged for tokens at the token endpoint, with the
//    `resource` parameter as well, so the token is made for this server and
//    for no other.
//
// Every address that is found on the way passes the rules of a connector
// address: https, no name and password, no # part, and a private address
// only after the user confirmed it.

import { McpError } from './http-transport.js';

/** How long a discovery request may take. */
export const DISCOVERY_TIMEOUT_MS = 10_000;

/** How long a request to the token endpoint may take. */
export const TOKEN_TIMEOUT_MS = 20_000;

/** The biggest answer of a metadata request the client reads. */
const MAX_METADATA_BYTES = 256 * 1024;

/** The name the client gives itself when it registers. */
export const CLIENT_NAME = 'Postora Browser Agent';

/** The path of the address the authorization server sends the user back to. */
export const REDIRECT_PATH = 'mcp/callback';

/** The error codes of RFC 6749 the token endpoint may name. */
const TOKEN_ERRORS = new Set([
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client',
  'unsupported_grant_type', 'invalid_scope', 'access_denied', 'server_error', 'temporarily_unavailable',
]);

/** How many redirects of a discovery request are followed. */
const MAX_REDIRECTS = 3;

/**
 * The canonical form of an address: the lower case scheme and host, the
 * port, and the path without a trailing slash. The query and the fragment
 * are left out: they are never part of the name of a resource.
 */
export function canonicalUri(value) {
  let url;
  try {
    url = new URL(String(value ?? ''));
  } catch {
    return '';
  }
  const host = url.hostname.toLowerCase();
  const port = url.port ? `:${url.port}` : '';
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.protocol.toLowerCase()}//${host}${port}${path}`;
}

/**
 * The kind of private address a host is, or '' when it is a public one.
 *
 * The extension cannot see the address a name resolves to, so the check is
 * made on the name itself: a literal address of a private network, the
 * names of the computer itself, and a name of one part, which no public
 * server has. A public name that later points inward is a known gap; the
 * user guide says so.
 */
export function privateAddressKind(hostname) {
  // A trailing dot names the same host: "localhost." is "localhost".
  const host = String(hostname ?? '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.+$/, '');
  if (!host) return '';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host === '::1' || host === '::') return 'loopback';
  if (isLoopbackIpv4(host)) return 'loopback';
  if (isPrivateIpv4(host)) return 'private-ip';
  if (isPrivateIpv6(host)) return 'private-ip';
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')) {
    return 'local-name';
  }
  // An IPv6 literal that is not one of the private ranges above is a public
  // address, not a name of one part.
  if (host.includes(':')) return '';
  // A name of one part is a name of a network of the office, never of a
  // server of the internet.
  if (!host.includes('.')) return 'single-label';
  return '';
}

/** True for an address of the loopback network of IPv4. */
function isLoopbackIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return /^127$/.test(parts[0]);
}

/** True for an address of a private network of IPv4. */
function isPrivateIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const numbers = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  if (numbers.some((value) => value < 0 || value > 255)) return false;
  const [a, b] = numbers;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/** True for an address of a private network of IPv6. */
function isPrivateIpv6(host) {
  const text = host.toLowerCase();
  if (text === '::1' || text === '::') return true;
  const mapped = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  // The same address as two groups of hexadecimal, the form a URL gives it.
  const hexMapped = text.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const high = parseInt(hexMapped[1], 16);
    const low = parseInt(hexMapped[2], 16);
    return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const head = text.split(':')[0] ?? '';
  if (/^f[cd][0-9a-f]{0,2}$/.test(head)) return true;
  if (/^fe[89ab][0-9a-f]?$/.test(head)) return true;
  return false;
}

/**
 * The rules of an address that was found on the way: https, no name and
 * password, no # part, and a private address only after the user confirmed
 * it. The address is given back as a URL, or refused with a code the panel
 * can explain.
 */
export async function checkDiscoveredAddress(raw, { confirm = null, reason = '' } = {}) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new McpError('This address is not a valid URL.', { code: 'invalid-url' });
  }
  if (url.username || url.password) {
    throw new McpError('This address cannot carry a name and a password.', { code: 'invalid-url' });
  }
  if (url.hash) {
    throw new McpError('This address cannot carry a # part.', { code: 'invalid-url' });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new McpError('This address must use https.', { code: 'invalid-url' });
  }
  const kind = privateAddressKind(url.hostname);
  // Plain http is for the computer itself only: a private network approval
  // is not an approval to send codes and tokens in the clear.
  if (url.protocol === 'http:' && kind !== 'loopback') {
    throw new McpError('This address must use https.', { code: 'invalid-url' });
  }
  if (kind) {
    const allowed = await confirm?.({ kind: 'private-address', url: url.href, reason: reason || kind });
    if (!allowed) {
      throw new McpError('This address is on a private network and needs your confirmation.', { code: 'needs-approval' });
    }
  }
  return url;
}

/** The address of the metadata the challenge of the server names, or ''. */
export function resourceMetadataFromChallenge(header) {
  const text = String(header ?? '');
  const quoted = text.match(/resource_metadata\s*=\s*"([^"]+)"/i);
  if (quoted) return quoted[1];
  const bare = text.match(/resource_metadata\s*=\s*([^\s,]+)/i);
  return bare ? bare[1] : '';
}

/** The scopes the challenge of the server names. */
export function scopeFromChallenge(header) {
  const text = String(header ?? '');
  const quoted = text.match(/scope\s*=\s*"([^"]*)"/i);
  if (quoted) return quoted[1].split(/\s+/).filter(Boolean);
  const bare = text.match(/scope\s*=\s*([^\s,]+)/i);
  return bare ? bare[1].split(/\s+/).filter(Boolean) : [];
}

/** The well-known addresses of the metadata of a protected resource. */
function wellKnownResourceUrls(resource) {
  const url = new URL(resource);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  const urls = [];
  if (path) urls.push(`${url.origin}/.well-known/oauth-protected-resource${path}`);
  urls.push(`${url.origin}/.well-known/oauth-protected-resource`);
  return urls;
}

/** The well-known addresses of the metadata of an authorization server. */
function wellKnownServerUrls(issuer) {
  const url = new URL(issuer);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  const urls = [];
  if (path) {
    urls.push(`${url.origin}/.well-known/oauth-authorization-server${path}`);
    urls.push(`${url.origin}/.well-known/openid-configuration${path}`);
    urls.push(`${url.origin}${path}/.well-known/openid-configuration`);
  } else {
    urls.push(`${url.origin}/.well-known/oauth-authorization-server`);
    urls.push(`${url.origin}/.well-known/openid-configuration`);
  }
  return urls;
}

/**
 * One request, with the timer that bounds it. A redirect is followed only
 * to the same address, because a discovery request carries no credential.
 */
async function request(url, { fetch: fetchImpl, method = 'GET', headers = {}, body = undefined, signal = null, timeoutMs = DISCOVERY_TIMEOUT_MS, headersOnly = false }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetchImpl(current, {
        method,
        headers,
        body,
        signal: controller.signal,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
      });
      const location = response.headers.get('location');
      if (!(response.status >= 300 && response.status < 400 && location)) {
        if (headersOnly) {
          await response.body?.cancel?.().catch(() => {});
          return { response, text: '' };
        }
        return { response, text: await readText(response) };
      }
      let target;
      try {
        target = new URL(location, current);
      } catch {
        return { response, text: '' };
      }
      if (method !== 'GET' || target.origin !== current.origin) {
        throw new McpError('This address asked for a redirect, which is only followed for a plain read of the same site.', { code: 'redirect' });
      }
      if (hop === MAX_REDIRECTS) {
        throw new McpError('This address asked for too many redirects.', { code: 'redirect' });
      }
      current = target;
    }
    return { response: null, text: '' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The body of an answer, read up to the limit. */
async function readText(response) {
  if (!response?.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_METADATA_BYTES) {
        await reader.cancel().catch(() => {});
        throw new McpError('This address answered with too much.', { code: 'too-large' });
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    if (error instanceof McpError) throw error;
    return text;
  } finally {
    reader.releaseLock?.();
  }
}

/** The JSON of an answer, or null when it is not a JSON document. */
function asJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The metadata of the protected resource of a server.
 *
 * The server is asked without a credential first: its answer is 401 with a
 * challenge that names the address of the metadata. Without that address
 * the well-known addresses are tried, in the order the specification names.
 */
export async function discoverProtectedResource({ resource, fetch: fetchImpl, confirm = null, signal = null }) {
  const wanted = [];
  // The address of the server is checked before it is asked anything.
  await checkDiscoveredAddress(resource, { confirm, reason: 'the server of the connector' });
  // MCP 2025-03-26 fallback: a 401 server without an explicit metadata URL and
  // without RFC 9728 protected-resource metadata serves RFC 8414 at its origin.
  const challenged = await challengeResource({ resource, fetch: fetchImpl, signal });
  if (challenged.url) wanted.push(challenged.url);
  else wanted.push(...wellKnownResourceUrls(resource));
  const scopes = challenged.scopes ?? [];
  for (const candidate of wanted) {
    const url = await checkDiscoveredAddress(candidate, { confirm, reason: 'the metadata of the server' });
    const { response, text } = await request(url, { fetch: fetchImpl, signal });
    if (!response || response.status < 200 || response.status >= 300) continue;
    const document = asJson(text);
    if (!document) continue;
    const servers = Array.isArray(document.authorization_servers)
      ? document.authorization_servers.filter((entry) => typeof entry === 'string' && entry)
      : [];
    if (!servers.length) continue;
    const supported = Array.isArray(document.scopes_supported)
      ? document.scopes_supported.filter((entry) => typeof entry === 'string' && entry)
      : [];
    return {
      resource: typeof document.resource === 'string' ? document.resource : '',
      authorizationServers: servers,
      scopesSupported: supported,
      scope: scopes.length ? scopes : supported,
    };
  }
  if (challenged.unauthorized && !challenged.url) {
    return {
      resource: canonicalUri(resource),
      authorizationServers: [new URL(resource).origin],
      scopesSupported: [],
      scope: scopes,
    };
  }
  throw new McpError('This server did not say where its sign-in is.', { code: 'no-metadata' });
}

/**
 * The challenge of a server that wants a credential: the address of its
 * metadata and the scopes it asks for.
 */
async function challengeResource({ resource, fetch: fetchImpl, signal }) {
  let url;
  try {
    url = new URL(resource);
  } catch {
    return { unauthorized: false, url: '', scopes: [] };
  }
  const { response } = await request(url, {
    fetch: fetchImpl,
    method: 'GET',
    headers: { accept: 'application/json, text/event-stream' },
    signal,
    headersOnly: true,
  });
  if (response?.status === 401) {
    const header = response.headers.get('www-authenticate') ?? '';
    return { unauthorized: true, url: resourceMetadataFromChallenge(header), scopes: scopeFromChallenge(header) };
  }
  // Streamable HTTP MCP servers may return 200 or 405 on GET and only issue the
  // Bearer WWW-Authenticate challenge on a JSON-RPC POST request.
  try {
    const postResult = await request(url, {
      fetch: fetchImpl,
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      signal,
      headersOnly: true,
    });
    if (postResult?.response?.status === 401) {
      const header = postResult.response.headers.get('www-authenticate') ?? '';
      return { unauthorized: true, url: resourceMetadataFromChallenge(header), scopes: scopeFromChallenge(header) };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    // Ignore POST probe redirect/network differences and continue with well-known paths.
  }
  return { unauthorized: false, url: '', scopes: [] };
}

/**
 * The metadata of an authorization server.
 *
 * The issuer the metadata names has to be the issuer that was asked about.
 * The address of the MCP server is never used for this check: the two
 * normally differ.
 */
export async function discoverAuthorizationServer({ issuer, fetch: fetchImpl, confirm = null, signal = null }) {
  const wanted = wellKnownServerUrls(issuer);
  for (const candidate of wanted) {
    const url = await checkDiscoveredAddress(candidate, { confirm, reason: 'the metadata of the sign-in server' });
    const { response, text } = await request(url, { fetch: fetchImpl, signal });
    if (!response || response.status < 200 || response.status >= 300) continue;
    const document = asJson(text);
    if (!document) continue;
    const named = typeof document.issuer === 'string' ? document.issuer : '';
    if (!sameIssuer(named, issuer)) {
      throw new McpError('This sign-in server named another issuer than the one of the server.', { code: 'issuer-mismatch' });
    }
    return document;
  }
  throw new McpError('This sign-in server did not say where it is.', { code: 'no-metadata' });
}

/** True when two issuers are the same string: RFC 8414 asks for an exact match. */
export function sameIssuer(left, right) {
  const one = String(left ?? '');
  return Boolean(one) && one === String(right ?? '');
}

/**
 * The client id of a new client: the server registers it (RFC 7591).
 */
export async function registerClient({ endpoint, redirectUri, clientName = CLIENT_NAME, fetch: fetchImpl, confirm = null }) {
  const url = await checkDiscoveredAddress(endpoint, { confirm, reason: 'the registration of the client' });
  // RFC 7591: the registration is a JSON document.
  const body = JSON.stringify({
    client_name: clientName,
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
  const { response, text } = await request(url, {
    fetch: fetchImpl,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body,
    timeoutMs: TOKEN_TIMEOUT_MS,
  });
  const document = asJson(text);
  if (!response || response.status < 200 || response.status >= 300 || !document) {
    throw new McpError('This sign-in server did not register the client.', { code: 'registration-failed' });
  }
  const clientId = typeof document.client_id === 'string' ? document.client_id : '';
  if (!clientId) {
    throw new McpError('This sign-in server gave no client id.', { code: 'no-client-id' });
  }
  const rawMethod = typeof document.token_endpoint_auth_method === 'string'
    ? document.token_endpoint_auth_method.trim()
    : '';
  const rawSecret = typeof document.client_secret === 'string' ? document.client_secret : '';
  let tokenAuthMethod;
  if (rawMethod === '') {
    // Per RFC 7591 §2, an omitted token_endpoint_auth_method defaults to client_secret_basic when a secret is issued.
    tokenAuthMethod = rawSecret ? 'client_secret_basic' : 'none';
  } else if (rawMethod === 'none') {
    tokenAuthMethod = 'none';
  } else if (rawMethod === 'client_secret_basic' || rawMethod === 'client_secret_post') {
    if (!rawSecret) {
      throw new McpError('This sign-in server gave no client secret.', { code: 'registration-failed' });
    }
    tokenAuthMethod = rawMethod;
  } else {
    throw new McpError('This sign-in server asked for a client authentication method the extension does not support.', { code: 'registration-failed' });
  }
  return {
    clientId,
    ...(tokenAuthMethod !== 'none' ? { clientSecret: rawSecret, tokenAuthMethod } : {}),
  };
}

/** The address of the authorization request, with every parameter of it. */
export function buildAuthorizationUrl({ endpoint, clientId, redirectUri, codeChallenge, state, scope = '', resource }) {
  const url = new URL(String(endpoint ?? ''));
  const params = url.searchParams;
  params.set('response_type', 'code');
  params.set('client_id', String(clientId ?? ''));
  params.set('redirect_uri', String(redirectUri ?? ''));
  params.set('code_challenge', String(codeChallenge ?? ''));
  params.set('code_challenge_method', 'S256');
  params.set('state', String(state ?? ''));
  // The resource parameter tells the server which server the token is made
  // for. The specification asks for it in the authorization request and in
  // the token request.
  params.set('resource', String(resource ?? ''));
  if (scope) params.set('scope', String(scope));
  return url.href;
}

/**
 * The answer of the sign-in server: the code, and nothing else. The state
 * has to be the one of this attempt, and the answer has to come back to the
 * address that was given to the server.
 */
export function parseAuthorizationCallback(raw, { expectedState = '', redirectUri = '', expectedIssuer = '' } = {}) {
  let url;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw new McpError('The sign-in did not come back to the extension.', { code: 'bad-callback' });
  }
  if (redirectUri) {
    let expected;
    try {
      expected = new URL(String(redirectUri));
    } catch {
      expected = null;
    }
    if (expected && (url.origin !== expected.origin || url.pathname !== expected.pathname)) {
      throw new McpError('The sign-in came back to another address.', { code: 'bad-callback' });
    }
  }
  // A server that says who it is (RFC 9207) has to say the one we asked.
  const named = url.searchParams.get('iss');
  if (expectedIssuer && named !== null && named !== expectedIssuer) {
    throw new McpError('The sign-in came back from another sign-in server, so it was refused.', { code: 'bad-callback' });
  }
  const error = url.searchParams.get('error');
  if (error) {
    throw new McpError('The sign-in was refused.', { code: 'denied' });
  }
  const state = url.searchParams.get('state') ?? '';
  if (!expectedState || state !== expectedState) {
    throw new McpError('The sign-in came back with another state, so it was refused.', { code: 'bad-state' });
  }
  const code = url.searchParams.get('code') ?? '';
  if (!code) {
    throw new McpError('The sign-in came back without a code.', { code: 'bad-callback' });
  }
  return { code };
}

/** Characters that do not show, or that reorder the text around them. */
const HIDDEN_CLAIM_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The email of a claim, or '' when the claim is not one.
 *
 * The claim comes from a server, so it is cleaned of the characters that hide
 * or reorder text, bounded, and has to look like an address before the page
 * shows it as the account of the user.
 */
function cleanEmailClaim(value) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(HIDDEN_CLAIM_CHARS, '').trim();
  if (clean.length > 160) return '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean) ? clean : '';
}

/** Extracts an email or username claim from an OAuth JWT payload when present. */
function extractJwtEmail(token) {
  if (typeof token !== 'string') return '';
  const parts = token.split('.');
  if (parts.length < 2) return '';
  try {
    const base64 = parts[1].replaceAll('-', '+').replaceAll('_', '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    for (const key of ['email', 'preferred_username', 'upn']) {
      const value = cleanEmailClaim(claims?.[key]);
      if (value) return value;
    }
    return '';
  } catch {
    return '';
  }
}

/** The tokens of an answer of the token endpoint. */
function tokensFrom(document, { previous = null, now = () => Date.now() } = {}) {
  const access = typeof document?.access_token === 'string' ? document.access_token : '';
  if (!access) {
    throw new McpError('The sign-in server gave no token.', { code: 'no-token' });
  }
  const hasExpiry = typeof document?.expires_in === 'number' && Number.isFinite(document.expires_in);
  const refresh = typeof document?.refresh_token === 'string' && document.refresh_token
    ? document.refresh_token
    : (previous?.refresh ?? '');
  // The identity of the sign-in comes from the id token, from the answer of
  // the server, or from the sign-in that was refreshed. The access token is
  // never read as one: its claims are not verified by anyone here.
  const email = extractJwtEmail(document?.id_token)
    || cleanEmailClaim(document?.email)
    || cleanEmailClaim(document?.user?.email)
    || cleanEmailClaim(previous?.email);
  return {
    access,
    refresh,
    tokenType: typeof document?.token_type === 'string' && document.token_type ? document.token_type : 'Bearer',
    // An answer that says nothing about the life of the token leaves it at
    // zero, which means "not known": the token is then used until the server
    // refuses it.
    expiresAt: hasExpiry ? now() + document.expires_in * 1000 : 0,
    scope: typeof document?.scope === 'string' ? document.scope : (previous?.scope ?? ''),
    ...(email ? { email } : {}),
  };
}

/** Encodes a credential component using application/x-www-form-urlencoded per RFC 6749 §2.3.1. */
function formEncodeCredential(value) {
  return new URLSearchParams([['', String(value ?? '')]]).toString().slice(1);
}

/** Applies confidential client credentials when the DCR response issued a client_secret. */
function applyClientAuthentication(body, { clientId = '', clientSecret = '', tokenAuthMethod = '' }) {
  const headers = {};
  // Fresh registrations always carry a resolved method. A stored record with a
  // secret and no method predates that: it was sent in the body, so it keeps
  // that form on refresh.
  const method = tokenAuthMethod || (clientSecret ? 'client_secret_post' : 'none');
  if (method === 'none') return headers;
  if (method === 'client_secret_basic') {
    if (!clientSecret) {
      throw new McpError('This sign-in server gave no client secret.', { code: 'invalid_client' });
    }
    body.delete('client_id');
    const encoded = `${formEncodeCredential(clientId)}:${formEncodeCredential(clientSecret)}`;
    headers.authorization = `Basic ${btoa(encoded)}`;
    return headers;
  }
  if (method === 'client_secret_post') {
    if (!clientSecret) {
      throw new McpError('This sign-in server gave no client secret.', { code: 'invalid_client' });
    }
    body.set('client_secret', String(clientSecret));
    return headers;
  }
  throw new McpError('Unsupported token endpoint authentication method.', { code: 'invalid_client' });
}

/** The tokens of a new sign-in. */
export async function exchangeCode({ tokenEndpoint, code, codeVerifier, clientId, clientSecret = '', tokenAuthMethod = '', redirectUri, resource, fetch: fetchImpl, confirm = null, now = () => Date.now() }) {
  const url = await checkDiscoveredAddress(tokenEndpoint, { confirm, reason: 'the token endpoint' });
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(code ?? ''),
    redirect_uri: String(redirectUri ?? ''),
    client_id: String(clientId ?? ''),
    code_verifier: String(codeVerifier ?? ''),
    resource: String(resource ?? ''),
  });
  const headers = applyClientAuthentication(body, { clientId, clientSecret, tokenAuthMethod });
  return tokensFrom(await postForm(url, body, { fetch: fetchImpl, headers }), { now });
}

/** The tokens of a refresh. */
export async function refreshAccessToken({ tokenEndpoint, refreshToken, clientId, clientSecret = '', tokenAuthMethod = '', resource, fetch: fetchImpl, confirm = null, now = () => Date.now(), previousEmail = '' }) {
  const url = await checkDiscoveredAddress(tokenEndpoint, { confirm, reason: 'the token endpoint' });
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: String(refreshToken ?? ''),
    client_id: String(clientId ?? ''),
    resource: String(resource ?? ''),
  });
  const headers = applyClientAuthentication(body, { clientId, clientSecret, tokenAuthMethod });
  // A server may answer a refresh without a new refresh token, and without
  // saying who the sign-in belongs to: the old ones stay valid then.
  return tokensFrom(await postForm(url, body, { fetch: fetchImpl, headers }), {
    now,
    previous: { refresh: String(refreshToken ?? ''), email: String(previousEmail ?? '') },
  });
}

/**
 * A request to the token endpoint. An answer that is not a good one is
 * refused with the error the server named, so a dead token is told from a
 * server that is only busy.
 */
async function postForm(url, body, { fetch: fetchImpl, headers = {} }) {
  const { response, text } = await request(url, {
    fetch: fetchImpl,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers },
    body: body.toString(),
    timeoutMs: TOKEN_TIMEOUT_MS,
  });
  const document = asJson(text);
  if (!response || response.status < 200 || response.status >= 300) {
    // Only an error code the standard names is repeated: the text of the
    // server is untrusted and may echo what was sent to it.
    const named = typeof document?.error === 'string' ? document.error : '';
    const code = TOKEN_ERRORS.has(named) ? named : '';
    throw new McpError(
      code ? `The sign-in server refused the request (${code}).` : 'The sign-in server refused the request.',
      { code: code || 'token-refused', status: response?.status ?? 0 },
    );
  }
  return document ?? {};
}

/** A random text of 32 bytes, as the state and the verifier of a flow. */
export function randomText(bytes = 32) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return [...buffer].map((value) => value.toString(16).padStart(2, '0')).join('');
}

/** The challenge of a verifier, as PKCE with S256 asks for it. */
export async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(verifier ?? '')));
  const binary = String.fromCharCode(...new Uint8Array(digest));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
