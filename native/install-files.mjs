// The files of the native host, shared by the installer and by the update.
//
// The host that is installed is always the one of the extension it belongs
// to: the installer copies it once, and an update copies the new one over it.
// The config.json of the host says which extension folder it belongs to, so
// the update knows where to put the new files.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runtimeFiles } from './runtime-files.mjs';

export const HOST_NAME = 'com.postora.private_terminal';
export const HOST_MANIFEST_NAME = `${HOST_NAME}.json`;

/** The ID of the extension a manifest key stands for. */
export function extensionIdFromKey(key) {
  return [...createHash('sha256').update(Buffer.from(key, 'base64')).digest().subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
}

/**
 * A file is put in place by writing it beside its place and renaming it over
 * it: a host that is running keeps the file it was started with until the
 * rename, and a failed copy never leaves half a file behind.
 */
function replaceFile(from, to) {
  const temporary = `${to}.new`;
  try {
    fs.copyFileSync(from, temporary);
    fs.renameSync(temporary, to);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* Nothing to clean. */ }
    throw error;
  }
}

/** Copies the modules of the host into the folder it is installed in. */
export function copyHostModules(source, directory) {
  fs.mkdirSync(directory, { recursive: true });
  const copied = [];
  for (const name of fs.readdirSync(source)) {
    if (!name.endsWith('.mjs')) continue;
    replaceFile(path.join(source, name), path.join(directory, name));
    copied.push(name);
  }
  return copied;
}

/** Copies the runtime the local speech needs into the folder of the host. */
export function copyRuntimeFiles(root, directory) {
  const copied = [];
  for (const relative of runtimeFiles(root)) {
    const from = path.join(root, relative);
    const to = path.join(directory, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    replaceFile(from, to);
    copied.push(relative);
  }
  return copied;
}

/**
 * The config of the host: the extension it serves, the roots it may touch,
 * and the folder the extension itself lives in.
 */
export function writeHostConfig(directory, { origin, allowedRoots, extensionRoot }) {
  const config = {
    origin,
    ...(allowedRoots ? { allowedRoots } : {}),
    ...(extensionRoot ? { extensionRoot } : {}),
  };
  const target = path.join(directory, 'config.json');
  const temporary = `${target}.new`;
  fs.writeFileSync(temporary, JSON.stringify(config));
  fs.renameSync(temporary, target);
  return config;
}

/** The launcher the browser starts the host with. */
export function writeHostLauncher(directory, nodePath) {
  const launcher = path.join(directory, 'host.cmd');
  fs.writeFileSync(launcher, `@echo off\r\n"${nodePath}" "${path.join(directory, 'host.mjs')}" %*\r\n`);
  return launcher;
}

/** The manifest the browser reads to find the host. */
export function writeHostManifest(directory, origin) {
  const manifestPath = path.join(directory, HOST_MANIFEST_NAME);
  fs.writeFileSync(manifestPath, JSON.stringify({
    name: HOST_NAME,
    description: 'Private Postora PowerShell bridge',
    path: path.join(directory, 'host.cmd'),
    type: 'stdio',
    allowed_origins: [origin],
  }, null, 2));
  return manifestPath;
}

/** Registers the host for this Windows user, for the browsers it supports. */
export function registerHost(origin, manifestPath, {
  localAppData = process.env.LOCALAPPDATA,
  spawn = spawnSync,
} = {}) {
  for (const browser of ['Google\\Chrome', 'Microsoft\\Edge', 'Chromium', 'Perplexity\\Comet', 'Comet']) {
    const result = spawn('reg.exe', ['ADD', `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { windowsHide: true, encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || 'Native host registration failed.');
  }
  if (localAppData && fs.existsSync(manifestPath) && fs.existsSync(path.join(localAppData, 'Perplexity'))) {
    const perplexityHostsDir = path.join(localAppData, 'Perplexity', 'NativeMessagingHosts');
    fs.mkdirSync(perplexityHostsDir, { recursive: true });
    replaceFile(manifestPath, path.join(perplexityHostsDir, HOST_MANIFEST_NAME));
  }
}
