// The reason a server gives when it refuses a credential (401) never carries
// the credential, in any form it travelled in.
//
// No test here reaches the internet: every server is a stub.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HttpTransport } from '../src/connectors/http-transport.js';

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

test('a reason that echoes the query value as it travelled holds no key', async () => {
  const transport = new HttpTransport({
    url: 'https://mcp.example.com/mcp?api_key=ab%2Fcd%20ef',
    auth: { type: 'none' },
    fetch: refusing('Bearer error="invalid_token", error_description="the key ab%2Fcd%20ef is not valid"'),
  });

  const error = await refusedBy(transport);

  assert.ok(!error.reason.includes('ab%2Fcd%20ef'), error.reason);
  assert.ok(!error.reason.includes('ab/cd ef'), error.reason);
  assert.ok(!error.message.includes('ab%2Fcd%20ef'), error.message);
  assert.match(error.reason, /is not valid/, 'the words of the server stay');
});

test('a reason that echoes a header value as fetch sent it holds no key', async () => {
  // fetch strips the spaces and tabs around a header value before it sends
  // it, so the server may echo the value without them.
  for (const value of ['  sekret-value  ', '\tsekret-value\t']) {
    const transport = new HttpTransport({
      url: 'https://mcp.example.com/mcp',
      auth: { type: 'headers', headers: { 'X-Api-Key': value } },
      fetch: refusing('Bearer error="invalid_token", error_description="rejected sekret-value"'),
    });

    const error = await refusedBy(transport);

    assert.ok(!error.reason.includes('sekret-value'), error.reason);
    assert.ok(!error.message.includes('sekret-value'), error.message);
    assert.match(error.reason, /rejected/, 'the words of the server stay');
  }
});

test('a reason that echoes a key as it is stored holds no key', async () => {
  const transport = new HttpTransport({
    url: 'https://mcp.example.com/mcp',
    auth: { type: 'bearer', token: 'tok-stored-value' },
    fetch: refusing('Bearer error="invalid_token", error_description="rejected tok-stored-value"'),
  });

  const error = await refusedBy(transport);

  assert.ok(!error.reason.includes('tok-stored-value'), error.reason);
  assert.ok(!error.message.includes('tok-stored-value'), error.message);
});
