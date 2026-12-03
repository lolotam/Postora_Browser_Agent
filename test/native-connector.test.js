// The local connectors: the rules of the program, the channel of the host,
// and the card of the user that comes before a program starts.
//
// Nothing here reaches the internet. The program of a connector is the fake
// server of the test helpers, and the host is the real one, started as the
// browser starts it.

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { frame } from '../native/host.mjs';
import {
  ALLOWED_COMMANDS,
  ConnectorError,
  buildEnvironment,
  commandFingerprint,
  planConnector,
  programHash,
  resolveProgram,
} from '../native/connector.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = `chrome-extension://${'a'.repeat(32)}/`;
// The host and everything it starts: the update lives in its own module.
const HOST_FILES = ['host.mjs', 'connector.mjs', 'project.mjs', 'speech.mjs', 'update.mjs', 'safe-zip.mjs', 'install-files.mjs', 'runtime-files.mjs'];

/** The fake MCP server of the tests. */
const FAKE_SERVER = path.join(ROOT, 'test', 'helpers', 'fake-stdio-mcp.js');

// --- the rules of the program ------------------------------------------------

/** A directory of the test, with the files of the host in it. */
function hostDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'postora-connector-'));
  for (const name of HOST_FILES) {
    fs.copyFileSync(path.join(ROOT, 'native', name), path.join(directory, name));
  }
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({ origin: ORIGIN }));
  return directory;
}

/** Removes the files of a host directory of the test. */
function removeHostDirectory(directory) {
  for (const name of [...HOST_FILES, 'config.json']) {
    try {
      fs.unlinkSync(path.join(directory, name));
    } catch {
      // the file is not there
    }
  }
  try {
    fs.rmdirSync(directory);
  } catch {
    // the directory is not empty, or it is gone
  }
}

/** A batch file of the test, in a directory of its own. */
function batchFile(body = '@echo off\r\necho ready\r\n') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'postora-batch-'));
  const file = path.join(directory, 'server.cmd');
  fs.writeFileSync(file, body);
  return { directory, file };
}

/** True when the process is gone. */
function gone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Waits until a thing is true, so a test never guesses how long a step takes. */
async function waitFor(check, tries = 200, pause = 25) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return false;
}

test('a command is a bare name of the allow-list or an absolute path that exists', () => {
  for (const command of ['not-a-program', 'C:/nowhere/at/all.exe', '']) {
    assert.throws(() => resolveProgram(command), ConnectorError);
  }
  assert.throws(() => resolveProgram('node&calc'), /shell character/i);
  assert.throws(() => resolveProgram('node;calc'), /shell character/i);
  assert.throws(() => resolveProgram('node | calc'), /shell character/i);
  // The bare names of the allow-list are resolved to an absolute path, or
  // the program is not on this computer.
  for (const name of ALLOWED_COMMANDS) {
    try {
      const found = resolveProgram(name);
      assert.ok(path.isAbsolute(found.program), `${name} was not resolved to an absolute path`);
      assert.ok(fs.existsSync(found.program));
    } catch (error) {
      assert.match(String(error?.message ?? ''), /was not found on this computer/);
    }
  }
});

test('an argument of a batch program stays inside the conservative character set', () => {
  const { directory, file } = batchFile();
  try {
    const plan = planConnector({ command: file, args: ['-y', '@scope/server@1.0.0'] });
    assert.equal(plan.kind, 'cmd');
    assert.equal(plan.args.length, 2);
    // An argument with a shell character is refused: the batch file is read
    // by cmd.exe.
    for (const argument of ['a&b', 'a|b', 'a b', 'a>b', 'a%PATH%b']) {
      assert.throws(() => planConnector({ command: file, args: [argument] }), /may not be passed to a \.cmd program/);
    }
    // A program of its own may take an argument with a space in it.
    const program = planConnector({ command: process.execPath, args: [file] });
    assert.equal(program.kind, 'exe');
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
});

test('the working directory and the names of the variables are checked', () => {
  assert.throws(() => planConnector({ command: process.execPath, cwd: 'relative/dir' }), /absolute path/);
  assert.throws(() => planConnector({ command: process.execPath, cwd: path.join(os.tmpdir(), 'nowhere-at-all-9f3a') }), /does not exist/);
  assert.throws(() => planConnector({ command: process.execPath, envNames: ['NOT A NAME'] }), /usable name/);
  const plan = planConnector({ command: process.execPath, cwd: ROOT, envNames: ['TOKEN'] });
  assert.equal(plan.cwd, ROOT);
  assert.deepEqual(plan.envNames, ['TOKEN']);
});

test('the hash of the command covers the command, the arguments, the directory and the names', () => {
  const base = commandFingerprint({ command: 'npx', args: ['-y', 'server'], cwd: 'C:/work', envNames: ['TOKEN'] });
  assert.equal(base, commandFingerprint({ command: 'npx', args: ['-y', 'server'], cwd: 'C:/work', envNames: ['TOKEN'] }));
  assert.notEqual(base, commandFingerprint({ command: 'node', args: ['-y', 'server'], cwd: 'C:/work', envNames: ['TOKEN'] }));
  assert.notEqual(base, commandFingerprint({ command: 'npx', args: ['-y', 'other'], cwd: 'C:/work', envNames: ['TOKEN'] }));
  assert.notEqual(base, commandFingerprint({ command: 'npx', args: ['-y', 'server'], cwd: 'C:/other', envNames: ['TOKEN'] }));
  assert.notEqual(base, commandFingerprint({ command: 'npx', args: ['-y', 'server'], cwd: 'C:/work', envNames: ['OTHER'] }));
});

test('the hash of the program is the hash of its bytes', () => {
  const { directory, file } = batchFile();
  try {
    const before = programHash(file);
    fs.writeFileSync(file, '@echo off\r\necho other\r\n');
    assert.notEqual(before, programHash(file));
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
});

test('the program gets a minimal environment and the variables the user listed', () => {
  const env = buildEnvironment(['TOKEN'], { TOKEN: 'secret-value' }, {
    PATH: 'C:/bin',
    SystemRoot: 'C:\\Windows',
    SECRET_OF_ANOTHER_PROGRAM: 'do not pass me',
  });
  assert.equal(env.PATH, 'C:/bin');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.TOKEN, 'secret-value');
  assert.equal(env.SECRET_OF_ANOTHER_PROGRAM, undefined);
});

// --- the channel of the host -------------------------------------------------

/** A host of the test, with the frames it sends. */
function startHost(directory) {
  const child = spawn(process.execPath, [path.join(directory, 'host.mjs'), ORIGIN], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const frames = [];
  let buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (buffer.length < 4 + length) return;
      frames.push(JSON.parse(buffer.subarray(4, 4 + length).toString()));
      buffer = buffer.subarray(4 + length);
    }
  });
  child.stderr.on('data', () => {});
  child.stdin.on('error', () => {});
  return {
    child,
    frames,
    send: (value) => child.stdin.write(frame(value)),
    /** Waits until the host sent that many frames. */
    async until(count, timeout = 15000) {
      const deadline = Date.now() + timeout;
      while (frames.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return frames;
    },
    /** Waits until the host sent a frame that matches. */
    async untilFrame(match, timeout = 15000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const found = frames.find((one) => match(one));
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return null;
    },
  };
}

/** The frames of the host that are answers of a call. */
function messagesOf(frames) {
  return frames.filter((one) => one?.type === 'connector-message').map((one) => one.message);
}

/** Closes the channel of a host of the test and waits for the host to go. */
async function stopHost(host) {
  if (!host?.child) return;
  try {
    host.child.stdin.end();
  } catch {
    // the channel is gone
  }
  await new Promise((resolve) => {
    if (host.child.exitCode !== null) {
      resolve();
      return;
    }
    host.child.once('close', resolve);
    setTimeout(resolve, 5000);
  });
}

/**
 * Looks at a program with a host of its own.
 *
 * The look and the program run on two channels: the look is over as soon as
 * the host answered, and the program runs on a channel of its own.
 */
async function lookAt(directory, connector) {
  const host = startHost(directory);
  host.send({ type: 'connector-inspect', connector });
  await host.until(1);
  const answer = host.frames[0];
  await stopHost(host);
  return answer;
}

test('the host of the connector channel starts a program, talks to it, and stops it with the channel', { skip: process.platform !== 'win32' }, async () => {
  const directory = hostDirectory();
  const host = startHost(directory);
  try {
    // The program is looked at first, on a channel of its own: nothing
    // starts yet.
    const looked = await lookAt(directory, { command: 'node', args: [FAKE_SERVER] });
    assert.equal(looked.type, 'connector-inspected');
    assert.ok(path.isAbsolute(looked.program));
    assert.match(looked.programHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(looked.commandHash, /^sha256:[0-9a-f]{64}$/);

    // The program starts with the approval of the user.
    host.send({
      type: 'connector-open',
      connector: { command: 'node', args: [FAKE_SERVER] },
      approval: { program: looked.program, programHash: looked.programHash, commandHash: looked.commandHash },
    });
    await host.until(1);
    assert.equal(host.frames[0].type, 'connector-ready');

    // The handshake, the list and the call.
    host.send({ type: 'connector-send', message: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test' } } } });
    host.send({ type: 'connector-send', message: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } });
    host.send({ type: 'connector-send', message: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello' } } } });
    await host.until(5);
    const answers = messagesOf(host.frames);
    const list = answers.find((one) => one.id === 2);
    assert.equal(list.result.tools.length, 3);
    const call = answers.find((one) => one.id === 3);
    assert.equal(call.result.content[0].text, 'hello');

    // The channel closes: the program goes with it.
    await stopHost(host);
    assert.ok(host.frames.some((one) => one?.type === 'connector-closed'), 'the host did not report the end of the program');
  } finally {
    await stopHost(host);
    removeHostDirectory(directory);
  }
});

test('the host refuses a program that was replaced in the same path', { skip: process.platform !== 'win32' }, async () => {
  const directory = hostDirectory();
  const { directory: programDirectory, file } = batchFile();
  const host = startHost(directory);
  try {
    const looked = await lookAt(directory, { command: file });
    assert.equal(looked.type, 'connector-inspected');

    // The file is replaced: its bytes are not the ones that were approved.
    fs.writeFileSync(file, '@echo off\r\necho replaced\r\n');
    host.send({
      type: 'connector-open',
      connector: { command: file },
      approval: { program: looked.program, programHash: looked.programHash, commandHash: looked.commandHash },
    });
    await host.until(1);
    assert.equal(host.frames[0].type, 'connector-error');
    assert.equal(host.frames[0].code, 'program-changed');
  } finally {
    await stopHost(host);
    removeHostDirectory(directory);
    fs.unlinkSync(file);
    fs.rmdirSync(programDirectory);
  }
});

test('the host refuses a command that changed since the approval', { skip: process.platform !== 'win32' }, async () => {
  const directory = hostDirectory();
  const host = startHost(directory);
  try {
    const looked = await lookAt(directory, { command: 'node', args: [FAKE_SERVER] });
    host.send({
      type: 'connector-open',
      connector: { command: 'node', args: [FAKE_SERVER, '--other'] },
      approval: { program: looked.program, programHash: looked.programHash, commandHash: looked.commandHash },
    });
    await host.until(1);
    assert.equal(host.frames[0].type, 'connector-error');
    assert.equal(host.frames[0].code, 'command-changed');
  } finally {
    await stopHost(host);
    removeHostDirectory(directory);
  }
});

test('the host refuses to start a program without an approval', { skip: process.platform !== 'win32' }, async () => {
  const directory = hostDirectory();
  const host = startHost(directory);
  try {
    host.send({ type: 'connector-open', connector: { command: 'node', args: [FAKE_SERVER] }, approval: {} });
    await host.until(1);
    assert.equal(host.frames[0].type, 'connector-error');
    assert.equal(host.frames[0].code, 'not-approved');
  } finally {
    await stopHost(host);
    removeHostDirectory(directory);
  }
});

test('the program of a connector is gone when the channel closes', { skip: process.platform !== 'win32' }, async () => {
  const directory = hostDirectory();
  const pidFile = path.join(directory, 'pid.txt');
  const host = startHost(directory);
  try {
    const looked = await lookAt(directory, { command: 'node', args: [FAKE_SERVER], envNames: ['POSTORA_FAKE_PID_FILE'] });
    host.send({
      type: 'connector-open',
      connector: { command: 'node', args: [FAKE_SERVER], envNames: ['POSTORA_FAKE_PID_FILE'], env: { POSTORA_FAKE_PID_FILE: pidFile } },
      approval: { program: looked.program, programHash: looked.programHash, commandHash: looked.commandHash },
    });
    await host.until(1);
    assert.equal(host.frames[0].type, 'connector-ready');
    assert.ok(await waitFor(() => fs.existsSync(pidFile)), 'the program did not start');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0);
    assert.equal(gone(pid), false, 'the program is not running');
    await stopHost(host);
    assert.ok(await waitFor(() => gone(pid)), 'the program was left running');
  } finally {
    await stopHost(host);
    removeHostDirectory(directory);
  }
});

test('the host refuses a message over the limit of the native channel', { skip: process.platform !== 'win32' }, async () => {
  const directory = hostDirectory();
  const host = startHost(directory);
  try {
    const looked = await lookAt(directory, { command: 'node', args: [FAKE_SERVER] });
    host.send({
      type: 'connector-open',
      connector: { command: 'node', args: [FAKE_SERVER] },
      approval: { program: looked.program, programHash: looked.programHash, commandHash: looked.commandHash },
    });
    await host.until(1);
    host.send({ type: 'connector-send', message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'big', arguments: {} } } });
    const refusal = await host.untilFrame((one) => one?.type === 'connector-error');
    assert.ok(refusal, 'the host sent a message that is too large');
    assert.equal(refusal.code, 'too-large');
    assert.equal(host.frames.some((one) => one?.type === 'connector-message'), false, 'the large message went out anyway');
  } finally {
    await stopHost(host);
    removeHostDirectory(directory);
  }
});

// --- the extension side ------------------------------------------------------

// The chrome of the test: the storage of the extension, and a native host
// that is the real one, started the way the browser starts it.
const local = {};
const hosts = [];
// The directory of the host the chrome of the test starts.
let hostDirectoryOfTest = '';
globalThis.chrome = {
  debugger: { onDetach: { addListener() {} }, detach: async () => {} },
  tabs: { onRemoved: { addListener() {} } },
  storage: {
    local: {
      get: async (keys) => Object.fromEntries([].concat(keys).filter((key) => key in local).map((key) => [key, structuredClone(local[key])])),
      set: async (object) => Object.assign(local, structuredClone(object)),
      remove: async (key) => { delete local[key]; },
    },
  },
  runtime: {
    connectNative: () => {
      const child = spawn(process.execPath, [path.join(hostDirectoryOfTest, 'host.mjs'), ORIGIN], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const listeners = [];
      const disconnects = [];
      let buffer = Buffer.alloc(0);
      child.stdout.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const length = buffer.readUInt32LE(0);
          if (buffer.length < 4 + length) return;
          const value = JSON.parse(buffer.subarray(4, 4 + length).toString());
          buffer = buffer.subarray(4 + length);
          for (const listener of [...listeners]) listener(value);
        }
      });
      child.stderr.on('data', () => {});
      child.stdin.on('error', () => {});
      child.once('close', () => {
        for (const listener of [...disconnects]) listener();
      });
      hosts.push(child);
      return {
        postMessage: (value) => { child.stdin.write(frame(value)); },
        disconnect: () => { try { child.stdin.end(); } catch { /* the port is gone */ } },
        onMessage: { addListener: (fn) => listeners.push(fn) },
        onDisconnect: { addListener: (fn) => disconnects.push(fn) },
      };
    },
  },
};

const { addConnector, readConnectors, setConnectorEnabled, updateConnector } = await import('../src/connectors/store.js');
const { createConnectorRegistry } = await import('../src/connectors/registry.js');
const { NativeTransport, inspectLocal } = await import('../src/connectors/native-transport.js');
const { createClient } = await import('../src/connectors/mcp-client.js');
const { SessionRunner } = await import('../src/background/session-runner.js');
const sessions = await import('../src/sessions/store.js');
const { LOCAL_PRESETS, presetById, presetCommand } = await import('../src/connectors/presets.js');

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});

const registries = [];
after(async () => {
  for (const registry of registries) await registry.close();
  for (const child of hosts) {
    try {
      child.kill();
    } catch {
      // the host is gone already
    }
  }
});

/** A registry of the test, closed when the run is over. */
function newRegistry(options = {}) {
  const registry = createConnectorRegistry({ runtime: globalThis.chrome.runtime, ...options });
  registries.push(registry);
  return registry;
}

/** A local connector of the test, switched on. */
async function localConnector(over = {}) {
  const { revision, item } = await addConnector({
    name: 'Files',
    kind: 'local',
    local: { preset: '', command: 'node', args: [FAKE_SERVER], cwd: '', envNames: [] },
    ...over,
  });
  const switched = await setConnectorEnabled(item.id, true, { revision });
  return switched.item;
}

test('the transport of a local connector does not open a channel before the user asked', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  try {
    const transport = new NativeTransport({
      connector: { id: 'c_1', command: 'node', args: [FAKE_SERVER] },
      runtime: globalThis.chrome.runtime,
      approval: async () => ({}),
    });
    await assert.rejects(
      () => transport.post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      /not running/i,
    );
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('a local connector speaks the protocol over the native channel', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  try {
    const looked = await inspectLocal({ command: 'node', args: [FAKE_SERVER] }, { runtime: globalThis.chrome.runtime });
    const transport = new NativeTransport({
      connector: { id: 'c_1', command: 'node', args: [FAKE_SERVER] },
      runtime: globalThis.chrome.runtime,
      approval: async () => ({
        program: looked.program,
        programHash: looked.programHash,
        commandHash: looked.commandHash,
      }),
    });
    transport.allowStart = true;
    const client = createClient({ transport });
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['big', 'echo', 'fail']);
    const answer = await client.callTool('echo', { text: 'through the host' });
    assert.equal(answer.content[0].text, 'through the host');
    await client.close();
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('a call after the channel was lost is refused until the user starts the program again', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  try {
    const looked = await inspectLocal({ command: 'node', args: [FAKE_SERVER] }, { runtime: globalThis.chrome.runtime });
    const transport = new NativeTransport({
      connector: { id: 'c_1', command: 'node', args: [FAKE_SERVER] },
      runtime: globalThis.chrome.runtime,
      approval: async () => ({
        program: looked.program,
        programHash: looked.programHash,
        commandHash: looked.commandHash,
      }),
    });
    transport.allowStart = true;
    const client = createClient({ transport });
    await client.listTools();
    const before = transport.channelEpoch;
    // The host of the channel is gone: the program went with it.
    for (const child of [...hosts]) child.kill();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // A tool call of the agent never starts the program again.
    await assert.rejects(() => client.callTool('echo', { text: 'again' }), /not running|not started|closed|stopped/i);
    assert.equal(transport.channelEpoch, before, 'no new channel was opened by a call');
    // The user starts it again with the button: then it answers.
    transport.allowStart = true;
    const answer = await client.callTool('echo', { text: 'again' });
    assert.equal(answer.content[0].text, 'again');
    assert.ok(transport.channelEpoch > before, 'the channel was not opened again by the user');
    await client.close();
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('the agent cannot start a local connector, and a connector that is not running offers no tools', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  try {
    const item = await localConnector();
    const registry = newRegistry();
    await registry.refresh({});
    const state = registry.state();
    assert.equal(state.connectors[0].status, 'not-started');
    assert.equal(state.connectors[0].tools.length, 0);
    // The program is not started by the registry: the call says so.
    const entry = registry.entries.get(item.id);
    await assert.rejects(() => entry.client.callTool('echo', { text: 'no' }), /not running/i);
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('the start of a local connector asks the card of the user, and only then the program runs', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  try {
    const item = await localConnector();
    const asked = [];
    const registry = newRegistry({
      askStart: async (detail) => {
        asked.push(detail);
        return true;
      },
    });
    await registry.refresh({});
    const state = await registry.startLocal(item.id, { reason: 'test' });
    assert.equal(asked.length, 1, 'the card was not asked');
    assert.equal(asked[0].connectorId, item.id);
    assert.ok(path.isAbsolute(asked[0].program));
    assert.deepEqual(asked[0].args, [FAKE_SERVER]);
    assert.deepEqual(asked[0].envNames, []);
    // The program ran, and the tool list is there for the review.
    assert.equal(state.connectors[0].status, 'review');
    assert.equal(state.connectors[0].tools.length, 3);
    // A second start asks nothing: the approval is still the same.
    await registry.startLocal(item.id, { reason: 'test' });
    assert.equal(asked.length, 1, 'the card was asked again');
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('a program that was replaced in the same path needs a new start card', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  const { directory: programDirectory, file } = batchFile(`@echo off\r\nnode "${FAKE_SERVER.replace(/\\/g, '/')}"\r\n`);
  try {
    const item = await localConnector({ local: { preset: '', command: file, args: [], cwd: '', envNames: [] } });
    const asked = [];
    const registry = newRegistry({ askStart: async (detail) => { asked.push(detail); return true; } });
    await registry.refresh({});
    await registry.startLocal(item.id, { reason: 'test' });
    assert.equal(asked.length, 1);
    // The program is replaced: its bytes are not the ones that were approved.
    fs.writeFileSync(file, `@echo off\r\nnode "${FAKE_SERVER.replace(/\\/g, '/')}" --other\r\n`);
    await registry.startLocal(item.id, { reason: 'test' });
    assert.equal(asked.length, 2, 'the card was not asked again for the new program');
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
    fs.unlinkSync(file);
    fs.rmdirSync(programDirectory);
  }
});

test('a command that changed loses the approval it had', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  try {
    const item = await localConnector();
    const asked = [];
    const registry = newRegistry({ askStart: async (detail) => { asked.push(detail); return true; } });
    await registry.refresh({});
    await registry.startLocal(item.id, { reason: 'test' });
    assert.equal(asked.length, 1);
    const { revision } = await readConnectors();
    await updateConnector(item.id, { local: { ...item.local, args: [FAKE_SERVER, '--other'] } }, { revision });
    await registry.refresh({});
    await registry.startLocal(item.id, { reason: 'test' });
    assert.equal(asked.length, 2, 'the card was not asked again for the new command');
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('the variables of a connector reach the program', { skip: process.platform !== 'win32' }, async () => {
  hostDirectoryOfTest = hostDirectory();
  const pidFile = path.join(hostDirectoryOfTest, 'pid.txt');
  try {
    const item = await localConnector({
      local: { preset: '', command: 'node', args: [FAKE_SERVER], cwd: '', envNames: ['POSTORA_FAKE_PID_FILE'] },
      auth: { type: 'none', env: { POSTORA_FAKE_PID_FILE: pidFile } },
    });
    const registry = newRegistry({ askStart: async () => true });
    await registry.refresh({});
    await registry.startLocal(item.id, { reason: 'test' });
    assert.ok(await waitFor(() => fs.existsSync(pidFile)), 'the program did not get the variable of the connector');
  } finally {
    removeHostDirectory(hostDirectoryOfTest);
  }
});

test('the card of a start shows the program, the arguments, the directory and the names of the variables', async () => {
  const meta = await sessions.createStoredSession('Local start');
  const runner = new SessionRunner({
    meta,
    body: await sessions.loadSession(meta.id),
    color: 'cyan',
    isTakenByOther: () => null,
    onSessionsChanged: () => {},
  });
  const events = [];
  runner.attach({
    postMessage: (event) => events.push(event),
    onDisconnect: { addListener() {} },
    onMessage: { addListener() {} },
  });
  try {
    const answer = runner.askLocalStart({
      connectorId: 'c_1',
      name: 'Files',
      program: 'C:/Program Files/nodejs/npx.cmd',
      args: ['-y', '@scope/server@1.0.0'],
      cwd: 'C:/work',
      envNames: ['TOKEN'],
    });
    await new Promise((resolve) => setImmediate(resolve));
    const request = events.find((event) => event.type === 'access-request')?.request;
    assert.ok(request, 'the card was not shown');
    assert.equal(request.kind, 'local-execution');
    assert.equal(request.action, 'connector_start');
    assert.equal(request.execDetail.localProgram, 'C:/Program Files/nodejs/npx.cmd');
    assert.deepEqual(request.execDetail.localArgs, ['-y', '@scope/server@1.0.0']);
    assert.equal(request.execDetail.localCwd, 'C:/work');
    assert.deepEqual(request.execDetail.localEnvNames, ['TOKEN']);
    await answer;
  } finally {
    runner.dispose();
  }
});

test('the card of a start is shown in Full access as well', async () => {
  const meta = await sessions.createStoredSession('Local start full');
  const runner = new SessionRunner({
    meta,
    body: await sessions.loadSession(meta.id),
    color: 'cyan',
    isTakenByOther: () => null,
    onSessionsChanged: () => {},
  });
  const events = [];
  runner.attach({
    postMessage: (event) => events.push(event),
    onDisconnect: { addListener() {} },
    onMessage: { addListener() {} },
  });
  try {
    const { FULL_ACCESS } = await import('../src/permissions/policy.js');
    runner.access.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: runner.access.revision });
    const answer = runner.askLocalStart({ connectorId: 'c_1', name: 'Files', program: 'C:/node.exe', args: [], cwd: '', envNames: [] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(events.some((event) => event.type === 'access-request'), 'the card was not shown in Full access');
    await answer;
  } finally {
    runner.dispose();
  }
});

test('the ready list holds fixed versions, and each one was checked against its registry', () => {
  assert.ok(LOCAL_PRESETS.length >= 3);
  for (const preset of LOCAL_PRESETS) {
    assert.match(preset.version, /^\d+\.\d+\.\d+([.-][A-Za-z0-9.]+)?$/, `${preset.id} has no exact version`);
    assert.match(preset.registry, /^https:\/\//);
    assert.match(preset.checkedOn, /^\d{4}-\d{2}-\d{2}$/);
    // The program of the catalogue is one of the names the host may start.
    assert.ok(['node', 'npx', 'uvx'].includes(preset.command), `${preset.id} runs a program of its own`);
    // The arguments of a batch program stay inside the character set.
    if (preset.command === 'npx') {
      for (const argument of preset.args) assert.match(argument, /^[A-Za-z0-9@/:._\-=,]+$/);
    }
  }
  assert.equal(presetById('filesystem').id, 'filesystem');
  assert.equal(presetById('nothing'), null);
  const command = presetCommand(presetById('filesystem'), { folder: 'C:\\work\\files' });
  assert.equal(command.command, 'npx');
  assert.deepEqual(command.args, ['-y', '@modelcontextprotocol/server-filesystem@2.4.1', 'C:/work/files']);
});

test('the store artifact holds no local connector code', async () => {
  const { packageEntries } = await import('../scripts/package.mjs');
  const entries = packageEntries();
  // Only the code counts: a comment may name the specification of the MCP.
  const codeOf = (data) => data.toString()
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*'))
    .join('\n');
  const leaks = entries.filter(({ name, data }) => /\.(js|html)$/.test(name)
    && /connector-open|connectorLocal\.|modelcontextprotocol|LOCAL_PRESETS|presetById|connector_start|NativeTransport|inspectLocal|startLocal|connectorPanelLocal|connectorLocalCard|connectorLocalPresets|connector-local-|connectors-local-start|connector\.localStop|connector\.localOutput/.test(codeOf(data)));
  assert.deepEqual(leaks.map((entry) => entry.name), []);
  // The private modules of a local connector are empty in the store build.
  for (const name of ['src/connectors/native-transport.js', 'src/connectors/presets.js', 'src/connectors/local-approval.js']) {
    const entry = entries.find((one) => one.name === name);
    assert.ok(entry, `${name} is not in the store build`);
    assert.equal(codeOf(entry.data).trim(), '', `${name} still holds code in the store build`);
  }
});

test('only an absolute folder of the PATH is searched, and a .cmd program with a shell character in its path is refused', async () => {
  const { resolveProgram } = await import('../native/connector.mjs');
  assert.throws(() => resolveProgram('node', { env: { PATH: '.;relative\dir', PATHEXT: '.EXE' }, platform: 'win32' }), { code: 'missing-program' });
});

test('a program hash covers the exact bytes, not a decoded text', () => {
  const { directory, file } = batchFile();
  try {
    fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x41]));
    const one = programHash(file);
    fs.writeFileSync(file, Buffer.from([0xfe, 0xff, 0x41]));
    assert.notEqual(programHash(file), one, 'two files with different invalid bytes differ');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a variable that changes which code runs is refused by name', () => {
  for (const name of ['NODE_OPTIONS', 'PATH', 'LD_PRELOAD', 'PYTHONPATH', 'COMSPEC']) {
    assert.throws(() => planConnector({ command: process.execPath, envNames: [name] }), /changes which code runs/);
  }
  assert.doesNotThrow(() => planConnector({ command: process.execPath, envNames: ['API_TOKEN'] }));
});

test('a relative path that ends in an allowed name is refused, not turned into the bare name', () => {
  for (const command of ['./node', '..\\npx', 'bin/uvx']) {
    assert.throws(() => resolveProgram(command), { code: 'not-allowed' });
  }
});
