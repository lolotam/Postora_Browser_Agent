// A fake OAuth server and a fake MCP server for the tests.
//
// The server plays both parts of a sign-in: the protected resource (the MCP
// server, which wants a bearer token) and the authorization server (the
// metadata of the resource, the metadata of the sign-in, the registration of
// a client, the page of the sign-in and the tokens). It runs on the computer
// itself, so no test reaches the internet.
//
// The state it holds is what the tests look at: the metadata it was asked
// for, the registrations, the authorization requests, the token requests and
// the calls of the MCP server.

import http from 'node:http';

/** The tools the fake server lists. */
const DEFAULT_TOOLS = [
  {
    name: 'echo',
    description: 'Says back what it is given.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
];

/** The body of a request, as text. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** The form of a request, as a map of its fields. */
function formOf(text) {
  const out = {};
  for (const [name, value] of new URLSearchParams(text)) out[name] = value;
  return out;
}

/**
 * Starts the fake server and gives back its address and its state.
 */
export async function startFakeOAuthServer(options = {}) {
  const config = {
    tools: DEFAULT_TOOLS,
    /** The issuer the metadata of the resource names. */
    authorizationServers: null,
    /** The resource the metadata of the resource names. */
    resource: null,
    /** True when the sign-in server registers a client itself. */
    registration: true,
    /** The life of an access token, in seconds. */
    expiresIn: 3600,
    /** True when a refresh is refused. */
    refreshFails: false,
    /** The token endpoint the metadata of the sign-in names. */
    tokenEndpoint: null,
    /** The issuer the metadata of the sign-in names. */
    metadataIssuer: null,
    /** True when the metadata of the sign-in says nothing about PKCE. */
    noPkce: false,
    /** True when the sign-in comes back with another state. */
    wrongState: false,
    /** The scopes the server wants. */
    scopes: ['files:read'],
    /** The scopes the metadata of the resource names; `null` names none. */
    resourceScopes: undefined,
    /** The scopes the challenge names; `null` names none. */
    challengeScopes: undefined,
    /** True when the MCP server answers every call with an error. */
    callError: false,
    /** Optional client id issued by DCR. */
    clientId: 'client_of_the_test',
    /** Optional client secret issued by DCR and checked at /token. */
    clientSecret: '',
    /** Optional token endpoint auth method advertised by DCR. */
    tokenAuthMethod: '',
    ...options,
  };
  config.tools = [...config.tools];

  const state = {
    /** Every request the server received. */
    requests: [],
    /** The metadata requests the server received. */
    metadata: [],
    /** The registrations the server received. */
    registrations: [],
    /** The authorization requests the server received. */
    authorizations: [],
    /** The token requests the server received. */
    tokens: [],
    /** The calls of the MCP server. */
    calls: [],
    /** The tokens the server gave out. */
    issued: [],
    /** The tokens the MCP server accepted. */
    accepted: [],
  };

  let tokenCounter = 0;

  /** A new access token and a new refresh token. */
  function issueTokens() {
    tokenCounter += 1;
    const access = `access_token_${tokenCounter}`;
    const refresh = `refresh_token_${tokenCounter}`;
    state.issued.push({ access, refresh });
    return { access, refresh };
  }

  /** The answers of the server, as JSON. */
  function sendJson(res, status, payload, headers = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body);
  }

  /** The metadata of the protected resource. */
  function protectedResource() {
    const resource = config.resource ?? `http://127.0.0.1:${port}/mcp`;
    const servers = config.authorizationServers ?? [`http://127.0.0.1:${port}`];
    const document = {
      resource,
      authorization_servers: servers,
      bearer_methods_supported: ['header'],
    };
    const scopes = config.resourceScopes === undefined ? config.scopes : config.resourceScopes;
    if (scopes) document.scopes_supported = scopes;
    return document;
  }

  /** The metadata of the authorization server. */
  function authorizationServer() {
    const metadata = {
      issuer: config.metadataIssuer ?? `http://127.0.0.1:${port}`,
      authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
      token_endpoint: config.tokenEndpoint ?? `http://127.0.0.1:${port}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      scopes_supported: config.scopes,
    };
    if (config.registration) metadata.registration_endpoint = `http://127.0.0.1:${port}/register`;
    if (!config.noPkce) metadata.code_challenge_methods_supported = ['S256'];
    return metadata;
  }

  /** The answer of the MCP server to a JSON-RPC message. */
  function answerMcp(message) {
    if (message.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'fake-oauth-mcp', version: '1.0.0' },
        },
      };
    }
    if (message.method === 'tools/list') {
      return { jsonrpc: '2.0', id: message.id, result: { tools: config.tools } };
    }
    if (message.method === 'tools/call') {
      state.calls.push(message);
      if (config.callError) {
        return { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'The call failed.' } };
      }
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: `Called ${message.params?.name}.` }], isError: false },
      };
    }
    if (message.method === 'ping') return { jsonrpc: '2.0', id: message.id, result: {} };
    return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } };
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      try {
        res.destroy();
      } catch {
        // the answer is gone
      }
    });
  });

  async function handle(req, res) {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const body = req.method === 'POST' ? await readBody(req) : '';
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });

    // The metadata of the protected resource.
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      state.metadata.push(url.pathname);
      sendJson(res, 200, protectedResource());
      return;
    }
    // The metadata of the authorization server.
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server')
      || url.pathname.startsWith('/.well-known/openid-configuration')) {
      state.metadata.push(url.pathname);
      sendJson(res, 200, authorizationServer());
      return;
    }
    // The registration of a client.
    if (url.pathname === '/register' && req.method === 'POST') {
      let form = {};
      try {
        form = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: 'invalid_client_metadata' });
        return;
      }
      state.registrations.push(form);
      const regDoc = {
        client_id: config.clientId || 'client_of_the_test',
        client_id_issued_at: 1,
        redirect_uris: Array.isArray(form.redirect_uris) ? form.redirect_uris : [],
      };
      if (config.tokenAuthMethod) regDoc.token_endpoint_auth_method = config.tokenAuthMethod;
      else if (!config.clientSecret) regDoc.token_endpoint_auth_method = 'none';
      if (config.clientSecret) regDoc.client_secret = config.clientSecret;
      sendJson(res, 201, regDoc);
      return;
    }
    // The page of the sign-in.
    if (url.pathname === '/authorize') {
      state.authorizations.push(Object.fromEntries(url.searchParams));
      const redirect = String(url.searchParams.get('redirect_uri') ?? '');
      const stateValue = config.wrongState ? 'another_state' : String(url.searchParams.get('state') ?? '');
      const target = new URL(redirect);
      target.searchParams.set('code', 'code_of_the_test');
      target.searchParams.set('state', stateValue);
      sendJson(res, 200, { url: target.href });
      return;
    }
    // The tokens.
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = formOf(body);
      if (req.headers.authorization) form._authorization = req.headers.authorization;
      state.tokens.push(form);
      const expectedMethod = config.tokenAuthMethod || (config.clientSecret ? 'client_secret_basic' : 'none');
      if (expectedMethod === 'none') {
        if (Object.hasOwn(form, 'client_secret') || req.headers.authorization) {
          sendJson(res, 400, { error: 'invalid_request' });
          return;
        }
      } else if (expectedMethod === 'client_secret_basic') {
        const authHeader = String(req.headers.authorization ?? '');
        const rawB64 = authHeader.startsWith('Basic ') ? authHeader.slice(6) : '';
        const decoded = rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '';
        const colon = decoded.indexOf(':');
        const decodeForm = (part) => decodeURIComponent(part.replaceAll('+', '%20'));
        const idOk = colon > 0 && decodeForm(decoded.slice(0, colon)) === (config.clientId || 'client_of_the_test');
        const secOk = colon > 0 && decodeForm(decoded.slice(colon + 1)) === config.clientSecret;
        if (!idOk || !secOk || Object.hasOwn(form, 'client_id') || Object.hasOwn(form, 'client_secret')) {
          sendJson(res, 401, { error: 'invalid_client' });
          return;
        }
      } else if (expectedMethod === 'client_secret_post') {
        if (form.client_secret !== config.clientSecret || form.client_id !== (config.clientId || 'client_of_the_test')) {
          sendJson(res, 422, { error: 'invalid_client', message: 'Required parameter: client_secret' });
          return;
        }
      }
      if (form.grant_type === 'refresh_token' && config.refreshFails) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'The refresh token is not valid any more.' });
        return;
      }
      const tokens = issueTokens();
      sendJson(res, 200, {
        access_token: tokens.access,
        refresh_token: tokens.refresh,
        token_type: 'Bearer',
        expires_in: config.expiresIn,
        scope: config.scopes.join(' '),
      });
      return;
    }
    // The MCP server itself.
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const header = String(req.headers.authorization ?? '');
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!token) {
        const challengeScopes = config.challengeScopes === undefined ? config.scopes : config.challengeScopes;
        sendJson(res, 401, { error: 'unauthorized' }, {
          'www-authenticate': `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"${challengeScopes ? `, scope="${challengeScopes.join(' ')}"` : ''}`,
        });
        return;
      }
      state.accepted.push(token);
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        sendJson(res, 400, { error: 'bad request' });
        return;
      }
      if (!message.method) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, answerMcp(message));
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  /** Stops the server. */
  async function close() {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }

  return {
    /** The address of the MCP server. */
    url: `http://127.0.0.1:${port}/mcp`,
    /** The address of the sign-in server. */
    issuer: `http://127.0.0.1:${port}`,
    /** The address of the metadata of the protected resource. */
    resourceMetadataUrl: `http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`,
    port,
    state,
    config,
    close,
  };
}
