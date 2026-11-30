// The questions the worker asks the user, through the panel.
//
// A question is answered once, a question nobody answers is refused, and a
// port that is not the panel of this extension may not answer at all.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONFIRM_ANSWER,
  CONFIRM_QUESTION,
  createConfirmChannel,
} from '../src/background/connector-confirm.js';

/** A port of the panel, as the worker sees it. */
function fakePort({ trusted = true } = {}) {
  const port = {
    trusted,
    posted: [],
    messageListeners: [],
    disconnectListeners: [],
    disconnected: false,
    postMessage(message) { this.posted.push(message); },
    disconnect() { this.disconnected = true; },
    onMessage: {
      addListener(fn) { port.messageListeners.push(fn); },
      removeListener(fn) {
        const at = port.messageListeners.indexOf(fn);
        if (at >= 0) port.messageListeners.splice(at, 1);
      },
    },
    onDisconnect: {
      addListener(fn) { port.disconnectListeners.push(fn); },
      removeListener(fn) {
        const at = port.disconnectListeners.indexOf(fn);
        if (at >= 0) port.disconnectListeners.splice(at, 1);
      },
    },
  };
  /** A message from the panel to the worker. */
  port.send = (message) => { for (const fn of [...port.messageListeners]) fn(message); };
  /** The port is gone. */
  port.closed = () => { for (const fn of [...port.disconnectListeners]) fn(); };
  return port;
}

test('the question goes to the panel with its address and its reason', async () => {
  const channel = createConfirmChannel();
  const port = fakePort();
  assert.equal(channel.addPort(port), true);

  const asked = channel.ask({ kind: 'private-address', url: 'http://192.168.1.5/token', reason: 'the token endpoint' });

  assert.equal(port.posted.length, 1);
  const question = port.posted[0];
  assert.equal(question.type, CONFIRM_QUESTION);
  assert.equal(question.kind, 'private-address');
  assert.equal(question.url, 'http://192.168.1.5/token');
  assert.equal(question.reason, 'the token endpoint');
  assert.ok(question.id, 'the question has an id of its own');

  port.send({ type: CONFIRM_ANSWER, id: question.id, allowed: true });
  assert.equal(await asked, true);
});

test('a question is answered once', async () => {
  const channel = createConfirmChannel({ timeoutMs: 30 });
  const port = fakePort();
  channel.addPort(port);

  const first = channel.ask({ kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' });
  const question = port.posted[0];
  port.send({ type: CONFIRM_ANSWER, id: question.id, allowed: true });
  assert.equal(await first, true);

  // A second answer to the same question is not an answer any more.
  port.send({ type: CONFIRM_ANSWER, id: question.id, allowed: false });

  // And the id of an old question does not answer a new one.
  const second = channel.ask({ kind: 'private-address', url: 'http://10.0.0.2/', reason: 'the server' });
  port.send({ type: CONFIRM_ANSWER, id: question.id, allowed: true });
  assert.equal(await second, false, 'the question waits for an answer of its own');
});

test('a question nobody answers is refused', async () => {
  const channel = createConfirmChannel({ timeoutMs: 20 });
  const port = fakePort();
  channel.addPort(port);

  const asked = channel.ask({ kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' });

  assert.equal(await asked, false, 'no answer is a refusal');
});

test('a port that is not the panel of the extension may not answer', async () => {
  const channel = createConfirmChannel({ timeoutMs: 20, isTrusted: (port) => port.trusted === true });
  const other = fakePort({ trusted: false });

  assert.equal(channel.addPort(other), false, 'the port is not taken');

  const asked = channel.ask({ kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' });
  assert.equal(await asked, false, 'nobody may answer, so the question is refused');
  assert.deepEqual(other.posted, [], 'the question never went to that port');
});

test('an answer from another port is not an answer', async () => {
  const channel = createConfirmChannel({ timeoutMs: 20 });
  const first = fakePort();
  const second = fakePort();
  channel.addPort(first);
  channel.addPort(second);

  const asked = channel.ask({ kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' });
  const question = second.posted[0];
  first.send({ type: CONFIRM_ANSWER, id: question.id, allowed: true });

  assert.equal(await asked, false, 'only the port that was asked may answer');
});

test('a port that is gone refuses the question it was asked', async () => {
  const channel = createConfirmChannel();
  const port = fakePort();
  channel.addPort(port);

  const asked = channel.ask({ kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' });
  port.closed();

  assert.equal(await asked, false, 'the panel is gone, so the question is refused');
});

test('a question nobody can be asked is refused at once', async () => {
  const channel = createConfirmChannel();
  assert.equal(await channel.ask({ kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' }), false);
});
