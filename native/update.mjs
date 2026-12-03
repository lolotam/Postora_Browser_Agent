// The update of the private build.
//
// The host does not trust the extension for anything that matters. It builds
// the address of the release itself, it reads the checksum of the release
// from GitHub itself, it unpacks the archive with its own reader, and it
// checks the unpacked files against the extension that is running before it
// replaces anything.
//
// What the checksum protects against is corruption and a tampered download.
// It does not protect against a GitHub account that was taken over: the
// checksum is read from the same place as the file, and the release workflow
// of the repository is inside the same trust boundary.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { extractZip } from './safe-zip.mjs';
import { copyHostModules, copyRuntimeFiles, writeHostConfig } from './install-files.mjs';
import { runtimeFiles } from './runtime-files.mjs';

export const REPO = 'lolotam/Postora_Browser_Agent';
export const API = 'https://api.github.com';
// The hosts a download may come from. A redirect to anything else is refused.
export const DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
export const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const DOWNLOAD_TIMEOUT_MS = 120000;
export const DIGEST_TIMEOUT_MS = 30000;
// The answer of the release API is small. A bigger one is not the answer.
export const MAX_METADATA_BYTES = 1024 * 1024;
// A lock left behind by a host that died is taken over after this long.
export const LOCK_STALE_MS = 10 * 60 * 1000;
// A lock whose host still runs is kept for this long at the most.
export const LOCK_ALIVE_MAX_MS = 60 * 60 * 1000;

/** True when a process with that id is running (and is not this one). */
function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}


// The files an extension folder has to hold, so a folder of something else is
// never written to.
export const EXTENSION_MARKERS = ['manifest.json', 'native/host.mjs', 'src/background/service-worker.js'];

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * The codes the update answers with, and the words that go with them.
 *
 * A message that is not one of these is never shown: an unexpected failure of
 * the file system may carry a path of the computer of the user, and the
 * panel has no business showing that.
 */
export const UPDATE_ERROR_CODES = Object.freeze({
  'version-invalid': 'That is not a version number.',
  'version-not-newer': 'That version is not newer than the running one.',
  'update-busy': 'Another update is running.',
  'download-failed': 'The release could not be downloaded.',
  'digest-missing': 'The release has no checksum.',
  'digest-mismatch': 'The download does not match the checksum of the release.',
  'zip-unsafe': 'The update file is not safe.',
  'zip-too-many': 'The update file has too many files.',
  'zip-too-large': 'The update file is too large.',
  'zip-bomb': 'The update file expands far beyond its size.',
  'staging-invalid': 'The downloaded files are not the requested version.',
  'key-mismatch': 'The downloaded files are another extension.',
  'target-checkout': 'The extension folder is a checkout of the sources.',
  'target-invalid': 'The extension folder is not usable.',
  'install-failed': 'The update failed.',
  'rollback-failed': 'The update failed and the old files could not all be put back.',
});

/** The parts of a strict version, or null when the text is not one. */
export function parseVersion(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(value ?? '').trim());
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
}

/** The version as it is written down, or null when the text is not one. */
export function normalizeVersion(value) {
  const parts = parseVersion(value);
  return parts ? `${parts.major}.${parts.minor}.${parts.patch}` : null;
}

/** True only for a strict version that is strictly newer than the other. */
export function isNewerVersion(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch > b.patch;
}

/** The name of the private archive of a release. */
export function assetName(version) {
  return `postora-private-v${version}.zip`;
}

/**
 * The address of the private archive of a release.
 *
 * The host builds this itself: the extension says which version it wants, and
 * nothing else. There is no way to ask for another address.
 */
export function downloadUrl(version) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw fail('version-invalid', 'That is not a version number.');
  return `https://github.com/${REPO}/releases/download/v${normalized}/${assetName(normalized)}`;
}

/** The address of the release of a version, where its checksum is read. */
export function releaseApiUrl(version) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw fail('version-invalid', 'That is not a version number.');
  return `${API}/repos/${REPO}/releases/tags/v${normalized}`;
}

/**
 * The addresses a download may follow to. The first one is the address of the
 * release; a redirect may only lead to the hosts of GitHub, and a redirect
 * that stays on github.com has to stay on the release of this repository.
 */
export function assertAllowedUrl(url, { first = false } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw fail('download-failed', 'The download address is not readable.');
  }
  if (parsed.protocol !== 'https:') throw fail('download-failed', 'The download is not over HTTPS.');
  if (!DOWNLOAD_HOSTS.has(parsed.hostname)) throw fail('download-failed', 'The download was sent to another host.');
  if (first && parsed.hostname !== 'github.com') throw fail('download-failed', 'The download did not start at GitHub.');
  if (parsed.hostname === 'github.com' && !parsed.pathname.startsWith(`/${REPO}/releases/download/`)) {
    throw fail('download-failed', 'The download was sent to another release.');
  }
  return parsed.toString();
}

/** The bytes of a response, never more than the limit. */
async function readBody(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length') ?? 0);
  if (declared && declared > maxBytes) throw fail('download-failed', 'The release is too large.');
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw fail('download-failed', 'The release is too large.');
    return buffer;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) throw fail('download-failed', 'The release is too large.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads the release, following the redirects of GitHub by hand.
 *
 * The redirect is followed here and not by the network stack, because only
 * this code may decide which host is asked for the file.
 */
export async function downloadRelease(version, { fetchImpl = globalThis.fetch, maxRedirects = MAX_REDIRECTS, maxBytes = MAX_DOWNLOAD_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  let current = assertAllowedUrl(downloadUrl(version), { first: true });
  // The time is for the whole download, redirects included.
  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const left = deadline - Date.now();
    if (left <= 0) throw fail('download-failed', 'The download took too long.');
    const response = await fetchImpl(current, {
      redirect: 'manual',
      credentials: 'omit',
      headers: { accept: 'application/octet-stream', 'user-agent': 'Postora' },
      signal: AbortSignal.timeout(left),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location) throw fail('download-failed', 'The download was redirected without an address.');
      current = assertAllowedUrl(new URL(location, current).toString());
      continue;
    }
    if (!response.ok) throw fail('download-failed', 'The release could not be downloaded.');
    return readBody(response, maxBytes);
  }
  throw fail('download-failed', 'The download was redirected too many times.');
}

/**
 * The checksum of the release, read from GitHub itself.
 *
 * A release without a digest is refused: there is nothing to compare the
 * download with, and a download without a comparison is not checked at all.
 *
 * The request is not allowed to be redirected: the address of the API is
 * pinned, and an answer from anywhere else is not the answer of the release.
 * The body is small, and a bigger one is refused before it is read.
 */
export async function expectedDigest(version, { fetchImpl = globalThis.fetch, maxBytes = MAX_METADATA_BYTES } = {}) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw fail('version-invalid', 'That is not a version number.');
  const url = releaseApiUrl(normalized);
  const response = await fetchImpl(url, {
    redirect: 'manual',
    credentials: 'omit',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(DIGEST_TIMEOUT_MS),
  });
  if (response.status >= 300 && response.status < 400) {
    throw fail('digest-missing', 'The release API redirected the request.');
  }
  if (!response.ok) throw fail('digest-missing', 'The release could not be read.');
  const body = await readBody(response, maxBytes);
  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    throw fail('digest-missing', 'The release could not be read.');
  }
  const assets = Array.isArray(payload?.assets) ? payload.assets : [];
  const asset = assets.find((entry) => entry?.name === assetName(normalized));
  const digest = asset?.digest;
  if (typeof digest !== 'string') throw fail('digest-missing', 'The release has no checksum.');
  const match = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
  if (!match) throw fail('digest-missing', 'The release has no SHA-256 checksum.');
  return match[1].toLowerCase();
}

/**
 * The manifest of the extension that is running, read from the folder the
 * config names. Without it there is nothing to compare the new files with.
 */
export function readInstalledManifest(config) {
  const root = config?.extensionRoot;
  if (typeof root !== 'string' || !root.trim()) throw fail('target-invalid', 'The extension folder is not known.');
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  } catch {
    throw fail('target-invalid', 'The extension folder has no manifest.');
  }
}

/**
 * The unpacked files have to be the version that was asked for, and they have
 * to be the same extension: the key decides the ID of the extension, and a
 * different key would be a different extension.
 */
export function validateStaging(staging, { version, currentManifest }) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(staging, 'manifest.json'), 'utf8'));
  } catch {
    throw fail('staging-invalid', 'The downloaded files have no manifest.');
  }
  if (manifest?.version !== version) throw fail('staging-invalid', 'The downloaded files are another version.');
  if (typeof manifest.key !== 'string' || !manifest.key) throw fail('key-mismatch', 'The downloaded files have no key.');
  if (manifest.key !== currentManifest?.key) throw fail('key-mismatch', 'The downloaded files are another extension.');
  if (manifest.name !== currentManifest?.name) throw fail('staging-invalid', 'The downloaded files are another extension.');
  if (!fs.existsSync(path.join(staging, 'native', 'host.mjs'))) throw fail('staging-invalid', 'The downloaded files have no native host.');
  return manifest;
}

/** True when one path is the other one, or lies inside it. */
function inside(child, parent) {
  const from = path.resolve(child).toLowerCase();
  const to = path.resolve(parent).toLowerCase();
  return from === to || from.startsWith(to + path.sep);
}

/**
 * The folder the extension lives in.
 *
 * It has to be an absolute normal path, it may not be a root of a drive, it
 * may not be the home folder of the user, it may not be the folder of the
 * native host or the folder of the update, and it has to hold the files of
 * our extension. A checkout of the sources is not updated either: a checkout
 * is changed with git.
 */
export function validateTarget(target, { currentManifest, nativeDirectory, updateDirectory } = {}) {
  if (typeof target !== 'string' || !target.trim()) throw fail('target-invalid', 'The extension folder is not known.');
  // The checks are on the text itself: a path that is made absolute later
  // would hide a relative path.
  if (!path.isAbsolute(target)) throw fail('target-invalid', 'The extension folder is not an absolute path.');
  if (target.split(/[\\/]/).includes('..')) throw fail('target-invalid', 'The extension folder is not a normal path.');
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) throw fail('target-invalid', 'The extension folder may not be a drive root.');
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home && inside(resolved, home) && path.resolve(home) === resolved) {
    throw fail('target-invalid', 'The extension folder may not be the home folder of the user.');
  }
  for (const other of [nativeDirectory, updateDirectory]) {
    if (!other) continue;
    if (inside(resolved, other) || inside(other, resolved)) {
      throw fail('target-invalid', 'The extension folder may not be the folder of the host or of the update.');
    }
  }
  if (fs.existsSync(path.join(resolved, '.git'))) throw fail('target-checkout', 'The extension folder is a checkout of the sources.');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(resolved, 'manifest.json'), 'utf8'));
  } catch {
    throw fail('target-invalid', 'The extension folder has no manifest.');
  }
  if (manifest?.key !== currentManifest?.key) throw fail('target-invalid', 'The extension folder is another extension.');
  for (const marker of EXTENSION_MARKERS) {
    if (!fs.existsSync(path.join(resolved, ...marker.split('/')))) {
      throw fail('target-invalid', 'The extension folder does not hold the extension.');
    }
  }
  return resolved;
}

/** A move that also works when the two folders are on different drives. */
function moveEntry(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.cpSync(from, to, { recursive: true, force: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** The copy of the new files over the folder of the extension. */
function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true });
}

/** The names of a folder, or nothing when it is not there. */
function entriesOf(directory) {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
}

/** Takes every entry of a folder away. */
function clearEntries(directory) {
  const left = [];
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch {
    // A folder that cannot be listed is not an empty folder: the rollback is
    // not known to have worked.
    return ['(unreadable)'];
  }
  for (const name of names) {
    try {
      fs.rmSync(path.join(directory, name), { recursive: true, force: true });
    } catch {
      // The entry that cannot be taken away is replaced by the restore.
      left.push(name);
    }
  }
  return left;
}

/**
 * Puts the files that were moved aside back where they were.
 *
 * Only the entries that were moved are touched. The entries that were never
 * moved are still in the target, and they are left alone: a rollback must not
 * delete a file it never took.
 */
function restore(target, backup, moved, move = moveEntry) {
  const failed = [];
  for (const name of moved) {
    try {
      move(path.join(backup, name), path.join(target, name));
    } catch {
      // The backup keeps what could not be put back.
      failed.push(name);
    }
  }
  return failed;
}

/**
 * Puts the new files in place of the old ones.
 *
 * The old files are moved aside one by one, and a file is only remembered as
 * moved when it really is. When something goes wrong, the files that were
 * moved aside are put back, and the ones that were never touched stay.
 *
 * The rollback belongs to this function: it throws once, and the caller
 * knows that the folder was put back.
 */
export function swapExtension({ target, staging, backup, copy = copyTree, move = moveEntry }) {
  // A backup that is already there is never removed: it may be the only copy
  // of the files of an update that was interrupted.
  if (fs.existsSync(backup)) throw fail('install-failed', 'A backup of that name is already there.');
  fs.mkdirSync(backup, { recursive: true });
  const moved = [];
  try {
    for (const name of fs.readdirSync(target)) {
      move(path.join(target, name), path.join(backup, name));
      // Remembered after the move: a move that failed did not move anything.
      moved.push(name);
    }
  } catch (error) {
    if (restore(target, backup, moved, move).length) throw fail('rollback-failed', 'The old files could not be put back.');
    throw fail('install-failed', 'The old files could not be moved aside.');
  }
  try {
    copy(staging, target);
  } catch (error) {
    // The copy put some new files in the folder: they go, and the old ones
    // come back.
    const left = clearEntries(target);
    if (restore(target, backup, moved, move).length || left.length) throw fail('rollback-failed', 'The old files could not be put back.');
    throw fail('install-failed', 'The new files could not be put in place.');
  }
  return moved;
}

/** The token of a lock: nobody else may write it. */
function lockToken() {
  return randomBytes(16).toString('hex');
}

/** The lock that is there, and who holds it. */
function readLock(lockPath) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return holder && typeof holder === 'object' ? holder : null;
  } catch {
    return null;
  }
}

/**
 * One update at a time.
 *
 * The lock is a file with a token in it. Only the holder of the token may
 * give it back: a lock that another host took in the meantime is not ours to
 * remove. A lock of a host that died is taken over by moving it aside first,
 * so two hosts cannot both take it.
 */
export function acquireLock(lockPath, { staleMs = LOCK_STALE_MS, now = () => Date.now(), token = lockToken() } = {}) {
  const take = () => {
    const handle = fs.openSync(lockPath, 'wx');
    try {
      fs.writeSync(handle, JSON.stringify({ pid: process.pid, at: now(), token }));
    } finally {
      fs.closeSync(handle);
    }
  };
  try {
    take();
    return releaseOf(lockPath, token);
  } catch (error) {
    if (error.code !== 'EEXIST') throw fail('install-failed', 'The update lock could not be taken.');
  }
  // The lock is there. It is ours only if nobody else took it after us.
  const holder = readLock(lockPath);
  if (holder?.token === token) return releaseOf(lockPath, token);
  let age = 0;
  try {
    age = now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    age = 0;
  }
  if (age <= staleMs) throw fail('update-busy', 'Another update is running.');
  // A lock whose host is still running is not stale just because it is old: a
  // slow install keeps its lock, up to an hour.
  if (age <= LOCK_ALIVE_MAX_MS && processIsAlive(holder?.pid)) throw fail('update-busy', 'Another update is running.');
  // The lock is old: it is moved aside first, so only one host can take it.
  const stale = `${lockPath}.stale-${token}`;
  try {
    fs.renameSync(lockPath, stale);
  } catch {
    throw fail('update-busy', 'Another update is running.');
  }
  try {
    take();
  } catch (error) {
    try { fs.rmSync(stale, { force: true }); } catch { /* Already gone. */ }
    throw fail('update-busy', 'Another update is running.');
  }
  try { fs.rmSync(stale, { force: true }); } catch { /* Already gone. */ }
  return releaseOf(lockPath, token);
}

/** Gives the lock back, but only the lock this host holds. */
function releaseOf(lockPath, token) {
  return () => {
    try {
      const holder = readLock(lockPath);
      if (!holder || holder.token !== token) return;
      fs.rmSync(lockPath, { force: true });
    } catch {
      // The lock is gone already.
    }
  };
}

/**
 * The backups of the older versions are of no use any more: the ones of the
 * update that just worked stay, so that a computer that died in the middle
 * can be repaired by hand.
 */
export function cleanBackups(updateDirectory, keep = []) {
  const kept = new Set(Array.isArray(keep) ? keep : [keep]);
  let entries = [];
  try {
    entries = fs.readdirSync(updateDirectory);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('backup-') || kept.has(name)) continue;
    try {
      fs.rmSync(path.join(updateDirectory, name), { recursive: true, force: true });
    } catch {
      // A backup that cannot be removed is not worth failing the update for.
    }
  }
}

/**
 * The files of the host that the new version replaces, and the copies of them
 * that are kept aside, so a failure can put the old host back.
 */
export function backupHostFiles({ nativeDirectory, backupDirectory, files }) {
  fs.rmSync(backupDirectory, { recursive: true, force: true });
  fs.mkdirSync(backupDirectory, { recursive: true });
  const backed = [];
  for (const relative of files) {
    const from = path.join(nativeDirectory, relative);
    if (!fs.existsSync(from)) continue;
    const to = path.join(backupDirectory, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    backed.push(relative);
  }
  return backed;
}

/**
 * Puts the files of the host back that were kept aside.
 *
 * A file that only the new version has is not in the backup: it goes, so
 * the host of the old version is the one that is left.
 */
export function restoreHostFiles({ nativeDirectory, backupDirectory, files }) {
  const restored = [];
  const failed = [];
  for (const relative of files) {
    const from = path.join(backupDirectory, relative);
    const to = path.join(nativeDirectory, relative);
    try {
      if (fs.existsSync(from)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      } else {
        fs.rmSync(to, { recursive: true, force: true });
      }
      restored.push(relative);
    } catch {
      failed.push(relative);
    }
  }
  return { restored, failed };
}

/** The files of the host that the new version brings. */
export function hostFilesToReplace({ sourceNative, sourceRoot }) {
  const files = [];
  for (const name of fs.readdirSync(sourceNative)) {
    if (name.endsWith('.mjs')) files.push(name);
  }
  for (const relative of runtimeFiles(sourceRoot)) files.push(relative);
  files.push('config.json');
  return [...new Set(files)];
}

/** Puts the files of the host of the new version in place. */
function defaultCopyHost({ sourceNative, sourceRoot, nativeDirectory }) {
  copyHostModules(sourceNative, nativeDirectory);
  copyRuntimeFiles(sourceRoot, nativeDirectory);
}

/** Writes the config of the host, with the folder of the extension in it. */
function defaultWriteConfig({ nativeDirectory, config, extensionRoot }) {
  writeHostConfig(nativeDirectory, {
    origin: config.origin,
    allowedRoots: config.allowedRoots,
    extensionRoot,
  });
}

/**
 * Installs a release over the extension that is running.
 *
 * The order is the same every time: the lock is taken, the manifest of the
 * running extension is read and checked, the release is downloaded and
 * checked, the unpacked files are checked against the running extension, the
 * old files are moved aside, the new ones are put in place, and the host of
 * the new version replaces the old one. A failure at any point puts the old
 * files and the old host back.
 *
 * A computer that dies in the middle is not repaired by this code: the
 * backups stay where they are, and the guide says how to put them back.
 */
export async function installUpdate({
  version,
  config,
  nativeDirectory,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  // The two steps that put the host of the new version in place. They are
  // parameters so that a test can make one of them fail on every computer.
  copyHost = defaultCopyHost,
  writeConfig = defaultWriteConfig,
  // The swap of the files of the extension. It is a parameter so that a test
  // can make it fail, and so that the rollback of a failure stays the one of
  // the swap: the code around it does not roll back a second time.
  swap = swapExtension,
} = {}) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw fail('version-invalid', 'That is not a version number.');
  const updateDirectory = path.join(path.dirname(nativeDirectory), 'update');
  fs.mkdirSync(updateDirectory, { recursive: true });

  // The lock is taken first: everything below reads the folder of the
  // extension, and another update must not be able to change it meanwhile.
  const release = acquireLock(path.join(updateDirectory, 'update.lock'), { now });
  try {
    const manifest = readInstalledManifest(config);
    const target = validateTarget(config?.extensionRoot, { currentManifest: manifest, nativeDirectory, updateDirectory });
    if (!isNewerVersion(normalized, manifest.version)) {
      throw fail('version-not-newer', 'That version is not newer than the running one.');
    }
    const staging = path.join(updateDirectory, `staging-${normalized}`);
    // Every update has backups of its own: one that an interrupted update left
    // behind is not touched, and goes only after an update that worked.
    const stamp = now();
    const backupName = `backup-${manifest.version}-${stamp}`;
    const hostBackupName = `backup-host-${manifest.version}-${stamp}`;
    const backup = path.join(updateDirectory, backupName);
    const hostBackup = path.join(updateDirectory, hostBackupName);

    onProgress('downloading');
    const bytes = await downloadRelease(normalized, { fetchImpl });
    onProgress('verifying');
    const digest = await expectedDigest(normalized, { fetchImpl });
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw fail('digest-mismatch', 'The download does not match the checksum of the release.');
    }
    extractZip(bytes, staging);
    validateStaging(staging, { version: normalized, currentManifest: manifest });

    onProgress('installing');
    let moved = [];
    let swapped = false;
    let hostFiles = [];
    let hostBacked = false;
    try {
      moved = swap({ target, staging, backup });
      swapped = true;
      hostFiles = hostFilesToReplace({ sourceNative: path.join(staging, 'native'), sourceRoot: staging });
      // The host of the running version is kept aside before it is replaced.
      backupHostFiles({ nativeDirectory, backupDirectory: hostBackup, files: hostFiles });
      hostBacked = true;
      copyHost({ sourceNative: path.join(staging, 'native'), sourceRoot: staging, nativeDirectory });
      writeConfig({ nativeDirectory, config, extensionRoot: target });
    } catch (error) {
      // A rollback that failed inside the swap keeps its own code.
      if (error?.code === 'rollback-failed') throw error;
      if (swapped) {
        // The swap is done: the extension and the host both go back to what
        // they were. The swap itself rolls back its own failures, so this is
        // only for a failure after it.
        const left = clearEntries(target);
        let rolledBack = restore(target, backup, moved).length === 0 && left.length === 0;
        // The host is put back only from a backup that is complete: before
        // that, nothing of the host was changed.
        if (hostBacked) {
          const host = restoreHostFiles({ nativeDirectory, backupDirectory: hostBackup, files: hostFiles });
          if (host.failed.length) rolledBack = false;
        }
        // A rollback that did not work is not "the old version is still in place".
        if (!rolledBack) throw fail('rollback-failed', 'The old files could not be put back.');
      }
      // The backups stay where they are: a rollback that did not work is
      // read by hand (see the recovery in the guide).
      throw fail('install-failed', 'The new files could not be put in place.');
    }
    // The update is done: the backups of the older version stay until the
    // next successful update, and the older ones go.
    cleanBackups(updateDirectory, [backupName, hostBackupName]);
    // The unpacked files are of no use any more: the release is installed.
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      // A staging folder that stays is not worth failing the update for.
    }
    return { version: normalized };
  } finally {
    release();
  }
}
