// The update of the private build, from the side of the host.
//
// Nothing here reaches the network: the fetches are replaced, the archives
// are made here, and every refusal is checked. The rule is one rule: the host
// trusts nothing that comes from outside, and it changes nothing until
// everything has been checked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { zip } from '../scripts/package.mjs';
import {
  acquireLock,
  assetName,
  assertAllowedUrl,
  backupHostFiles,
  cleanBackups,
  downloadRelease,
  downloadUrl,
  expectedDigest,
  hostFilesToReplace,
  installUpdate,
  isNewerVersion,
  parseVersion,
  readInstalledManifest,
  readJournal,
  recoverFromJournal,
  recoverPendingUpdate,
  releaseApiUrl,
  restoreHostFiles,
  swapExtension,
  UPDATE_ERROR_CODES,
  validateStaging,
  validateTarget,
  writeJournal,
} from '../native/update.mjs';
import { extractZip, readEntries } from '../native/safe-zip.mjs';

const KEY = 'not-a-real-key-0000';
const MANIFEST = { name: 'Postora', version: '1.0.0', key: KEY };

// ---------- archives made here ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A ZIP archive with the names and the attributes a test needs. */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    const method = entry.method ?? 8;
    const body = method === 0 ? raw : zlib.deflateRawSync(raw);
    const crc = entry.crc ?? crc32(raw);
    // The size the archive says, which a test may make smaller than the
    // bytes really are.
    const declared = entry.declaredSize ?? raw.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.madeBy ?? 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(entry.external ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// ---------- answers made here ----------

function answer({ status = 200, headers = {}, body = Buffer.alloc(0) } = {}) {
  const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
    body: (async function* () { if (body.length) yield body; })(),
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    json: async () => JSON.parse(body.toString('utf8')),
  };
}

function fetcher(answers) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const next = answers.shift();
    if (!next) throw new Error('The fetch was called more than the test allows.');
    return next;
  };
  return { impl, calls };
}

function temporary(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A folder that holds an unpacked extension, the way the installer leaves it. */
function extensionFolder(directory, manifest = MANIFEST) {
  fs.mkdirSync(path.join(directory, 'native'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'src', 'background'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(directory, 'native', 'host.mjs'), '// the host');
  fs.writeFileSync(path.join(directory, 'src', 'background', 'service-worker.js'), '// the worker');
  return directory;
}

/**
 * The real host, started the way the browser starts it, with one request and
 * the answer it gives.
 */
function askHost(directory, origin, message) {
  for (const name of ['host.mjs', 'connector.mjs', 'project.mjs', 'speech.mjs', 'update.mjs', 'safe-zip.mjs', 'install-files.mjs', 'runtime-files.mjs']) {
    fs.copyFileSync(new URL(`../native/${name}`, import.meta.url), path.join(directory, name));
  }
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({ origin }));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(directory, 'host.mjs'), origin], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = Buffer.alloc(0);
    const timer = setTimeout(() => { child.kill(); reject(new Error('The host did not answer.')); }, 15000);
    child.stdout.on('data', (chunk) => {
      output = Buffer.concat([output, chunk]);
      if (output.length < 4 || output.length < 4 + output.readUInt32LE(0)) return;
      clearTimeout(timer);
      const answer = JSON.parse(output.subarray(4, 4 + output.readUInt32LE(0)).toString());
      child.kill();
      resolve(answer);
    });
    child.on('error', reject);
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([header, body]));
  });
}

// ---------- the address of the release ----------

test('the host builds the address of the release itself, and refuses anything else', () => {
  assert.equal(downloadUrl('0.6.0'), 'https://github.com/lolotam/Postora_Browser_Agent/releases/download/v0.6.0/postora-private-v0.6.0.zip');
  assert.equal(downloadUrl(' 0.6.0 '), downloadUrl('0.6.0'), 'the version is written down before it is used');
  assert.equal(assetName('0.6.0'), 'postora-private-v0.6.0.zip');
  assert.equal(releaseApiUrl('0.6.0'), 'https://api.github.com/repos/lolotam/Postora_Browser_Agent/releases/tags/v0.6.0');
  for (const value of ['../evil', '0.6.0/../../x', 'v0.6.0', '0.6', 'latest', '', null, '01.2.3', '0.6.0-beta']) {
    assert.throws(() => downloadUrl(value), (error) => error.code === 'version-invalid', `downloadUrl accepted ${value}`);
  }
});

test('a redirect may only lead to the hosts of GitHub, and only over HTTPS', () => {
  assert.ok(assertAllowedUrl('https://objects.githubusercontent.com/signed/asset.zip'));
  assert.ok(assertAllowedUrl('https://release-assets.githubusercontent.com/asset.zip'));
  assert.throws(() => assertAllowedUrl('http://objects.githubusercontent.com/a'), (error) => error.code === 'download-failed');
  assert.throws(() => assertAllowedUrl('https://evil.test/a.zip'), (error) => error.code === 'download-failed');
  assert.throws(() => assertAllowedUrl('https://github.com/other/repo/releases/download/v1/a.zip'), (error) => error.code === 'download-failed');
  assert.throws(() => assertAllowedUrl('https://github.com/lolotam/Postora_Browser_Agent'), (error) => error.code === 'download-failed');
});

test('the download follows the redirect of GitHub by hand, and stops where it must', async () => {
  const asset = Buffer.from('the private build');
  const { impl, calls } = fetcher([
    answer({ status: 302, headers: { location: 'https://objects.githubusercontent.com/signed/asset.zip' } }),
    answer({ status: 200, body: asset }),
  ]);
  const bytes = await downloadRelease('0.6.0', { fetchImpl: impl });
  assert.equal(bytes.toString(), 'the private build');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, downloadUrl('0.6.0'));
  assert.equal(calls[0].options.redirect, 'manual', 'the redirect is not followed by the network stack');
  assert.equal(calls[0].options.credentials, 'omit', 'no cookie is carried');
});

test('a redirect to another host, and a redirect that never ends, are refused', async () => {
  const other = fetcher([answer({ status: 302, headers: { location: 'https://evil.test/asset.zip' } })]);
  await assert.rejects(downloadRelease('0.6.0', { fetchImpl: other.impl }), (error) => error.code === 'download-failed');

  const endless = fetcher(Array.from({ length: 6 }, () => answer({ status: 302, headers: { location: 'https://objects.githubusercontent.com/a' } })));
  await assert.rejects(downloadRelease('0.6.0', { fetchImpl: endless.impl }), (error) => error.code === 'download-failed');
});

test('a file that is bigger than the limit is refused, and a file that fits is not', async () => {
  const tooBig = fetcher([answer({ status: 200, headers: { 'content-length': '70000000' } })]);
  await assert.rejects(downloadRelease('0.6.0', { fetchImpl: tooBig.impl }), (error) => error.code === 'download-failed');

  const big = fetcher([answer({ status: 200, body: Buffer.alloc(1024) })]);
  const bytes = await downloadRelease('0.6.0', { fetchImpl: big.impl, maxBytes: 2048 });
  assert.equal(bytes.length, 1024);

  const over = fetcher([answer({ status: 200, body: Buffer.alloc(4096) })]);
  await assert.rejects(downloadRelease('0.6.0', { fetchImpl: over.impl, maxBytes: 1024 }), (error) => error.code === 'download-failed');
});

test('the time of the download is for the whole download, redirects included', async () => {
  const { impl, calls } = fetcher([
    answer({ status: 302, headers: { location: 'https://objects.githubusercontent.com/a' } }),
    answer({ status: 200, body: Buffer.from('the private build') }),
  ]);
  const bytes = await downloadRelease('0.6.0', { fetchImpl: impl, timeoutMs: 60000 });
  assert.equal(bytes.toString(), 'the private build');
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.options.signal, 'every request of the download has its own time');
});

// ---------- the checksum of the release ----------

test('the checksum of the release is read from GitHub, and a release without one is refused', async () => {
  const digest = 'a'.repeat(64);
  const good = fetcher([answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('0.6.0'), digest: `sha256:${digest}` }] })) })]);
  assert.equal(await expectedDigest('0.6.0', { fetchImpl: good.impl }), digest);

  const missing = fetcher([answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('0.6.0') }] })) })]);
  await assert.rejects(expectedDigest('0.6.0', { fetchImpl: missing.impl }), (error) => error.code === 'digest-missing');

  const wrong = fetcher([answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('0.6.0'), digest: 'md5:abc' }] })) })]);
  await assert.rejects(expectedDigest('0.6.0', { fetchImpl: wrong.impl }), (error) => error.code === 'digest-missing');

  const other = fetcher([answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: 'postora-private-v0.5.0.zip', digest: `sha256:${digest}` }] })) })]);
  await assert.rejects(expectedDigest('0.6.0', { fetchImpl: other.impl }), (error) => error.code === 'digest-missing');
});

test('the release API may not redirect the request, and its answer may not be big', async () => {
  // The address of the API is pinned: an answer from anywhere else is not the
  // answer of the release.
  const redirected = fetcher([answer({ status: 302, headers: { location: 'https://evil.test/releases' } })]);
  await assert.rejects(expectedDigest('0.6.0', { fetchImpl: redirected.impl }), (error) => error.code === 'digest-missing');

  // The answer of the release API is small. A bigger one is not read.
  const big = fetcher([answer({ status: 200, body: Buffer.alloc(2 * 1024 * 1024, 0x61) })]);
  await assert.rejects(expectedDigest('0.6.0', { fetchImpl: big.impl }), (error) => error.code === 'download-failed');
});

// ---------- the archive ----------

test('the reader opens the archives the project makes itself', () => {
  const archive = zip([{ name: 'manifest.json', data: Buffer.from('{"version":"1.0.0"}') }, { name: 'src/app.js', data: Buffer.from('export const a = 1;') }]);
  const entries = readEntries(archive);
  assert.deepEqual(entries.map((entry) => entry.name), ['manifest.json', 'src/app.js']);
  const directory = temporary('postora-zip-');
  try {
    extractZip(archive, path.join(directory, 'out'));
    assert.equal(fs.readFileSync(path.join(directory, 'out', 'src', 'app.js'), 'utf8'), 'export const a = 1;');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a name that points outside the folder is refused', () => {
  const cases = [
    ['../escape.txt'],
    ['a/../../escape.txt'],
    ['/etc/passwd'],
    ['C:\\Windows\\system32\\evil.dll'],
    ['a\\b.txt'],
    ['a/./b.txt'],
    ['a//b.txt'],
    ['name with a space '],
    ['name with a dot.'],
  ];
  for (const [name] of cases) {
    const archive = buildZip([{ name, data: 'x' }]);
    assert.throws(() => readEntries(archive), (error) => error.code === 'zip-unsafe', `the name ${name} was accepted`);
  }
});

test('a name with letters of other languages is read as it was written', () => {
  const archive = buildZip([{ name: 'ملف-الإعدادات.txt', data: 'x' }]);
  const entries = readEntries(archive);
  assert.equal(entries[0].name, 'ملف-الإعدادات.txt');
  const directory = temporary('postora-zip-');
  try {
    extractZip(archive, path.join(directory, 'out'));
    assert.equal(fs.readFileSync(path.join(directory, 'out', 'ملف-الإعدادات.txt'), 'utf8'), 'x');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a link, a special file and an unusual attribute are refused', () => {
  // A Unix mode of 0120000 is a link; the mode is in the upper half of the
  // external attributes of a central directory entry.
  const link = buildZip([{ name: 'evil', data: '/etc/passwd', madeBy: (3 << 8) | 20, external: (0xa000 << 16) >>> 0 }]);
  assert.throws(() => readEntries(link), (error) => error.code === 'zip-unsafe');

  const device = buildZip([{ name: 'dev', data: 'x', madeBy: (3 << 8) | 20, external: (0x2000 << 16) >>> 0 }]);
  assert.throws(() => readEntries(device), (error) => error.code === 'zip-unsafe');

  const hidden = buildZip([{ name: 'secret.txt', data: 'x', external: 0x02 }]);
  assert.throws(() => readEntries(hidden), (error) => error.code === 'zip-unsafe');
});

test('two files with the same name are refused', () => {
  const archive = buildZip([{ name: 'a.txt', data: 'one' }, { name: 'a.txt', data: 'two' }]);
  assert.throws(() => readEntries(archive), (error) => error.code === 'zip-unsafe');
});

test('two names that are one name on the disk are refused', () => {
  // Windows does not tell the case of a name apart: these are one file.
  const cases = [
    [['A.txt', 'a.txt']],
    [['src/App.js', 'src/app.js']],
    // A file and a folder with the same name cannot both exist.
    [['a', 'a/b.txt']],
    [['a/b.txt', 'a']],
  ];
  for (const [names] of cases) {
    const archive = buildZip(names.map((name) => ({ name, data: 'x' })));
    assert.throws(() => readEntries(archive), (error) => error.code === 'zip-unsafe', `${names.join(' and ')} was accepted`);
  }
});

test('the names of the devices of Windows are refused', () => {
  for (const name of ['CON', 'con.txt', 'PRN', 'AUX', 'NUL', 'com0', 'COM9.log', 'lpt1', 'LPT9.txt', 'COM¹', 'com².txt', 'LPT³']) {
    const archive = buildZip([{ name, data: 'x' }]);
    assert.throws(() => readEntries(archive), (error) => error.code === 'zip-unsafe', `the name ${name} was accepted`);
  }
  // A name that only holds the device as a part of it is an ordinary name.
  const archive = buildZip([{ name: 'console.txt', data: 'x' }, { name: 'com10.txt', data: 'x' }]);
  assert.equal(readEntries(archive).length, 2);
});

test('a folder that the archive names and a folder that a file implies are the same folder', () => {
  // The order of the entries does not matter: a file may come before the
  // folder it is in.
  const cases = [
    [['a/b.txt', 'a/']],
    [['a/', 'a/b.txt']],
  ];
  for (const [names] of cases) {
    const archive = buildZip(names.map((name) => ({ name, data: 'x' })));
    assert.equal(readEntries(archive).length, names.length, `${names.join(' and ')} was refused`);
  }
  // A file may not be a folder of another file.
  const fileAndFolder = buildZip([{ name: 'a', data: 'x' }, { name: 'a/b.txt', data: 'x' }]);
  assert.throws(() => readEntries(fileAndFolder), (error) => error.code === 'zip-unsafe');
});

test('a file may not grow beyond the size it says', () => {
  // The archive says the file is small, and the bytes of it are many. The
  // bytes are random on purpose: a file that does not compress is not a bomb.
  const archive = buildZip([{ name: 'a.txt', data: randomBytes(4096), declaredSize: 16 }]);
  const directory = temporary('postora-zip-');
  try {
    assert.throws(() => extractZip(archive, path.join(directory, 'out')), (error) => error.code === 'zip-unsafe');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an archive with too many files is refused', () => {
  const entries = Array.from({ length: 2001 }, (_, index) => ({ name: `file-${index}.txt`, data: 'x' }));
  assert.throws(() => readEntries(buildZip(entries)), (error) => error.code === 'zip-too-many');
});

test('an archive that expands far beyond its size is refused', () => {
  const bomb = buildZip([{ name: 'bomb.bin', data: Buffer.alloc(4 * 1024 * 1024) }]);
  assert.throws(() => readEntries(bomb), (error) => error.code === 'zip-bomb');
});

test('an archive that is bigger than the limit is refused', () => {
  // The bytes are random on purpose: a file that does not compress is not a
  // bomb, and the limit that is being checked here is the size of the whole.
  const entries = Array.from({ length: 200 }, (_, index) => ({ name: `file-${index}.bin`, data: randomBytes(64 * 1024) }));
  assert.throws(() => readEntries(buildZip(entries), { maxTotalBytes: 1024 * 1024 }), (error) => error.code === 'zip-too-large');
});

test('a file whose bytes do not match its checksum is refused', () => {
  const archive = buildZip([{ name: 'a.txt', data: 'hello', crc: 0 }]);
  const directory = temporary('postora-zip-');
  try {
    assert.throws(() => extractZip(archive, path.join(directory, 'out')), (error) => error.code === 'zip-unsafe');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------- the unpacked files and the folder ----------

test('the unpacked files have to be the version that was asked for, and the same extension', () => {
  const directory = temporary('postora-staging-');
  try {
    const staging = path.join(directory, 'staging');
    fs.mkdirSync(path.join(staging, 'native'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'native', 'host.mjs'), '// host');
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({ ...MANIFEST, version: '1.0.0' }));
    assert.equal(validateStaging(staging, { version: '1.0.0', currentManifest: MANIFEST }).version, '1.0.0');

    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({ ...MANIFEST, version: '0.9.0' }));
    assert.throws(() => validateStaging(staging, { version: '1.0.0', currentManifest: MANIFEST }), (error) => error.code === 'staging-invalid');

    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({ ...MANIFEST, version: '1.0.0', key: 'another key' }));
    assert.throws(() => validateStaging(staging, { version: '1.0.0', currentManifest: MANIFEST }), (error) => error.code === 'key-mismatch');

    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({ ...MANIFEST, version: '1.0.0', name: 'Other' }));
    assert.throws(() => validateStaging(staging, { version: '1.0.0', currentManifest: MANIFEST }), (error) => error.code === 'staging-invalid');

    fs.rmSync(path.join(staging, 'native', 'host.mjs'));
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(MANIFEST));
    assert.throws(() => validateStaging(staging, { version: '1.0.0', currentManifest: MANIFEST }), (error) => error.code === 'staging-invalid');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a checkout of the sources is not updated, and another extension is not either', () => {
  const directory = temporary('postora-target-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    assert.equal(validateTarget(target, { currentManifest: MANIFEST }), target);

    fs.mkdirSync(path.join(target, '.git'));
    assert.throws(() => validateTarget(target, { currentManifest: MANIFEST }), (error) => error.code === 'target-checkout');
    fs.rmSync(path.join(target, '.git'), { recursive: true, force: true });

    // The path is written as it is: a path that is put together with path.join
    // has its ".." resolved before the check sees it.
    assert.throws(() => validateTarget(`${target}/../other`, { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
    assert.throws(() => validateTarget('relative/path', { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
    assert.throws(() => validateTarget('', { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');

    fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({ ...MANIFEST, key: 'other' }));
    assert.throws(() => validateTarget(target, { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the folder of the extension has to be one, and not a place of its own', () => {
  const directory = temporary('postora-target-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    const updateDirectory = path.join(directory, 'update');

    // A relative path is refused before it is made absolute.
    assert.throws(() => validateTarget('extension', { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
    assert.throws(() => validateTarget(`${target}/../other`, { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
    // A drive root is not an extension folder.
    assert.throws(() => validateTarget(path.parse(target).root, { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
    // The folder of the host and the folder of the update are not extension
    // folders, and an extension folder may not hold them.
    assert.throws(() => validateTarget(nativeDirectory, { currentManifest: MANIFEST, nativeDirectory, updateDirectory }), (error) => error.code === 'target-invalid');
    assert.throws(() => validateTarget(updateDirectory, { currentManifest: MANIFEST, nativeDirectory, updateDirectory }), (error) => error.code === 'target-invalid');
    assert.throws(() => validateTarget(path.dirname(nativeDirectory), { currentManifest: MANIFEST, nativeDirectory, updateDirectory }), (error) => error.code === 'target-invalid');

    // A folder that does not hold the extension is refused.
    const empty = path.join(directory, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    fs.writeFileSync(path.join(empty, 'manifest.json'), JSON.stringify(MANIFEST));
    assert.throws(() => validateTarget(empty, { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
    fs.rmSync(path.join(target, 'native', 'host.mjs'));
    assert.throws(() => validateTarget(target, { currentManifest: MANIFEST }), (error) => error.code === 'target-invalid');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the manifest of the running extension is read from the folder the config names', () => {
  const directory = temporary('postora-manifest-');
  try {
    const target = path.join(directory, 'extension');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(MANIFEST));
    assert.equal(readInstalledManifest({ extensionRoot: target }).version, '1.0.0');
    assert.throws(() => readInstalledManifest({}), (error) => error.code === 'target-invalid');
    assert.throws(() => readInstalledManifest({ extensionRoot: path.join(directory, 'nothing') }), (error) => error.code === 'target-invalid');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------- the swap ----------

test('the new files are put in place, and the old ones are kept aside', () => {
  const directory = temporary('postora-swap-');
  try {
    const target = path.join(directory, 'extension');
    const staging = path.join(directory, 'staging');
    const backup = path.join(directory, 'backup');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(target, 'manifest.json'), 'old');
    fs.writeFileSync(path.join(target, 'old-only.txt'), 'old');
    fs.writeFileSync(path.join(staging, 'manifest.json'), 'new');
    fs.writeFileSync(path.join(staging, 'new.txt'), 'new');

    swapExtension({ target, staging, backup });
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(target, 'new.txt'), 'utf8'), 'new');
    assert.equal(fs.existsSync(path.join(target, 'old-only.txt')), false, 'a file of the old version is gone');
    assert.equal(fs.readFileSync(path.join(backup, 'manifest.json'), 'utf8'), 'old', 'the old files are kept aside');
    assert.equal(fs.readFileSync(path.join(backup, 'old-only.txt'), 'utf8'), 'old');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a failure while the files are copied puts the old version back', () => {
  const directory = temporary('postora-rollback-');
  try {
    const target = path.join(directory, 'extension');
    const staging = path.join(directory, 'staging');
    const backup = path.join(directory, 'backup');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(target, 'manifest.json'), 'old');
    fs.writeFileSync(path.join(target, 'kept.txt'), 'old');
    fs.writeFileSync(path.join(staging, 'manifest.json'), 'new');

    // The copy puts one file in place and then fails: the folder has to be
    // left exactly as it was.
    const copy = (from, to) => {
      fs.writeFileSync(path.join(to, 'half-written.txt'), 'half');
      throw new Error('the copy failed');
    };
    assert.throws(() => swapExtension({ target, staging, backup, copy }), (error) => error.code === 'install-failed');
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), 'old', 'the old version is back');
    assert.equal(fs.readFileSync(path.join(target, 'kept.txt'), 'utf8'), 'old');
    assert.equal(fs.existsSync(path.join(target, 'half-written.txt')), false, 'the half-written file is gone');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('only the last backup is kept', () => {
  const directory = temporary('postora-backups-');
  try {
    for (const name of ['backup-1.0.0', 'backup-0.9.0', 'staging-1.0.0']) {
      fs.mkdirSync(path.join(directory, name), { recursive: true });
      fs.writeFileSync(path.join(directory, name, 'file.txt'), name);
    }
    cleanBackups(directory, 'backup-1.0.0');
    assert.deepEqual(fs.readdirSync(directory).sort(), ['backup-1.0.0', 'staging-1.0.0']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------- the lock ----------

test('one update at a time: a second one is refused, and a lock of a host that died is taken over', () => {
  const directory = temporary('postora-lock-');
  try {
    const lockPath = path.join(directory, 'update.lock');
    const release = acquireLock(lockPath);
    assert.throws(() => acquireLock(lockPath), (error) => error.code === 'update-busy');
    release();
    assert.equal(fs.existsSync(lockPath), false, 'the lock is given back');

    // A lock that is older than ten minutes belongs to a host that died.
    fs.writeFileSync(lockPath, '{}');
    const old = Date.now() - 11 * 60 * 1000;
    fs.utimesSync(lockPath, new Date(old), new Date(old));
    const taken = acquireLock(lockPath);
    assert.equal(fs.existsSync(lockPath), true);
    taken();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the lock holds a token, and only the host that has it may give it back', () => {
  const directory = temporary('postora-lock-');
  try {
    const lockPath = path.join(directory, 'update.lock');
    const release = acquireLock(lockPath);
    const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(typeof holder.token, 'string');
    assert.ok(holder.token.length > 8, 'the token is not a guess');

    // Another host cannot take it while it is held.
    assert.throws(() => acquireLock(lockPath), (error) => error.code === 'update-busy');

    // The lock of another host is not removed by the release of this one.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, at: Date.now(), token: 'not-a-real-token-0000' }));
    release();
    assert.equal(fs.existsSync(lockPath), true, 'the lock of another host is not removed');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a lock of a host that died is taken over by one host only', () => {
  const directory = temporary('postora-lock-');
  try {
    const lockPath = path.join(directory, 'update.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, at: 0, token: 'not-a-real-token-1111' }));
    const old = Date.now() - 11 * 60 * 1000;
    fs.utimesSync(lockPath, new Date(old), new Date(old));

    const taken = acquireLock(lockPath);
    const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.notEqual(holder.token, 'not-a-real-token-1111', 'the lock has a new owner');
    // A second host cannot take it now: the takeover moved the old one aside
    // first, so only one host could take it.
    assert.throws(() => acquireLock(lockPath), (error) => error.code === 'update-busy');
    // And nothing of the old lock is left behind.
    assert.deepEqual(fs.readdirSync(directory).filter((name) => name.includes('stale')), []);
    taken();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------- the journal of an interrupted update ----------

test('an update that died in the middle is put back, and putting it back twice is the same as once', () => {
  const directory = temporary('postora-journal-');
  try {
    const updateDirectory = path.join(directory, 'update');
    const target = extensionFolder(path.join(directory, 'extension'));
    const backup = path.join(updateDirectory, 'backup-1.0.0');
    fs.mkdirSync(backup, { recursive: true });
    // The old files are all in the backup, and the new ones are in the folder:
    // the copy of the new version was interrupted.
    for (const name of fs.readdirSync(target)) {
      fs.renameSync(path.join(target, name), path.join(backup, name));
    }
    fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({ ...MANIFEST, version: '1.1.0' }));
    fs.mkdirSync(path.join(target, 'native'), { recursive: true });
    fs.writeFileSync(path.join(target, 'native', 'host.mjs'), '// the new host');
    fs.writeFileSync(path.join(target, 'new.txt'), 'new');
    writeJournal(updateDirectory, {
      state: 'copying',
      from: '1.0.0',
      to: '1.1.0',
      extensionBackup: 'backup-1.0.0',
      hostBackup: 'backup-host-1.0.0',
      hostFilesTouched: [],
    });

    const recovered = recoverFromJournal(updateDirectory, { target });
    assert.ok(recovered, 'the interrupted update was found');
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify(MANIFEST), 'the old manifest is back');
    assert.equal(fs.existsSync(path.join(target, 'new.txt')), false, 'the file of the new version is gone');
    assert.equal(fs.existsSync(path.join(target, 'native', 'host.mjs')), true, 'the old host of the extension is back');
    assert.equal(readJournal(updateDirectory), null, 'the journal is taken away');

    // Doing it again changes nothing.
    assert.equal(recoverFromJournal(updateDirectory, { target }), null);
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify(MANIFEST));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a folder that is there with files in it is replaced by the one of the backup', () => {
  const directory = temporary('postora-journal-');
  try {
    const updateDirectory = path.join(directory, 'update');
    const target = extensionFolder(path.join(directory, 'extension'));
    const backup = path.join(updateDirectory, 'backup-1.0.0');
    fs.mkdirSync(path.join(backup, 'native'), { recursive: true });
    // The old folder of the host is in the backup, and the new one is in the
    // target: a rename over a folder that has files in it cannot work.
    fs.writeFileSync(path.join(backup, 'native', 'host.mjs'), '// the old host');
    fs.writeFileSync(path.join(target, 'native', 'host.mjs'), '// the new host');
    fs.writeFileSync(path.join(target, 'native', 'extra.txt'), 'new');
    writeJournal(updateDirectory, {
      state: 'copying',
      from: '1.0.0',
      to: '1.1.0',
      extensionBackup: 'backup-1.0.0',
      hostBackup: 'backup-host-1.0.0',
      hostFilesTouched: [],
    });

    recoverFromJournal(updateDirectory, { target });
    assert.equal(fs.readFileSync(path.join(target, 'native', 'host.mjs'), 'utf8'), '// the old host', 'the old folder is back');
    assert.equal(fs.existsSync(path.join(target, 'native', 'extra.txt')), false, 'the file of the new version is gone');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a journal that names something else is not used', () => {
  const directory = temporary('postora-journal-');
  try {
    const updateDirectory = path.join(directory, 'update');
    fs.mkdirSync(updateDirectory, { recursive: true });
    const journals = [
      { state: 'copying', from: '1.0.0', to: '1.1.0', extensionBackup: '../escape', hostBackup: 'backup-host-1.0.0', hostFilesTouched: [] },
      { state: 'copying', from: '1.0.0', to: '1.1.0', extensionBackup: 'backup-1.0.0', hostBackup: 'C:\\Windows', hostFilesTouched: [] },
      { state: 'something-else', from: '1.0.0', to: '1.1.0', extensionBackup: 'backup-1.0.0', hostBackup: 'backup-host-1.0.0', hostFilesTouched: [] },
      { state: 'copying', from: 'not-a-version', to: '1.1.0', extensionBackup: 'backup-1.0.0', hostBackup: 'backup-host-1.0.0', hostFilesTouched: [] },
      { state: 'copying', from: '1.0.0', to: '1.1.0', extensionBackup: 'backup-1.0.0', hostBackup: 'backup-host-1.0.0', hostFilesTouched: ['../escape'] },
      { state: 'copying', from: '1.0.0', to: '1.1.0', extensionBackup: 'backup-1.0.0', hostBackup: 'backup-host-1.0.0' },
    ];
    for (const journal of journals) {
      writeJournal(updateDirectory, journal);
      assert.equal(readJournal(updateDirectory), null, `the journal ${JSON.stringify(journal)} was used`);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the host puts an interrupted update back when it starts', () => {
  const directory = temporary('postora-journal-');
  try {
    const nativeDirectory = path.join(directory, 'native');
    const updateDirectory = path.join(directory, 'update');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    fs.mkdirSync(updateDirectory, { recursive: true });
    const target = extensionFolder(path.join(directory, 'extension'));
    const backup = path.join(updateDirectory, 'backup-1.0.0');
    fs.mkdirSync(backup, { recursive: true });
    for (const name of fs.readdirSync(target)) {
      fs.renameSync(path.join(target, name), path.join(backup, name));
    }
    writeJournal(updateDirectory, {
      state: 'moving',
      from: '1.0.0',
      to: '1.1.0',
      extensionBackup: 'backup-1.0.0',
      hostBackup: 'backup-host-1.0.0',
      hostFilesTouched: [],
    });

    const recovered = recoverPendingUpdate(nativeDirectory, { config: { extensionRoot: target } });
    assert.ok(recovered, 'the host puts the interrupted update back');
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify(MANIFEST));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a failure while the files are moved aside leaves the files that were never moved alone', () => {
  const directory = temporary('postora-move-');
  try {
    const target = path.join(directory, 'extension');
    const staging = path.join(directory, 'staging');
    const backup = path.join(directory, 'backup');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(target, 'a-moved.txt'), 'a');
    fs.writeFileSync(path.join(target, 'b-blocked.txt'), 'b');
    fs.writeFileSync(path.join(target, 'c-untouched.txt'), 'c');

    // The second file cannot be moved: the file is locked.
    let count = 0;
    const move = (from, to) => {
      count += 1;
      if (count === 2) throw new Error('the file is locked');
      fs.renameSync(from, to);
    };

    assert.throws(() => swapExtension({ target, staging, backup, move }), (error) => error.code === 'install-failed');
    assert.equal(fs.readFileSync(path.join(target, 'a-moved.txt'), 'utf8'), 'a', 'the file that was moved is back');
    assert.equal(fs.readFileSync(path.join(target, 'c-untouched.txt'), 'utf8'), 'c', 'the file that was never moved is still there');
    assert.equal(fs.readFileSync(path.join(target, 'b-blocked.txt'), 'utf8'), 'b', 'the file that could not be moved is still there');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------- the lock ----------

test('one update at a time: a second one is refused, and a lock of a host that died is taken over', () => {
  const directory = temporary('postora-lock-');
  try {
    const lockPath = path.join(directory, 'update.lock');
    const release = acquireLock(lockPath);
    assert.throws(() => acquireLock(lockPath), (error) => error.code === 'update-busy');
    release();
    assert.equal(fs.existsSync(lockPath), false, 'the lock is given back');

    // A lock that is older than ten minutes belongs to a host that died.
    fs.writeFileSync(lockPath, '{}');
    const old = Date.now() - 11 * 60 * 1000;
    fs.utimesSync(lockPath, new Date(old), new Date(old));
    const taken = acquireLock(lockPath);
    assert.equal(fs.existsSync(lockPath), true);
    taken();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------- the whole update ----------

test('the update installs a release that passed every check, and the checksum is the one of the release', async () => {
  const directory = temporary('postora-install-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    fs.writeFileSync(path.join(target, 'old.txt'), 'old');
    fs.mkdirSync(path.join(target, 'native'), { recursive: true });
    fs.writeFileSync(path.join(target, 'native', 'host.mjs'), '// old host');

    const archive = buildZip([
      { name: 'manifest.json', data: JSON.stringify({ ...MANIFEST, version: '1.1.0' }) },
      { name: 'native/host.mjs', data: '// new host' },
      { name: 'new.txt', data: 'new' },
    ]);
    const digest = createHash('sha256').update(archive).digest('hex');
    const stages = [];
    const { impl } = fetcher([
      answer({ status: 200, body: archive }),
      answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('1.1.0'), digest: `sha256:${digest}` }] })) }),
    ]);

    const result = await installUpdate({
      version: '1.1.0',
      config: { origin: 'chrome-extension://a/', extensionRoot: target },
      nativeDirectory,
      onProgress: (stage) => stages.push(stage),
      fetchImpl: impl,
    });
    assert.equal(result.version, '1.1.0');
    assert.deepEqual(stages, ['downloading', 'verifying', 'installing']);
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify({ ...MANIFEST, version: '1.1.0' }));
    assert.equal(fs.readFileSync(path.join(target, 'new.txt'), 'utf8'), 'new');
    assert.equal(fs.existsSync(path.join(target, 'old.txt')), false);
    assert.equal(fs.readFileSync(path.join(nativeDirectory, 'host.mjs'), 'utf8'), '// new host', 'the host of the new version is installed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(nativeDirectory, 'config.json'), 'utf8')).extensionRoot, target);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a download that does not match the checksum of the release changes nothing', async () => {
  const directory = temporary('postora-mismatch-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    fs.writeFileSync(path.join(target, 'old.txt'), 'old');

    const archive = buildZip([{ name: 'manifest.json', data: JSON.stringify({ ...MANIFEST, version: '1.1.0' }) }]);
    const { impl } = fetcher([
      answer({ status: 200, body: archive }),
      answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('1.1.0'), digest: `sha256:${'b'.repeat(64)}` }] })) }),
    ]);

    await assert.rejects(installUpdate({
      version: '1.1.0',
      config: { origin: 'chrome-extension://a/', extensionRoot: target },
      nativeDirectory,
      fetchImpl: impl,
    }), (error) => error.code === 'digest-mismatch');
    assert.equal(fs.readFileSync(path.join(target, 'old.txt'), 'utf8'), 'old', 'nothing was changed');
    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify(MANIFEST));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a version that is not newer than the running one is refused before anything is downloaded', async () => {
  const directory = temporary('postora-version-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    const { impl, calls } = fetcher([]);
    await assert.rejects(installUpdate({
      version: '1.0.0',
      config: { origin: 'chrome-extension://a/', extensionRoot: target },
      nativeDirectory,
      fetchImpl: impl,
    }), (error) => error.code === 'version-not-newer');
    assert.equal(calls.length, 0, 'nothing was downloaded');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the lock is taken before the folder of the extension is read', async () => {
  const directory = temporary('postora-lock-first-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    // Another host holds the lock: the update refuses before it reads the
    // folder of the extension, so it cannot act on a manifest that is not the
    // one of the moment.
    fs.mkdirSync(path.join(directory, 'update'), { recursive: true });
    const held = acquireLock(path.join(directory, 'update', 'update.lock'));
    const { impl, calls } = fetcher([]);
    await assert.rejects(installUpdate({
      version: '1.1.0',
      config: { origin: 'chrome-extension://a/', extensionRoot: target },
      nativeDirectory,
      fetchImpl: impl,
    }), (error) => error.code === 'update-busy');
    assert.equal(calls.length, 0, 'nothing was downloaded');
    held();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a failure while the host is replaced puts the old extension and the old host back', async () => {
  const directory = temporary('postora-host-rollback-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    fs.writeFileSync(path.join(nativeDirectory, 'host.mjs'), '// the old host');
    fs.writeFileSync(path.join(nativeDirectory, 'config.json'), JSON.stringify({ origin: 'chrome-extension://a/' }));

    const archive = buildZip([
      { name: 'manifest.json', data: JSON.stringify({ ...MANIFEST, version: '1.1.0' }) },
      { name: 'native/host.mjs', data: '// the new host' },
      { name: 'src/background/service-worker.js', data: '// the new worker' },
    ]);
    const digest = createHash('sha256').update(archive).digest('hex');
    const { impl } = fetcher([
      answer({ status: 200, body: archive }),
      answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('1.1.0'), digest: `sha256:${digest}` }] })) }),
    ]);

    // The config of the host cannot be written. The failure is made here and
    // not with the rights of a file: it is the same on every computer.
    await assert.rejects(installUpdate({
      version: '1.1.0',
      config: { origin: 'chrome-extension://a/', extensionRoot: target },
      nativeDirectory,
      fetchImpl: impl,
      writeConfig: () => { throw new Error('the config cannot be written'); },
    }), (error) => error.code === 'install-failed');

    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify(MANIFEST), 'the old extension is back');
    assert.equal(fs.readFileSync(path.join(nativeDirectory, 'host.mjs'), 'utf8'), '// the old host', 'the old host is back');
    assert.equal(JSON.parse(fs.readFileSync(path.join(nativeDirectory, 'config.json'), 'utf8')).origin, 'chrome-extension://a/', 'the old config is back');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the files of the host are kept aside before they are replaced', () => {
  const directory = temporary('postora-host-backup-');
  try {
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    fs.writeFileSync(path.join(nativeDirectory, 'host.mjs'), '// the old host');
    fs.writeFileSync(path.join(nativeDirectory, 'config.json'), '{"origin":"x"}');
    const backupDirectory = path.join(directory, 'backup-host-1.0.0');
    const backed = backupHostFiles({ nativeDirectory, backupDirectory, files: ['host.mjs', 'config.json'] });
    assert.deepEqual(backed, ['host.mjs', 'config.json']);
    assert.equal(fs.readFileSync(path.join(backupDirectory, 'host.mjs'), 'utf8'), '// the old host');

    fs.writeFileSync(path.join(nativeDirectory, 'host.mjs'), '// the new host');
    const restored = restoreHostFiles({ nativeDirectory, backupDirectory, files: ['host.mjs', 'config.json'] });
    assert.deepEqual(restored.restored, ['host.mjs', 'config.json']);
    assert.deepEqual(restored.failed, []);
    assert.equal(fs.readFileSync(path.join(nativeDirectory, 'host.mjs'), 'utf8'), '// the old host', 'the old host is back');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a file that only the new version has goes when the host is put back', () => {
  const directory = temporary('postora-host-backup-');
  try {
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    fs.writeFileSync(path.join(nativeDirectory, 'host.mjs'), '// the old host');
    const backupDirectory = path.join(directory, 'backup-host-1.0.0');
    // The new version has a module the old one did not have: it is not in the
    // backup, so it goes when the host is put back.
    backupHostFiles({ nativeDirectory, backupDirectory, files: ['host.mjs', 'new-module.mjs'] });
    fs.writeFileSync(path.join(nativeDirectory, 'new-module.mjs'), '// the new module');
    const restored = restoreHostFiles({ nativeDirectory, backupDirectory, files: ['host.mjs', 'new-module.mjs'] });
    assert.deepEqual(restored.restored, ['host.mjs', 'new-module.mjs']);
    assert.equal(fs.existsSync(path.join(nativeDirectory, 'new-module.mjs')), false, 'the file of the new version is gone');
    assert.equal(fs.readFileSync(path.join(nativeDirectory, 'host.mjs'), 'utf8'), '// the old host');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a swap that fails does not make the code around it delete the extension', async () => {
  const directory = temporary('postora-swap-rollback-');
  try {
    const target = extensionFolder(path.join(directory, 'extension'));
    const nativeDirectory = path.join(directory, 'native');
    fs.mkdirSync(nativeDirectory, { recursive: true });
    const archive = buildZip([
      { name: 'manifest.json', data: JSON.stringify({ ...MANIFEST, version: '1.1.0' }) },
      { name: 'native/host.mjs', data: '// the new host' },
      { name: 'src/background/service-worker.js', data: '// the new worker' },
    ]);
    const digest = createHash('sha256').update(archive).digest('hex');
    const { impl } = fetcher([
      answer({ status: 200, body: archive }),
      answer({ status: 200, body: Buffer.from(JSON.stringify({ assets: [{ name: assetName('1.1.0'), digest: `sha256:${digest}` }] })) }),
    ]);

    // The swap rolls back its own failure and throws. The code around it must
    // not roll back a second time: that would delete the extension that was
    // just put back.
    const swap = ({ target: folder, staging, backup }) => {
      fs.mkdirSync(backup, { recursive: true });
      for (const name of fs.readdirSync(folder)) fs.renameSync(path.join(folder, name), path.join(backup, name));
      for (const name of fs.readdirSync(backup)) fs.renameSync(path.join(backup, name), path.join(folder, name));
      const failure = new Error('the swap failed');
      failure.code = 'install-failed';
      throw failure;
    };

    await assert.rejects(installUpdate({
      version: '1.1.0',
      config: { origin: 'chrome-extension://a/', extensionRoot: target },
      nativeDirectory,
      fetchImpl: impl,
      swap,
    }), (error) => error.code === 'install-failed');

    assert.equal(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'), JSON.stringify(MANIFEST), 'the extension is still there');
    assert.equal(fs.existsSync(path.join(target, 'native', 'host.mjs')), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the host answers a request it does not know with a code of its own', async () => {
  const directory = temporary('postora-host-protocol-');
  try {
    const origin = `chrome-extension://${'a'.repeat(32)}/`;
    const answer = await askHost(directory, origin, { type: 'something-else' });
    assert.equal(answer.code, 'unsupported', 'the host says that it does not know the request');
    assert.equal(typeof answer.error, 'string');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the host refuses a version that is not a version, before it downloads anything', async () => {
  const directory = temporary('postora-host-protocol-');
  try {
    const origin = `chrome-extension://${'a'.repeat(32)}/`;
    const answer = await askHost(directory, origin, { type: 'update-install', version: 'not-a-version' });
    assert.equal(answer.code, 'version-invalid');
    assert.doesNotMatch(answer.error, /[A-Za-z]:\\/, 'the answer carries no path of the computer');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('every code of the update has words of its own, and no path of the computer', () => {
  const codes = Object.keys(UPDATE_ERROR_CODES);
  assert.ok(codes.length > 10, 'the update has more than one way to fail');
  for (const [code, message] of Object.entries(UPDATE_ERROR_CODES)) {
    assert.equal(typeof message, 'string');
    assert.ok(message.length > 0, `${code} has no words`);
    assert.doesNotMatch(message, /[A-Za-z]:\\|\/home\/|\/Users\/|stack|at Object/i, `${code} carries more than words`);
  }
});

test('the versions are compared strictly', () => {
  assert.equal(parseVersion('1.2.3').major, 1);
  assert.equal(parseVersion('01.2.3'), null);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion('1.2.3-beta'), null);
  assert.equal(isNewerVersion('1.0.1', '1.0.0'), true);
  assert.equal(isNewerVersion('1.0.0', '1.0.0'), false);
  assert.equal(isNewerVersion('0.9.9', '1.0.0'), false);
  assert.equal(isNewerVersion('1.1.0', '1.0.9'), true);
  assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
  assert.equal(isNewerVersion('x', '1.0.0'), false);
});
