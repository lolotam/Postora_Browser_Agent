// The sign-in of a connector, as the worker sees it.
//
// The transport asks this for the headers of a request; the panel asks it for
// the state of a sign-in. The token only ever travels in the header of a
// request to the server it was made for: it is not in a tool definition, not
// in a result, not in a log line and not in the chat.
//
// The rules it keeps:
// - the record of a sign-in is bound to the connector that made it, and a
//   record that does not match is dropped instead of used,
// - the `resource` parameter travels in the authorization request and in the
//   token request, so the token is made for this server,
// - the issuer of the sign-in server is the one the metadata of the protected
//   resource named, and never the address of the MCP server,
// - a refresh uses the token endpoint that was stored, and a rediscovery that
//   names another one is refused,
// - one refresh at a time for an account: two calls that arrive together
//   share it, and another account of the same connector never waits for it,
// - a refresh that fails does not try again and leaves the connector asking
//   to sign in again,
// - the state and the verifier of a flow live in memory only and are used
//   once, so a flow that outlives the worker is cancelled, not resumed.

import { buildAuth, McpError } from './http-transport.js';
import { endpointHash } from './model.js';
import { readConnectors } from './store.js';
import {
  CONNECTOR_AUTH_VERSION,
  authRecordMatches,
  currentGenerations,
  deleteAuthRecord,
  hasTokens,
  invalidationOf,
  readAuthRecord,
  secretsOfRecord,
  signOutAuth,
  writeAuthRecord,
} from './auth-store.js';
import {
  canonicalUri,
  CLIENT_NAME,
  discoverAuthorizationServer,
  discoverProtectedResource,
  exchangeCode,
  pkceChallenge,
  randomText,
  refreshAccessToken,
  registerClient,
  sameIssuer,
  buildAuthorizationUrl,
  parseAuthorizationCallback,
  REDIRECT_PATH,
  checkDiscoveredAddress,
} from './oauth.js';

/** How long before the end of its life a token is refreshed. */
const REFRESH_MARGIN_MS = 60 * 1000;

/**
 * The name of the resource a connector is: the address of its server, in the
 * canonical form of the specification.
 *
 * A connector whose address the user called a secret does not give its whole
 * address to the sign-in server unless the user confirmed it. Without the
 * confirmation the name of the resource is the origin, which says the same
 * server without giving the secret part of the path away.
 */
export async function resourceIdentifier(item, { confirm = null, recipient = '' } = {}) {
  const raw = String(item?.remote?.url ?? '');
  const full = canonicalUri(raw);
  if (!full) throw new McpError('This connector has no address.', { code: 'invalid-url' });
  if (item?.remote?.secretAddress !== true) {
    return { value: full, full, secret: false, confirmed: true, reduced: false };
  }
  const origin = canonicalUri(new URL(raw).origin);
  const allowed = await confirm?.({
    kind: 'secret-resource',
    url: full,
    reason: 'the whole address of this connector is a secret',
    // The server that would get the address. It is named, so the user knows
    // who would learn it.
    recipient: String(recipient ?? ''),
  });
  return allowed
    ? { value: full, full, secret: true, confirmed: true, reduced: false }
    : { value: origin, full, secret: true, confirmed: false, reduced: true };
}

/** True when the metadata of the server names the resource of the connector. */
function sameResource(metadataResource, identifier) {
  if (!metadataResource) return false;
  // A connector whose address is a secret names only its origin, so any
  // resource of that origin is the one of this connector.
  if (identifier.reduced) {
    return originOf(metadataResource) === originOf(identifier.full);
  }
  return canonicalUri(metadataResource) === identifier.full;
}

/** The origin of an address, in the canonical form. */
function originOf(value) {
  try {
    return canonicalUri(new URL(String(value ?? '')).origin);
  } catch {
    return '';
  }
}

/** The headers of a bearer token. */
function bearerHeaders(record) {
  const token = record?.tokens?.access;
  if (typeof token !== 'string' || !token) return [];
  return [{ name: 'Authorization', value: `Bearer ${token}` }];
}

/** True when the token of a record is at the end of its life. */
function needsRefresh(record, now) {
  const expiresAt = Number(record?.tokens?.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return expiresAt - now <= REFRESH_MARGIN_MS;
}

/**
 * The generation of the account of a record: the one the record carries.
 *
 * A record of an older shape carries none: it stays 0 until a sign-in, a
 * sign-out or a removal moves the account on, so the approvals and the
 * choices of the tools that were made before the upgrade stay theirs.
 */
function accountGenerationOf(record) {
  return Number.isSafeInteger(record?.accountGeneration) && record.accountGeneration > 0
    ? record.accountGeneration
    : 0;
}

/** The failure of a sign-in whose result lost to a newer one. */
function droppedSignIn() {
  const error = new Error('The sign-in changed while it was being made, so the result was dropped.');
  error.code = 'generation-changed';
  return error;
}

/** True when the record is not the one of the account the caller decided for. */
function accountMoved(record, expectedAuthGeneration) {
  return expectedAuthGeneration !== null
    && accountGenerationOf(record) !== expectedAuthGeneration;
}

/** The answer to a caller that asked for the credential of another account. */
function signInChanged() {
  return { headers: [], secrets: [], signedIn: false, error: 'The sign-in of this connector changed.' };
}

/** The binding a record is compared with: the connector it belongs to. */
async function bindingOf(item) {
  return {
    connectorId: item?.id ?? '',
    endpointHash: await endpointHash(item),
    resourceFull: canonicalUri(item?.remote?.url ?? ''),
  };
}

/**
 * The sign-in of the connectors of this computer.
 *
 * It is built with `createAuthProvider`; every part it needs from the
 * browser (the window the user signs in in, the address the user confirms)
 * is given to it, so a test can answer for them.
 */
let shared = null;

/**
 * The parts of the browser the sign-in of the worker needs: the window the
 * user signs in in, and the questions the user is asked.
 *
 * The worker hands them over when it starts. A test hands over its own, so
 * the flow can be run without a browser.
 */
let sharedHandlers = { launchWebAuthFlow: null, getRedirectUrl: null, confirm: null };

/**
 * Gives the provider of the worker the parts it needs from the browser.
 *
 * Only the parts that are named are replaced; the others stay as they are.
 */
export function setSharedAuthHandlers(handlers = {}) {
  sharedHandlers = { ...sharedHandlers, ...handlers };
}

/**
 * The one provider of the worker. Its sign-in attempts and its refresh queue
 * live in memory, so every part of the worker has to use the same one.
 */
export function sharedAuthProvider() {
  shared ??= createAuthProvider({
    // The window and the questions are read when they are needed, so the
    // worker may give them after the provider was made.
    launchWebAuthFlow: (options) => (sharedHandlers.launchWebAuthFlow ?? defaultLaunchWebAuthFlow)(options),
    getRedirectUrl: (path) => (sharedHandlers.getRedirectUrl ?? defaultRedirectUrl)(path),
    // A question nobody can answer is refused.
    confirm: async (info) => (sharedHandlers.confirm ? Boolean(await sharedHandlers.confirm(info)) : false),
  });
  return shared;
}

export function createAuthProvider({
  fetch: fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  launchWebAuthFlow = null,
  getRedirectUrl = null,
  confirm = null,
  clientName = CLIENT_NAME,
} = {}) {
  // The sign-in attempts that may still come back, by connector id. They
  // live in memory only: a flow that outlives the worker is cancelled.
  const pending = new Map();
  // The refresh that is running for a connector, so a second caller waits
  // for it instead of starting another one.
  const refreshes = new Map();
  // The addresses the user already confirmed: they are asked once, not on
  // every request of the flow.
  const approved = new Set();
  // The secret address of a connector, asked once and kept in its record.
  const secretApproved = new Set();

  /** Asks the user about an address, and remembers the answer. */
  async function ask(info) {
    if (!info?.url) return false;
    const key = `${info.kind}:${info.url}`;
    if (approved.has(key)) return true;
    const allowed = await confirm?.(info);
    if (allowed) approved.add(key);
    return Boolean(allowed);
  }

  /** Asks the user about the secret address of a connector, once. */
  async function askSecret(info) {
    if (!info?.url) return false;
    // The consent names the server that would get the address, and it is kept
    // for that server alone: another sign-in server asks again.
    const key = `${info.recipient ?? ''}:${info.url}`;
    if (secretApproved.has(key)) return true;
    const allowed = await confirm?.(info);
    if (allowed) secretApproved.add(key);
    return Boolean(allowed);
  }

  /** The window the user signs in in. */
  async function runFlow(url, target) {
    const launch = launchWebAuthFlow ?? defaultLaunchWebAuthFlow;
    if (typeof launch !== 'function') {
      throw new McpError('This browser cannot open the sign-in window.', { code: 'no-window' });
    }
    return launch({ url, interactive: true, redirectUri: target });
  }

  /** The address the sign-in server sends the user back to. */
  function redirectUri() {
    const build = getRedirectUrl ?? defaultRedirectUrl;
    if (typeof build !== 'function') {
      throw new McpError('This browser cannot open the sign-in window.', { code: 'no-window' });
    }
    return build(REDIRECT_PATH);
  }

  /**
   * The metadata of the server and of its sign-in server, with the issuer
   * and the endpoints that are needed.
   */
  async function discover(item, { issuer = '', confirm: confirmWith = ask } = {}) {
    const resource = String(item?.remote?.url ?? '');
    const protectedResource = await discoverProtectedResource({ resource, fetch: fetchImpl, confirm: confirmWith });
    const servers = protectedResource.authorizationServers;
    const wanted = issuer || servers[0];
    if (!wanted) {
      throw new McpError('This server did not name a sign-in server.', { code: 'no-metadata' });
    }
    // The issuer of the record is the one that is looked up again: a server
    // that names another one is not the server of this sign-in.
    if (issuer && !servers.some((entry) => sameIssuer(entry, issuer))) {
      throw new McpError('This server named another sign-in server than the one of this sign-in.', { code: 'issuer-mismatch' });
    }
    const server = await discoverAuthorizationServer({ issuer: wanted, fetch: fetchImpl, confirm: confirmWith });
    return { protectedResource, server, issuer: server.issuer ?? wanted };
  }

  /**
   * The questions of a refresh in the background. The user is not there to
   * answer, so a private address is allowed only when it is on a site the
   * user already said yes to when they signed in (the sign-in server of the
   * record). Anything else is refused and the user signs in again.
   */
  function confirmFromRecord(record) {
    const known = new Set();
    for (const value of [record?.tokenEndpoint, record?.authorizationEndpoint, record?.issuer]) {
      try {
        known.add(new URL(String(value ?? '')).origin);
      } catch {
        // an address that cannot be read is no site
      }
    }
    return async (info) => {
      try {
        return known.has(new URL(String(info?.url ?? '')).origin);
      } catch {
        return false;
      }
    };
  }

  /**
   * The credential of a connector: the headers of its requests.
   *
   * `expectedAuthGeneration` is the account the caller decided for: a token
   * of another account is never handed out for it, neither from the record
   * that is read nor from the answer of a refresh that ran meanwhile.
   */
  async function credential(item, { expectedAuthGeneration = null } = {}) {
    const type = item?.auth?.type ?? 'none';
    if (type !== 'oauth') {
      const built = buildAuth(item?.auth ?? {});
      return { headers: built.headers, secrets: built.secrets, signedIn: type === 'none' || built.headers.length > 0 };
    }
    const record = await readAuthRecord(item.id);
    if (!record) return { headers: [], secrets: [], signedIn: false };
    const binding = await bindingOf(item);
    // A record that does not belong to this connector is of no use here.
    if (!authRecordMatches(record, binding)) {
      await deleteAuthRecord(item.id);
      return { headers: [], secrets: [], signedIn: false };
    }
    if (!hasTokens(record)) return { headers: [], secrets: [], signedIn: false };
    if (accountMoved(record, expectedAuthGeneration)) return signInChanged();
    if (!needsRefresh(record, now())) {
      return { headers: bearerHeaders(record), secrets: secretsOfRecord(record), signedIn: true };
    }
    const refreshed = await refresh(item, record);
    // The refresh ran for the record it read: another account may have signed
    // in while it did, and its answer is not for that account either then.
    if (accountMoved(await readAuthRecord(item.id), expectedAuthGeneration)) {
      return signInChanged();
    }
    return refreshed;
  }

  /**
   * The refresh of a connector. One at a time for an account: a second caller
   * of the same account waits for it. Another account of the same connector
   * never waits for the refresh of the one before it — its token is its own.
   */
  function refresh(item, record) {
    const key = `${item.id}:${accountGenerationOf(record)}`;
    const running = refreshes.get(key);
    if (running) return running;
    const run = doRefresh(item, record).finally(() => {
      if (refreshes.get(key) === run) refreshes.delete(key);
    });
    refreshes.set(key, run);
    return run;
  }

  /** The refresh of a connector, with the checks the design asks for. */
  async function doRefresh(item, record) {
    const generation = invalidationOf(item.id);
    const recordGeneration = Number.isSafeInteger(record?.generation) ? record.generation : 0;
    try {
      const found = await discover(item, { issuer: record.issuer, confirm: confirmFromRecord(record) });
      // The token endpoint of the record is the one that may be used: a
      // rediscovery that names another one is refused.
      if (record.tokenEndpoint && found.server.token_endpoint !== record.tokenEndpoint) {
        throw new McpError('The sign-in server named another token endpoint than the one of this sign-in.', { code: 'token-endpoint-mismatch' });
      }
      if (!record.tokens?.refresh) {
        throw new McpError('This sign-in has no refresh token.', { code: 'no-refresh-token' });
      }
      const tokens = await refreshAccessToken({
        tokenEndpoint: record.tokenEndpoint,
        refreshToken: record.tokens.refresh,
        clientId: record.clientId,
        clientSecret: typeof record.clientSecret === 'string' ? record.clientSecret : '',
        tokenAuthMethod: typeof record.tokenAuthMethod === 'string' ? record.tokenAuthMethod : '',
        resource: record.resource,
        fetch: fetchImpl,
        confirm: confirmFromRecord(record),
        now,
        // A server that answers a refresh without saying who signed in keeps
        // the account the sign-in already had.
        previousEmail: record.tokens?.email ?? '',
      });
      if (invalidationOf(item.id) !== generation) {
        // A sign-out or a removal happened while the refresh was running.
        return { headers: [], secrets: [], signedIn: false, error: 'This sign-in was ended while it was refreshed.' };
      }
      // A refresh in the background is the same account: the generation of
      // the account stays, so the review and the client that were made for it
      // keep standing.
      const next = await writeAuthRecord(item.id, { ...record, tokens, signedOut: false }, { expectedGeneration: recordGeneration, bumpAccountGeneration: false });
      return { headers: bearerHeaders(next), secrets: secretsOfRecord(next), signedIn: true };
    } catch (error) {
      // A refresh that fails does not try again: the connector asks to sign
      // in again. A result that lost to a newer record is not a failure of
      // this sign-in, and a sign-out that was decided for this record is not
      // carried out when another sign-in came first: it stays as it is.
      if (error?.code !== 'generation-changed' && invalidationOf(item.id) === generation) {
        await signOutAuth(item.id, { expectedGeneration: recordGeneration });
      }
      return {
        headers: [],
        secrets: [],
        signedIn: false,
        error: String(error?.message ?? 'The sign-in could not be refreshed.'),
      };
    }
  }

  /**
   * The state of the sign-in of a connector, for the pages that show it.
   *
   * It also carries `authGeneration`, the generation of the account: the
   * registry binds its client and its review to it, so a token of another
   * account never goes out with what was approved for this one. A connector
   * that does not sign in with a server has no account, and its generation
   * is 0.
   */
  async function state(item) {
    const type = item?.auth?.type ?? 'none';
    if (type !== 'oauth') {
      const built = buildAuth(item?.auth ?? {});
      return { method: type, signedIn: type === 'none' || built.headers.length > 0, needsSignIn: false, issuer: '', clientId: '', expiresAt: 0, signedOut: false, email: '', authGeneration: 0 };
    }
    const record = await readAuthRecord(item.id);
    if (!record) return { method: 'oauth', signedIn: false, needsSignIn: true, issuer: '', clientId: '', expiresAt: 0, signedOut: false, email: '', authGeneration: 0 };
    // A record that was signed out, or whose token is gone, asks to sign in
    // again: the page says so, and the button says so too.
    const signedOut = record.signedOut === true || Number.isFinite(record.signedOutAt);
    return {
      method: 'oauth',
      signedIn: hasTokens(record),
      needsSignIn: !hasTokens(record),
      issuer: record.issuer ?? '',
      clientId: record.clientId ?? '',
      expiresAt: record.tokens?.expiresAt ?? 0,
      signedOut,
      email: typeof record.tokens?.email === 'string' ? record.tokens.email : '',
      authGeneration: accountGenerationOf(record),
      error: signedOut ? 'This connector has to be signed in again.' : '',
    };
  }

  /** The secrets of a sign-in, for the scrubber of the worker. */
  async function secretsFor(item) {
    if (item?.auth?.type !== 'oauth') return [];
    const record = await readAuthRecord(item.id);
    return secretsOfRecord(record);
  }

  /**
   * Signs a connector in.
   *
   * The flow is the one of the MCP authorization specification: discovery of
   * the protected resource and of the sign-in server, a client id, PKCE, a
   * single-use state, and the `resource` parameter in both requests.
   *
   * `beforeCommit` runs once the code was exchanged for tokens and the new
   * record is stored: the caller clears there what belonged to the account
   * that was signed in before. A flow that is cancelled or that fails never
   * gets there, and neither does a result that lost to another account, so
   * the account that is signed in stays as it was.
   */
  async function signIn(item, { clientId: given = '', beforeCommit = null } = {}) {
    // The account this sign-in replaces, read before the user is asked for
    // anything: a sign-out, a removal or another sign-in that comes first
    // makes the result void. A refresh in the background does not — it is the
    // same account — so it never costs the user their sign-in. The
    // generations are the ones a write starts from, so a record that was
    // dropped in the meantime is seen for what it was.
    const startInvalidation = invalidationOf(item.id);
    const { previousAccountGen: startAccountGeneration } = await currentGenerations(item.id);
    // The connector this sign-in was started for, and whether it is in the
    // list at all: a connector that was edited or removed while the window
    // was open is not the connector the tokens were made for.
    const startBinding = await bindingOf(item);
    const startExisted = (await readConnectors()).items.some((one) => one.id === item.id);
    // The sign-in server is known first: the consent of a secret address has
    // to name the server that would get that address.
    const found = await discover(item);
    const identifier = await resourceIdentifier(item, { confirm: askSecret, recipient: found.issuer });
    if (!sameResource(found.protectedResource.resource, identifier)) {
      throw new McpError('This sign-in server named another server.', { code: 'resource-mismatch' });
    }
    const server = found.server;
    // The specification asks the client to refuse a server that does not say
    // it supports the secure code check.
    const methods = Array.isArray(server.code_challenge_methods_supported) ? server.code_challenge_methods_supported : [];
    if (!methods.includes('S256')) {
      throw new McpError('This sign-in server does not support the secure code check the specification asks for.', { code: 'no-pkce' });
    }
    if (!server.authorization_endpoint || !server.token_endpoint) {
      throw new McpError('This sign-in server did not say where to sign in.', { code: 'no-metadata' });
    }
    const target = redirectUri();
    let client = { clientId: String(given ?? '') };
    if (!client.clientId) {
      if (!server.registration_endpoint) {
        throw new McpError('This sign-in server needs a client id; type one in the page of the connector.', { code: 'client-id-needed' });
      }
      client = await registerClient({
        endpoint: server.registration_endpoint,
        redirectUri: target,
        clientName,
        fetch: fetchImpl,
        confirm: ask,
      });
    }
    // The page of the sign-in is a discovered address too.
    await checkDiscoveredAddress(server.authorization_endpoint, { confirm: ask, reason: 'the page of the sign-in' });
    const verifier = randomText(32);
    const challenge = await pkceChallenge(verifier);
    const state = randomText(16);
    const scope = (found.protectedResource.scope ?? []).join(' ');
    const url = buildAuthorizationUrl({
      endpoint: server.authorization_endpoint,
      clientId: client.clientId,
      redirectUri: target,
      codeChallenge: challenge,
      state,
      scope,
      resource: identifier.value,
    });
    // The attempt lives in memory only and is used once. A second sign-in of
    // the same connector waits for the first to end.
    if (pending.has(item.id)) {
      throw new McpError('A sign-in of this connector is already open.', { code: 'sign-in-running' });
    }
    const currentAttempt = { state, verifier, redirectUri: target };
    pending.set(item.id, currentAttempt);
    try {
      const callback = await runFlow(url, target);
      const attempt = pending.get(item.id);
      if (attempt !== currentAttempt) {
        throw new McpError('The sign-in is not running any more, so it was cancelled.', { code: 'no-attempt' });
      }
      pending.delete(item.id);
      const { code } = parseAuthorizationCallback(callback, { expectedState: attempt.state, redirectUri: attempt.redirectUri, expectedIssuer: found.issuer });
      const tokens = await exchangeCode({
        tokenEndpoint: server.token_endpoint,
        code,
        codeVerifier: attempt.verifier,
        clientId: client.clientId,
        clientSecret: client.clientSecret ?? '',
        tokenAuthMethod: client.tokenAuthMethod ?? '',
        redirectUri: attempt.redirectUri,
        resource: identifier.value,
        fetch: fetchImpl,
        confirm: ask,
        now,
      });
      // The result is good for the sign-in this flow started with only: a
      // sign-out or a removal that came first, and a connector that was
      // edited or removed while the window was open, make it void, and
      // nothing of it may be stored.
      if (invalidationOf(item.id) !== startInvalidation) throw droppedSignIn();
      if (startExisted) {
        const { items } = await readConnectors();
        const currentItem = items.find((one) => one.id === item.id);
        if (!currentItem
          || (currentItem.auth?.type ?? 'none') !== 'oauth'
          || !authRecordMatches({ version: CONNECTOR_AUTH_VERSION, ...startBinding }, await bindingOf(currentItem))) {
          throw droppedSignIn();
        }
      }
      // The record is written for the account this sign-in started with, and
      // the caller is told once it is stored: what belonged to the account
      // before goes only when the new one is really there.
      const record = await writeAuthRecord(item.id, {
        connectorId: item.id,
        resource: identifier.value,
        resourceFull: identifier.full,
        resourceConfirmed: identifier.confirmed,
        issuer: found.issuer,
        clientId: client.clientId,
        ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
        ...(client.tokenAuthMethod ? { tokenAuthMethod: client.tokenAuthMethod } : {}),
        endpointHash: await endpointHash(item),
        tokenEndpoint: server.token_endpoint,
        authorizationEndpoint: server.authorization_endpoint,
        scopes: scope,
        tokens,
        signedOut: false,
        version: CONNECTOR_AUTH_VERSION,
      }, { expectedAccountGeneration: startAccountGeneration, expectedInvalidation: startInvalidation, onCommit: beforeCommit });
      return {
        signedIn: true,
        issuer: record.issuer,
        clientId: record.clientId,
        expiresAt: record.tokens?.expiresAt ?? 0,
        email: typeof record.tokens?.email === 'string' ? record.tokens.email : '',
        authGeneration: record.accountGeneration,
      };
    } catch (error) {
      // A flow that is refused late never ends the attempt of a newer popup.
      if (pending.get(item.id) === currentAttempt) pending.delete(item.id);
      throw error;
    }
  }

  /**
   * Signs a connector out and drops the sign-in it had.
   *
   * `expectedGeneration` and `expectedAccountGeneration` name the record and
   * the account the caller decided for: a sign-out that lost to a newer
   * sign-in leaves that one as it is, and it does not end a flow that is
   * still open for it either.
   */
  async function signOut(item, { expectedGeneration = null, expectedAccountGeneration = null } = {}) {
    const attempt = pending.get(item.id);
    await signOutAuth(item.id, { expectedGeneration, expectedAccountGeneration });
    if (expectedGeneration === null && expectedAccountGeneration === null && attempt && pending.get(item.id) === attempt) {
      pending.delete(item.id);
    }
    return { signedIn: false, needsSignIn: true };
  }

  /**
   * Drops the token of a sign-in that the server refused. The record stays,
   * so the page of the connector can say what has to be done.
   *
   * `expectedAuthGeneration` is the account whose token was refused: another
   * account that signed in meanwhile keeps its own.
   */
  async function invalidate(item, { expectedAuthGeneration = null } = {}) {
    const record = await readAuthRecord(item.id);
    if (!record || !hasTokens(record)) return;
    await signOutAuth(item.id, {
      expectedGeneration: Number.isSafeInteger(record?.generation) ? record.generation : 0,
      ...(expectedAuthGeneration !== null ? { expectedAccountGeneration: expectedAuthGeneration } : {}),
    });
  }

  return {
    credential,
    secretsFor,
    signIn,
    signOut,
    invalidate,
    state,
  };
}

const TAB_AUTH_TIMEOUT_MS = 300_000;

function canUseTabAuthFlow(options) {
  return Boolean(
    options?.interactive !== false
    && options?.redirectUri
    && typeof chrome !== 'undefined'
    && typeof chrome?.tabs?.create === 'function'
    && chrome?.tabs?.onUpdated?.addListener
    && chrome?.tabs?.onRemoved?.addListener,
  );
}

/** Tab-based OAuth fallback for Chromium forks where chrome.identity.launchWebAuthFlow is unsupported. */
async function launchTabWebAuthFlow({ url, redirectUri, timeoutMs = TAB_AUTH_TIMEOUT_MS }) {
  let expected;
  try {
    expected = new URL(String(redirectUri ?? ''));
  } catch {
    throw new McpError('This browser cannot open the sign-in window.', { code: 'no-window' });
  }
  let tabId = null;
  let settled = false;
  let timer = null;
  const earlyUpdates = [];
  const earlyRemoved = new Set();
  let resolveFlow;
  let rejectFlow;
  const flowPromise = new Promise((resolve, reject) => {
    resolveFlow = resolve;
    rejectFlow = reject;
  });
  const cleanup = () => {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    if (timer) clearTimeout(timer);
  };
  const matchCallback = (candidateUrl) => {
    if (settled || !candidateUrl) return false;
    try {
      const parsed = new URL(String(candidateUrl));
      if (parsed.origin === expected.origin && parsed.pathname === expected.pathname) {
        settled = true;
        cleanup();
        if (tabId !== null && tabId !== undefined) chrome.tabs.remove?.(tabId)?.catch?.(() => {});
        resolveFlow(parsed.href);
        return true;
      }
    } catch {
      // Ignore non-URL transient values while the page navigates.
    }
    return false;
  };
  const onUpdated = (updatedTabId, changeInfo, updatedTab) => {
    const candidate = changeInfo?.url || updatedTab?.pendingUrl || updatedTab?.url;
    if (tabId === null) {
      if (candidate) earlyUpdates.push({ tabId: updatedTabId, candidate });
      return;
    }
    if (updatedTabId !== tabId) return;
    matchCallback(candidate);
  };
  const onRemoved = (removedTabId) => {
    if (tabId === null) {
      earlyRemoved.add(removedTabId);
      return;
    }
    if (settled || removedTabId !== tabId) return;
    settled = true;
    cleanup();
    rejectFlow(new McpError('The sign-in was cancelled.', { code: 'cancelled' }));
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  let tab;
  try {
    tab = await chrome.tabs.create({ url, active: true });
  } catch (error) {
    cleanup();
    throw error;
  }
  tabId = tab?.id ?? null;
  if (tabId === null) {
    cleanup();
    throw new McpError('This browser cannot open the sign-in window.', { code: 'no-window' });
  }
  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    chrome.tabs.remove?.(tabId)?.catch?.(() => {});
    rejectFlow(new McpError('The sign-in timed out.', { code: 'timed-out' }));
  }, timeoutMs);
  timer?.unref?.();
  for (const entry of earlyUpdates) {
    if (entry.tabId === tabId && matchCallback(entry.candidate)) return flowPromise;
  }
  if (matchCallback(tab.pendingUrl || tab.url)) return flowPromise;
  if (earlyRemoved.has(tabId)) {
    settled = true;
    cleanup();
    rejectFlow(new McpError('The sign-in was cancelled.', { code: 'cancelled' }));
  }
  return flowPromise;
}

/** The window of the browser, when the extension has one. */
export async function defaultLaunchWebAuthFlow(options) {
  if (typeof chrome !== 'undefined' && typeof chrome?.identity?.launchWebAuthFlow === 'function') {
    try {
      return await chrome.identity.launchWebAuthFlow({
        url: options.url,
        interactive: options.interactive !== false,
      });
    } catch (error) {
      const msg = String(error?.message ?? error ?? '');
      if (!/unsupported|not supported|not implemented|not available/i.test(msg) || !canUseTabAuthFlow(options)) {
        throw error;
      }
    }
  }
  if (canUseTabAuthFlow(options)) {
    return launchTabWebAuthFlow(options);
  }
  throw new McpError('This browser cannot open the sign-in window.', { code: 'no-window' });
}

/** The address of the extension, when it has one. */
export function defaultRedirectUrl(path) {
  if (typeof chrome !== 'undefined' && typeof chrome?.identity?.getRedirectURL === 'function') {
    return chrome.identity.getRedirectURL(path);
  }
  if (typeof chrome !== 'undefined' && typeof chrome?.runtime?.id === 'string' && chrome.runtime.id) {
    const clean = String(path ?? '').replace(/^\/+/, '');
    return `https://${chrome.runtime.id}.chromiumapp.org/${clean}`;
  }
  throw new McpError('This browser cannot open the sign-in window.', { code: 'no-window' });
}
