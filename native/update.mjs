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
// checksum is read from the same place as the file.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extractZip } from './safe-zip.mjs';
import { copyHostModules, copyRuntimeFiles, writeHostConfig } from './install-files.mjs';

export const REPO = 'lolotam/Postora_Browser_Agent';
export const API = 'https://api.github.com';
// The hosts a download may come from. A redirect to anything else is refused.
export const DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
export const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const DOWNLOAD_TIMEOUT_MS = 120000;
export const DIGEST_TIMEOUT_MS = 30000;
// A lock left behind by a host that died is taken over after this long.
export const LOCK_STALE_MS = 10 * 60 * 1000;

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
 */
export async function expectedDigest(version, { fetchImpl = globalThis.fetch } = {}) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw fail('version-invalid', 'That is not a version number.');
  const response = await fetchImpl(releaseApiUrl(normalized), {
    credentials: 'omit',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(DIGEST_TIMEOUT_MS),
  });
  if (!response.ok) throw fail('digest-missing', 'The release could not be read.');
  const payload = await response.json();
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

/**
 * The folder the extension lives in. It has to be the same extension that is
 * running, and it must not be a checkout of the sources: a checkout is
 * changed with git, not with an update.
 */
export function validateTarget(target, { currentManifest }) {
  if (typeof target !== 'string' || !target.trim()) throw fail('target-invalid', 'The extension folder is not known.');
  if (target.split(/[\\/]/).includes('..')) throw fail('target-invalid', 'The extension folder is not a normal path.');
  const resolved = path.resolve(target);
  if (!path.isAbsolute(resolved)) throw fail('target-invalid', 'The extension folder is not an absolute path.');
  if (fs.existsSync(path.join(resolved, '.git'))) throw fail('target-checkout', 'The extension folder is a checkout of the sources.');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(resolved, 'manifest.json'), 'utf8'));
  } catch {
    throw fail('target-invalid', 'The extension folder has no manifest.');
  }
  if (manifest?.key !== currentManifest?.key) throw fail('target-invalid', 'The extension folder is another extension.');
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

/** Puts the files that were moved aside back where they were. */
function restore(target, backup, moved) {
  try {
    for (const name of fs.readdirSync(target)) fs.rmSync(path.join(target, name), { recursive: true, force: true });
  } catch {
    // The restore goes on: the files that are left are removed below.
  }
  for (const name of moved) {
    try {
      moveEntry(path.join(backup, name), path.join(target, name));
    } catch {
      // The backup keeps what could not be put back.
    }
  }
}

/**
 * Puts the new files in place of the old ones.
 *
 * The old files are moved aside first, so a failure can put them back. When
 * something goes wrong, the folder is left as it was.
 */
export function swapExtension({ target, staging, backup, copy = copyTree }) {
  fs.rmSync(backup, { recursive: true, force: true });
  fs.mkdirSync(backup, { recursive: true });
  const moved = [];
  try {
    for (const name of fs.readdirSync(target)) {
      moveEntry(path.join(target, name), path.join(backup, name));
      moved.push(name);
    }
  } catch (error) {
    restore(target, backup, moved);
    throw fail('install-failed', 'The old files could not be moved aside.');
  }
  try {
    copy(staging, target);
  } catch (error) {
    restore(target, backup, moved);
    throw fail('install-failed', 'The new files could not be put in place.');
  }
  return moved;
}

/**
 * One update at a time. The lock is a file: a host that died leaves it
 * behind, and it is taken over when it is old enough.
 */
export function acquireLock(lockPath, { staleMs = LOCK_STALE_MS, now = () => Date.now() } = {}) {
  const take = () => {
    const handle = fs.openSync(lockPath, 'wx');
    try {
      fs.writeSync(handle, JSON.stringify({ pid: process.pid, at: now() }));
    } finally {
      fs.closeSync(handle);
    }
    return () => {
      try { fs.rmSync(lockPath, { force: true }); } catch { /* Already gone. */ }
    };
  };
  try {
    return take();
  } catch (error) {
    if (error.code !== 'EEXIST') throw fail('install-failed', 'The update lock could not be taken.');
  }
  let age = 0;
  try {
    age = now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    age = 0;
  }
  if (age <= staleMs) throw fail('update-busy', 'Another update is running.');
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    throw fail('update-busy', 'Another update is running.');
  }
  try {
    return take();
  } catch (error) {
    if (error.code === 'EEXIST') throw fail('update-busy', 'Another update is running.');
    throw fail('install-failed', 'The update lock could not be taken.');
  }
}

/** Only the last backup is kept: the older ones are of no use any more. */
export function cleanBackups(updateDirectory, keep) {
  let entries = [];
  try {
    entries = fs.readdirSync(updateDirectory);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('backup-') || name === keep) continue;
    try {
      fs.rmSync(path.join(updateDirectory, name), { recursive: true, force: true });
    } catch {
      // A backup that cannot be removed is not worth failing the update for.
    }
  }
}

/**
 * Installs a release over the extension that is running.
 *
 * The order is the same every time: the file is downloaded and checked, the
 * unpacked files are checked against the running extension, the old files
 * are moved aside, the new ones are put in place, and the host of the new
 * version replaces the old one. A failure at any point puts the old files
 * back.
 */
export async function installUpdate({
  version,
  config,
  nativeDirectory,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw fail('version-invalid', 'That is not a version number.');
  const manifest = readInstalledManifest(config);
  const target = validateTarget(config?.extensionRoot, { currentManifest: manifest });
  if (!isNewerVersion(normalized, manifest.version)) {
    throw fail('version-not-newer', 'That version is not newer than the running one.');
  }
  const updateDirectory = path.join(path.dirname(nativeDirectory), 'update');
  fs.mkdirSync(updateDirectory, { recursive: true });
  const release = acquireLock(path.join(updateDirectory, 'update.lock'), { now });

  const staging = path.join(updateDirectory, `staging-${normalized}`);
  const backup = path.join(updateDirectory, `backup-${manifest.version}`);
  try {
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
    swapExtension({ target, staging, backup });
    try {
      copyHostModules(path.join(staging, 'native'), nativeDirectory);
      copyRuntimeFiles(staging, nativeDirectory);
      writeHostConfig(nativeDirectory, {
        origin: config.origin,
        allowedRoots: config.allowedRoots,
        extensionRoot: target,
      });
    } catch (error) {
      restore(target, backup, fs.readdirSync(backup));
      throw fail('install-failed', 'The host of the new version could not be put in place.');
    }
    cleanBackups(updateDirectory, path.basename(backup));
    // The unpacked files are of no use any more: the release is installed.
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      // A staging folder that stays is not worth failing the update for.
    }
    return { version };
  } finally {
    release();
  }
}
