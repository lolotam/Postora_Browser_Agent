#!/usr/bin/env node
// A fake MCP server that speaks the protocol of the specification over its
// standard input and output, the way a local connector is spoken to.
//
// It is a program of the tests, not of the extension: it answers the
// handshake, lists two tools, and calls them. It writes one line on its
// standard error when it starts, so the test can see that the host keeps the
// last of it for the page of the connector.
//
//   node test/helpers/fake-stdio-mcp.js

import readline from 'node:readline';
import fs from 'node:fs';

/** The protocol revision the fake server speaks. */
const PROTOCOL_VERSION = '2025-11-25';

/** The tools the fake server lists. */
const TOOLS = [
  {
    name: 'echo',
    description: 'Give the text back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'fail',
    description: 'Answer with an error.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'big',
    description: 'Answer with more than the native channel may hold.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** Writes one JSON-RPC message on the standard output. */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Answers one request of the client. */
function answer(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    if (params?.name === 'fail') {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'the fake server refused the call' }] } });
      return;
    }
    if (params?.name === 'big') {
      // More than the native channel may hold in one message.
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'x'.repeat(900 * 1024) }] } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(params?.arguments?.text ?? '') }] } });
    return;
  }
  if (id === undefined) return;
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not supported' } });
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  answer(message);
});
lines.on('close', () => process.exit(0));

// The line the host keeps for the page of the connector.
process.stderr.write('fake-stdio-mcp ready\n');

// The test asks for the number of the process, so it can see that the
// program is gone when the channel closes.
if (process.env.POSTORA_FAKE_PID_FILE) {
  try {
    fs.writeFileSync(process.env.POSTORA_FAKE_PID_FILE, String(process.pid));
  } catch {
    // the file cannot be written; the test waits for it and gives up
  }
}
