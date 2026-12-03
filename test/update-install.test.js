// The private build asks the native host to install an update.
//
// The host that was installed before this feature does not know the request:
// it answers with the error of its own command check, and the panel has to
// say what to do instead of failing quietly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUpdate, LAST_UPDATE_KEY, UPDATE_DEADLINE_MS } from '../src/background/update-install.js';

function fakeRuntime(replies, { version = '1.0.0' } = {}) {
  const sent = [];
  const listeners = [];
  const port = {
    postMessage: (value) => sent.push(value),
    disconnect: () => {},
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onDisconnect: { addListener: () => {} },
  };
  const reloaded = [];
  const runtime = {
    connectNative: () => port,
    getManifest: () => ({ version }),
    reload: () => reloaded.push(true),
  };
  return {
    runtime,
    sent,
    reloaded,
    reply(value) {
      for (const listener of listeners) listener(value);
    },
  };
}

test('the request names the version and nothing else', async () => {
  const host = fakeRuntime([]);
  const promise = installUpdate('1.1.0', { runtime: host.runtime, storage: { set: async () => {} } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.sent, [{ type: 'update-install', version: '1.1.0' }]);
  host.reply({ type: 'update-installed', version: '1.1.0' });
  await promise;
});

test('a version that is not a version, and one that is not newer, are refused before the host is asked', async () => {
  for (const [version, code] of [['latest', 'version-invalid'], ['1.0.0', 'version-not-newer'], ['0.9.0', 'version-not-newer']]) {
    const host = fakeRuntime([]);
    await assert.rejects(installUpdate(version, { runtime: host.runtime, storage: { set: async () => {} } }), (error) => error.code === code);
    assert.deepEqual(host.sent, [], 'the host was not asked');
  }
});

test('a task that works right now stops the update', async () => {
  const host = fakeRuntime([]);
  await assert.rejects(installUpdate('1.1.0', {
    runtime: host.runtime,
    storage: { set: async () => {} },
    isBusy: () => true,
  }), (error) => error.code === 'busy');
  assert.deepEqual(host.sent, []);
});

test('the stages of the host are passed on, and the new version is remembered before the reload', async () => {
  const host = fakeRuntime([]);
  const stages = [];
  const stored = {};
  const promise = installUpdate('1.1.0', {
    runtime: host.runtime,
    storage: { set: async (changes) => Object.assign(stored, changes) },
    onProgress: (stage) => stages.push(stage),
  });
  await new Promise((resolve) => setImmediate(resolve));
  host.reply({ type: 'progress', stage: 'downloading' });
  host.reply({ type: 'progress', stage: 'verifying' });
  host.reply({ type: 'progress', stage: 'installing' });
  host.reply({ type: 'progress', stage: 'something else' });
  host.reply({ type: 'update-installed', version: '1.1.0' });
  await promise;
  assert.deepEqual(stages, ['downloading', 'verifying', 'installing'], 'only the stages the panel knows are passed on');
  assert.equal(stored[LAST_UPDATE_KEY].from, '1.0.0');
  assert.equal(stored[LAST_UPDATE_KEY].to, '1.1.0');
  assert.equal(typeof stored[LAST_UPDATE_KEY].at, 'number');
  assert.deepEqual(host.reloaded, [true], 'the extension is reloaded after the update');
});

test('a host that does not know the request is told apart from a failure of the update', async () => {
  const host = fakeRuntime([]);
  const promise = installUpdate('1.1.0', { runtime: host.runtime, storage: { set: async () => {} } });
  await new Promise((resolve) => setImmediate(resolve));
  // The old host answers with the error of its own command check: no code.
  host.reply({ error: 'Expected a nonempty PowerShell command (maximum 16000 characters).' });
  await assert.rejects(promise, (error) => error.code === 'host-too-old');
});

test('a failure of the host keeps its own code, so the panel can say what happened', async () => {
  const host = fakeRuntime([]);
  const promise = installUpdate('1.1.0', { runtime: host.runtime, storage: { set: async () => {} } });
  await new Promise((resolve) => setImmediate(resolve));
  host.reply({ error: 'The download does not match the checksum of the release.', code: 'digest-mismatch' });
  await assert.rejects(promise, (error) => error.code === 'digest-mismatch');
});

test('a host that is not there at all is told apart from a host that refused', async () => {
  const runtime = { connectNative: () => { throw new Error('no host'); }, getManifest: () => ({ version: '1.0.0' }) };
  await assert.rejects(installUpdate('1.1.0', { runtime, storage: { set: async () => {} } }), (error) => error.code === 'host-missing');
});

test('the extension reloads even when the notice cannot be written', async () => {
  // The files are already replaced when the host answers. A storage that
  // refuses the notice must not keep the extension from reloading: the
  // running code would be out of sync with the files on the disk.
  const host = fakeRuntime([]);
  const promise = installUpdate('1.1.0', {
    runtime: host.runtime,
    storage: { set: async () => { throw new Error('the storage is full'); } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  host.reply({ type: 'update-installed', version: '1.1.0' });
  await promise;
  assert.deepEqual(host.reloaded, [true], 'the extension is reloaded');
});

test('a host that never answers ends the request after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = fakeRuntime([]);
  const promise = installUpdate('1.1.0', { runtime: host.runtime, storage: { set: async () => {} } });
  await Promise.resolve();
  t.mock.timers.tick(UPDATE_DEADLINE_MS + 1);
  await assert.rejects(promise, (error) => error.code === 'install-failed');
  assert.deepEqual(host.reloaded, [], 'nothing was reloaded');
});

test('once the host puts the files in place the request is not given up on a timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = fakeRuntime([]);
  const promise = installUpdate('1.1.0', { runtime: host.runtime, storage: { set: async () => {} } });
  await Promise.resolve();
  host.reply({ type: 'progress', stage: 'installing' });
  t.mock.timers.tick(UPDATE_DEADLINE_MS * 3);
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, 'the request is still waiting for the host');
  host.reply({ type: 'update-installed', version: '1.1.0' });
  await promise;
  assert.deepEqual(host.reloaded, [true]);
});

test('a host that goes away while it installs is an interrupted install, not a missing host', async () => {
  const listeners = [];
  const disconnects = [];
  const runtime = {
    connectNative: () => ({
      postMessage() {},
      disconnect() {},
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onDisconnect: { addListener: (fn) => disconnects.push(fn) },
    }),
    getManifest: () => ({ version: '1.0.0' }),
    reload() {},
  };
  const promise = installUpdate('1.1.0', { runtime, storage: { set: async () => {} } });
  await Promise.resolve();
  for (const fn of listeners) fn({ type: 'progress', stage: 'installing' });
  for (const fn of disconnects) fn();
  await assert.rejects(promise, (error) => error.code === 'install-interrupted');
});
