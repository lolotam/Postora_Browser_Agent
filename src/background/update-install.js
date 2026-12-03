// @store-strip-start
// The private build installs an update through the native host.
//
// The host does the work: it downloads the release from GitHub, checks its
// hash, unpacks it safely, and puts it in place of the running extension. The
// extension only says which version it wants and shows what the host says.
//
// None of this is in the store build. The store build never downloads code:
// its update button asks the browser whether the store has a newer version,
// and opens the release page otherwise.

import { HOST_NAME } from '../native/client.js';
import { isNewerVersion, parseSemver } from '../lib/update-check.js';

export const LAST_UPDATE_KEY = 'lastUpdate';
// The host downloads for two minutes at most; ten minutes is far past that.
export const UPDATE_DEADLINE_MS = 10 * 60 * 1000;

// The stages the host reports while it works.
export const UPDATE_STAGES = ['downloading', 'verifying', 'installing'];

/**
 * One native request, with the progress of the host on the way.
 *
 * A reply without a code comes from a host that was installed before this
 * feature: it does not know the request and answers with the error of its own
 * command check. The panel says so instead of showing a failure nobody can
 * act on.
 */
function nativeUpdate({ version, onProgress, runtime = globalThis.chrome?.runtime }) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = runtime.connectNative(HOST_NAME);
    } catch (error) {
      const failure = new Error('The native host could not be reached.');
      failure.code = 'host-missing';
      reject(failure);
      return;
    }
    let settled = false;
    // True from the moment the host puts the files in place.
    let installing = false;
    // A host that is connected and never answers must not hold the gate of the
    // tasks for ever: the request ends after a deadline.
    let stage = '';
    const arm = () => {
      clearTimeout(deadline);
      return setTimeout(() => {
        const failure = new Error('The native host did not answer in time.');
        failure.code = 'install-failed';
        finish(failure);
      }, UPDATE_DEADLINE_MS);
    };
    let deadline = null;
    deadline = arm();
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { port.disconnect(); } catch { /* Already disconnected. */ }
      if (error) reject(error);
      else resolve(value);
    };
    port.onMessage.addListener((reply) => {
      if (reply?.type === 'progress') {
        if (UPDATE_STAGES.includes(reply.stage)) {
          onProgress?.(reply.stage);
          stage = reply.stage;
          // Every stage of the host is a sign of life: the timer starts again.
          if (!installing) deadline = arm();
        }
        // From the moment the host puts the files in place the request is not
        // given up on a timer: ending it then would open the gate of the tasks
        // in the middle of the swap. The host ending the connection still ends it.
        if (reply.stage === 'installing') {
          installing = true;
          clearTimeout(deadline);
        }
        return;
      }
      if (reply?.type === 'update-installed') {
        finish(null, { version: reply.version });
        return;
      }
      if (reply?.error) {
        const failure = new Error(reply.error);
        failure.code = typeof reply.code === 'string' && reply.code ? reply.code : 'host-too-old';
        finish(failure);
        return;
      }
      finish(new Error('The native host sent an answer the extension does not know.'));
    });
    port.onDisconnect.addListener(() => {
      // A host that goes away while it installs is not a host that was never
      // there: the files may be half replaced, and the user is told to look.
      const failure = new Error('The native host closed the connection.');
      // Before any stage the host was never reached; after a stage but before
      // the files move, nothing was changed; after that the files may be half
      // replaced.
      failure.code = installing ? 'install-interrupted' : (stage ? 'install-failed' : 'host-missing');
      finish(failure);
    });
    try {
      port.postMessage({ type: 'update-install', version });
    } catch (error) {
      const failure = new Error('The update request could not be sent.');
      failure.code = 'host-missing';
      finish(failure);
    }
  });
}

/**
 * Installs a release, and reloads the extension when it is in place.
 *
 * The version has to be a strict version and a newer one than the running
 * extension. A task that works right now is not interrupted: the update is
 * refused, and the panel says why.
 */
export async function installUpdate(version, {
  runtime = globalThis.chrome?.runtime,
  storage = globalThis.chrome?.storage?.local,
  isBusy = () => false,
  onProgress = () => {},
  onInstalled = () => {},
} = {}) {
  const parsed = parseSemver(version);
  if (!parsed) {
    const failure = new Error('That is not a version number.');
    failure.code = 'version-invalid';
    throw failure;
  }
  const current = runtime?.getManifest?.()?.version ?? '0.0.0';
  if (!isNewerVersion(version, current)) {
    const failure = new Error('That version is not newer than the running one.');
    failure.code = 'version-not-newer';
    throw failure;
  }
  if (isBusy()) {
    const failure = new Error('A task is running.');
    failure.code = 'busy';
    throw failure;
  }
  const result = await nativeUpdate({ version, onProgress, runtime });
  // The files are already replaced: the notice is a courtesy, and a storage
  // that refuses it must not keep the extension from reloading.
  try {
    await storage?.set?.({ [LAST_UPDATE_KEY]: { from: current, to: result.version, at: Date.now() } });
  } catch {
    // The notice is lost; the update is installed.
  }
  onInstalled(result);
  runtime?.reload?.();
  return result;
}
// @store-strip-end
