// Register only for this Windows user and this unpacked extension's stable ID.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyHostModules,
  copyRuntimeFiles,
  extensionIdFromKey,
  registerHost,
  writeHostConfig,
  writeHostLauncher,
  writeHostManifest,
} from './install-files.mjs';
import { checkRuntime } from './runtime-check.mjs';

if (process.platform !== 'win32') throw new Error('The private native host currently supports Windows only.');
const source = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(source, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
if (!manifest.key) throw new Error('Install from the private build, which retains manifest.key.');
const id = extensionIdFromKey(manifest.key);
const origin = `chrome-extension://${id}/`;
const directory = path.join(process.env.LOCALAPPDATA, 'Postora', 'native');
// These characters have special meaning even inside a quoted batch argument.
if ([directory, process.execPath].some((value) => /[%!"\r\n]/.test(value))) throw new Error('Unsupported special characters in the native host or Node path.');

copyHostModules(source, directory);
copyRuntimeFiles(root, directory);

const allowedRoots = process.env.POSTORA_ALLOWED_ROOTS
  ? process.env.POSTORA_ALLOWED_ROOTS.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean)
  : undefined;
// The folder the extension lives in: an update puts the new files here.
writeHostConfig(directory, { origin, allowedRoots, extensionRoot: root });
writeHostLauncher(directory, process.execPath);
const hostManifest = writeHostManifest(directory, origin);
registerHost(origin, hostManifest);
// The local speech runtime is a native library and needs a Visual C++ runtime
// this installer does not install: a machine-wide redistributable is the
// user's decision. The check runs in a child process, so an old runtime is a
// message here and not a crash of the installer.
const runtime = await checkRuntime();

console.log(`Private host installed for ${origin}\n${hostManifest}\nReload the unpacked extension. Select Full access in the chat to run commands without per-command approval.`);
if (runtime.ok) {
  console.log(`Local speech runtime ready${runtime.version ? ` (Visual C++ ${runtime.version})` : ''}.`);
} else {
  console.log(`Local speech (Nemotron) is not ready: ${runtime.reason}\n${runtime.instruction}`);
}
