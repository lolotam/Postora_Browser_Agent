import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { frame, validateCommand } from '../native/host.mjs';
import { HOST_MANIFEST_NAME, HOST_NAME, registerHost } from '../native/install-files.mjs';
import { runNativeCommand } from '../src/native/client.js';
import { AccessAuthority, FULL_ACCESS } from '../src/permissions/policy.js';
import { createToolExecutor } from '../src/agent/tools.js';

// The host and everything it starts: the update lives in its own module.
const HOST_FILES = ['host.mjs', 'connector.mjs', 'project.mjs', 'speech.mjs', 'update.mjs', 'safe-zip.mjs', 'install-files.mjs', 'runtime-files.mjs'];

function mockRuntime() {
  const messages = [], replies = [], disconnects = [];
  let closed = 0;
  const port = {
    postMessage: (value) => messages.push(value),
    disconnect: () => { closed += 1; },
    onMessage: { addListener: (fn) => replies.push(fn) },
    onDisconnect: { addListener: (fn) => disconnects.push(fn) },
  };
  return { connectNative: () => port, messages, replies, disconnects, get closed() { return closed; } };
}

test('native client sends an exact command and disconnects after the result', async () => {
  const runtime = mockRuntime();
  const args = { command: "Write-Output 'fixture-only'" };
  const result = runNativeCommand(args, { runtime });
  assert.deepEqual(runtime.messages, [{ type: 'run', ...args }]);
  runtime.replies[0]({ exitCode: 0, output: 'fixture-only' });
  assert.equal((await result).exitCode, 0);
  assert.equal(runtime.closed, 1);
});

test('Stop disconnects the native command; late responses cannot complete it', async () => {
  const runtime = mockRuntime();
  const abort = new AbortController();
  const result = runNativeCommand({ command: 'Start-Sleep 30' }, { runtime, signal: abort.signal });
  abort.abort();
  runtime.replies[0]({ exitCode: 0, output: 'late' });
  await assert.rejects(result, /stopped/);
  assert.equal(runtime.closed, 1);
});

test('a missing native host produces an actionable error', async () => {
  const runtime = mockRuntime();
  const result = runNativeCommand({ command: 'Get-Date' }, { runtime });
  runtime.disconnects[0]();
  await assert.rejects(result, /node native\/install.mjs/);
});

test('terminal commands require authority and respect denial before connecting', async () => {
  const access = new AccessAuthority({ sessionId: 'native-denied', onRequest: (request) => {
    access.respondApproval({ id: request.id, sessionId: request.sessionId, revision: request.revision, decision: 'deny' });
  } });
  for (const authority of [null, access]) {
    const execute = createToolExecutor({}, { access: authority });
    const result = await execute('run_terminal', { command: 'Write-Output fixture' });
    assert.equal(result.isError, true);
    assert.match(result.output, /no access authority|not allow/);
  }
});

test('Ask first asks before a native command and runs it once allowed, while Full access runs it without a card', async () => {
  const runtime = mockRuntime();
  const previous = globalThis.chrome;
  globalThis.chrome = { runtime };
  const asked = [];
  const access = new AccessAuthority({ sessionId: 'native-full', onRequest: (request) => asked.push(request) });
  try {
    const result = createToolExecutor({}, { access })('run_terminal', { command: 'Write-Output fixture' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked.length, 1, 'a card is shown in Ask first');
    assert.equal(runtime.messages.length, 0, 'nothing runs before the answer');
    access.respondApproval({ id: asked[0].id, sessionId: 'native-full', revision: asked[0].revision, decision: 'allow' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runtime.messages.length, 1);
    runtime.replies[0]({ exitCode: 0, output: 'fixture' });
    assert.equal((await result).isError, undefined);

    access.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: access.revision });
    const fullResult = createToolExecutor({}, { access })('run_terminal', { command: 'Write-Output full' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked.length, 1, 'no new card is shown in Full access');
    assert.equal(runtime.messages.length, 2);
    runtime.replies[1]({ exitCode: 0, output: 'full' });
    assert.equal((await fullResult).isError, undefined);
  } finally {
    globalThis.chrome = previous;
  }
});

test('native command validation rejects invalid limits, directories and empty commands', () => {
  for (const value of [{}, { type: 'run', command: '' }, { type: 'run', command: 'x', timeout_ms: 60001 }, { type: 'run', command: 'x', cwd: 'relative' }]) {
    assert.throws(() => validateCommand(value));
  }
});

// Exercise the actual binary framing and PowerShell process with synthetic data,
// without reading personal files, clipboard contents, credentials, or accounts.
test('Windows native host executes framed commands, reports failures, and times out', { skip: process.platform !== 'win32' }, async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'postora-host-test-'));
  const origin = `chrome-extension://${'a'.repeat(32)}/`;
  for (const name of HOST_FILES) {
    fs.copyFileSync(new URL(`../native/${name}`, import.meta.url), path.join(temporary, name));
  }
  fs.writeFileSync(path.join(temporary, 'config.json'), JSON.stringify({ origin }));
  const run = (message, caller = origin) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(temporary, 'host.mjs'), caller], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = Buffer.alloc(0);
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Native host test timed out')); }, 15000);
    child.on('error', reject);
    child.stdout.on('data', (chunk) => {
      output = Buffer.concat([output, chunk]);
      if (output.length < 4 || output.length < 4 + output.readUInt32LE(0)) return;
      clearTimeout(timeout);
      resolve(JSON.parse(output.subarray(4).toString()));
      child.stdin.end();
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (!output.length) resolve({ rejected: code !== 0 });
    });
    child.stdin.on('error', () => {});
    // Send the header in pieces, like a real pipe is allowed to do.
    const bytes = frame(message);
    child.stdin.write(bytes.subarray(0, 2));
    child.stdin.write(bytes.subarray(2));
  });
  try {
    const success = await run({ type: 'run', command: "Write-Output 'fixture-secret-123'; Write-Output 'اختبار'" });
    assert.equal(success.exitCode, 0);
    assert.match(success.output, /fixture-secret-123/);
    assert.match(success.output, /اختبار/);
    assert.notEqual((await run({ type: 'run', command: "throw 'fixture-error'" })).exitCode, 0);
    assert.equal((await run({ type: 'run', command: 'Start-Sleep 10', timeout_ms: 1000 })).timedOut, true);
    assert.equal((await run({ type: 'run', command: "Write-Output ('x' * 70000)" })).truncated, true);
    assert.equal((await run({ type: 'run', command: 'Write-Output never' }, `chrome-extension://${'b'.repeat(32)}/`)).rejected, true);
    const child = spawn(process.execPath, [path.join(temporary, 'host.mjs'), origin], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.stdin.write(frame({ type: 'run', command: 'Set-Content -LiteralPath command-pid.txt -Value $PID; Start-Sleep 10', cwd: temporary }));
    const pidFile = path.join(temporary, 'command-pid.txt');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // Always close the pipe, including a failed startup, so the fixture cannot
    // leave a native command running after the test.
    child.stdin.end();
    await closed;
    assert.ok(fs.existsSync(pidFile), 'PowerShell did not start');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    fs.unlinkSync(pidFile);
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'Closing the native port left PowerShell running');
  } finally {
    // Only known files from this test; never recursively delete a computed path.
    for (const name of HOST_FILES) {
      fs.unlinkSync(path.join(temporary, name));
    }
    fs.unlinkSync(path.join(temporary, 'config.json'));
    fs.rmdirSync(temporary);
  }
});

// The stream protocol of the native host: a chunk can carry more than one
// frame, and a frame that is too large is refused instead of buffered.
test('Windows native host handles coalesced stream frames and refuses an oversized one', { skip: process.platform !== 'win32' }, async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'postora-host-stream-'));
  const origin = `chrome-extension://${'a'.repeat(32)}/`;
  const copied = [...HOST_FILES, 'nemotron.mjs', 'speech-stream.mjs'];
  for (const name of copied) fs.copyFileSync(new URL(`../native/${name}`, import.meta.url), path.join(temporary, name));
  fs.writeFileSync(path.join(temporary, 'config.json'), JSON.stringify({ origin }));
  const child = spawn(process.execPath, [path.join(temporary, 'host.mjs'), origin], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const frames = [];
  let output = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    output = Buffer.concat([output, chunk]);
    while (output.length >= 4) {
      const length = output.readUInt32LE(0);
      if (output.length < 4 + length) return;
      frames.push(JSON.parse(output.subarray(4, 4 + length).toString()));
      output = output.subarray(4 + length);
    }
  });
  child.stdin.on('error', () => {});
  try {
    const open = frame({ type: 'speech-stream-open', protocol: 1, modelId: 'local-nemotron', captureId: 'cap1' });
    const feed = frame({ type: 'speech-stream-feed', captureId: 'cap1', phraseId: 0, seq: 0, samples: Buffer.from([0, 0, 0, 0]).toString('base64') });
    // Both frames in one write: the second one must not be lost.
    child.stdin.write(Buffer.concat([open, feed]));
    const deadline = Date.now() + 15000;
    while (frames.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(frames.length >= 2, `the frame after the opening one was handled: ${JSON.stringify(frames)}`);

    frames.length = 0;
    // A frame that is larger than a stream frame may be is refused.
    child.stdin.write(frame({ type: 'speech-stream-feed', captureId: 'cap1', phraseId: 0, seq: 1, samples: 'A'.repeat(40 * 1024) }));
    const second = Date.now() + 15000;
    while (frames.length < 1 && Date.now() < second) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(frames[0]?.type, 'error');
    assert.match(String(frames[0]?.error), /maximum size/i);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
    for (const name of [...copied, 'config.json']) fs.unlinkSync(path.join(temporary, name));
    fs.rmdirSync(temporary);
  }
});

test('registerHost registers Perplexity Comet and copies manifest when Perplexity directory exists', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'postora-register-host-'));
  const origin = `chrome-extension://${'a'.repeat(32)}/`;
  const manifestPath = path.join(temporary, HOST_MANIFEST_NAME);
  const manifestBody = JSON.stringify({ name: HOST_NAME });
  fs.writeFileSync(manifestPath, manifestBody);
  const withoutPerplexity = path.join(temporary, 'without-perplexity');
  const withPerplexity = path.join(temporary, 'with-perplexity');
  const perplexityRoot = path.join(withPerplexity, 'Perplexity');
  fs.mkdirSync(withoutPerplexity, { recursive: true });
  fs.mkdirSync(perplexityRoot, { recursive: true });
  const calls = [];
  const fakeSpawn = (command, args) => {
    calls.push([command, args]);
    return { status: 0 };
  };
  try {
    registerHost(origin, manifestPath, { localAppData: withPerplexity, spawn: fakeSpawn });
    const expectedKeys = [
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Perplexity\\Comet\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Comet\\NativeMessagingHosts\\${HOST_NAME}`,
    ];
    assert.deepEqual(calls.map(([command, args]) => [command, args[1]]), expectedKeys.map((key) => ['reg.exe', key]));
    const copiedManifest = path.join(perplexityRoot, 'NativeMessagingHosts', HOST_MANIFEST_NAME);
    assert.equal(fs.readFileSync(copiedManifest, 'utf8'), manifestBody);

    calls.length = 0;
    registerHost(origin, manifestPath, { localAppData: withoutPerplexity, spawn: fakeSpawn });
    assert.equal(calls.length, 5);
    assert.equal(fs.existsSync(path.join(withoutPerplexity, 'Perplexity')), false);
  } finally {
    const copiedManifest = path.join(perplexityRoot, 'NativeMessagingHosts', HOST_MANIFEST_NAME);
    if (fs.existsSync(copiedManifest)) fs.unlinkSync(copiedManifest);
    const hostsDir = path.join(perplexityRoot, 'NativeMessagingHosts');
    if (fs.existsSync(hostsDir)) fs.rmdirSync(hostsDir);
    if (fs.existsSync(perplexityRoot)) fs.rmdirSync(perplexityRoot);
    if (fs.existsSync(withPerplexity)) fs.rmdirSync(withPerplexity);
    if (fs.existsSync(withoutPerplexity)) fs.rmdirSync(withoutPerplexity);
    if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
    fs.rmdirSync(temporary);
  }
});
