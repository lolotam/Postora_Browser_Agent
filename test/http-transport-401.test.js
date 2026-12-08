// The reason a server gives when it refuses a credential (401) never carries
// the credential, in any form it travelled in.
//
// No test here reaches the internet: every server is a stub.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HttpTransport } from '../src/connectors/http-transport.js';

/** A fake credential built at run time, so no scanner takes it for a real one. */
function fakeCredential(name) {
  return ['test', name, 'x'.repeat(20)].join('-');
}

/** A server that refuses the credential and says why. */
function refusing(challenge) {
  return async () => new Response('', { status: 401, headers: { 'www-authenticate': challenge } });
}

/** The failure of one request to a server that refuses. */
async function refusedBy(transport) {
  const error = await transport.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).then(() => null, (err) => err);
  assert.equal(error?.code, 'unauthorized', `expected a refusal, got ${error?.message}`);
  return error;
}

test('a sign-in that could not be renewed says why the connector asks for a new one', async () => {
  const transport = new HttpTransport({
    url: 'https://mcp.example.com/mcp',
    auth: { type: 'oauth' },
    authProvider: {
      credential: async () => ({
        headers: [],
        secrets: [],
        signedIn: false,
        error: 'The sign-in server refused the request (invalid_grant).',
      }),
    },
    connector: { id: 'c_test0000001' },
    // Nothing may be sent: a sign-in that is missing stops the request here.
    fetch: async () => { throw new Error('the server must not be asked'); },
  });

  const error = await transport.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).then(() => null, (err) => err);

  assert.equal(error?.code, 'unauthorized');
  assert.equal(error.reason, 'The sign-in server refused the request (invalid_grant).', 'the reason of the provider reaches the caller');
});

test('a reason that echoes the query value as it travelled holds no key', async () => {
  const key = `${fakeCredential('query')}/with space`;
  const encoded = encodeURIComponent(key);
  const transport = new HttpTransport({
    url: `https://mcp.example.com/mcp?api_key=${encoded}`,
    auth: { type: 'none' },
    fetch: refusing(`Bearer error="invalid_token", error_description="the key ${encoded} is not valid"`),
  });

  const error = await refusedBy(transport);

  assert.ok(!error.reason.includes(encoded), error.reason);
  assert.ok(!error.reason.includes(key), error.reason);
  assert.ok(!error.message.includes(encoded), error.message);
  assert.match(error.reason, /is not valid/, 'the words of the server stay');
});

test('a reason that echoes a header value as fetch sent it holds no key', async () => {
  // fetch strips the spaces and tabs around a header value before it sends
  // it, so the server may echo the value without them.
  const key = fakeCredential('header');
  for (const value of [`  ${key}  `, `\t${key}\t`]) {
    const transport = new HttpTransport({
      url: 'https://mcp.example.com/mcp',
      auth: { type: 'headers', headers: { 'X-Api-Key': value } },
      fetch: refusing(`Bearer error="invalid_token", error_description="rejected ${key}"`),
    });

    const error = await refusedBy(transport);

    assert.ok(!error.reason.includes(key), error.reason);
    assert.ok(!error.message.includes(key), error.message);
    assert.match(error.reason, /rejected/, 'the words of the server stay');
  }
});

test('a reason that echoes a key as it is stored holds no key', async () => {
  const token = fakeCredential('token');
  const transport = new HttpTransport({
    url: 'https://mcp.example.com/mcp',
    auth: { type: 'bearer', token },
    fetch: refusing(`Bearer error="invalid_token", error_description="rejected ${token}"`),
  });

  const error = await refusedBy(transport);

  assert.ok(!error.reason.includes(token), error.reason);
  assert.ok(!error.message.includes(token), error.message);
});

test('a secret that sits inside a longer form of another one does not hide it', () => {
  const short = fakeCredential('short');
  const long = `${short}-and-more`;
  const transport = new HttpTransport({
    url: 'https://mcp.example.com/mcp',
    // fetch sends the long value without the spaces around it.
    auth: { type: 'headers', headers: { 'X-Short': short, 'X-Long': `  ${long}  ` } },
    fetch: refusing(''),
  });

  assert.equal(transport.scrub(`rejected ${long}`), 'rejected [redacted]');
});
