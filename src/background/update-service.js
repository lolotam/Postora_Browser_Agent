// The update service of the worker.
//
// GitHub is asked for the latest release at most once every half hour: an
// alarm every six hours, and a check when a panel opens. The answer is kept
// in the local storage, so a panel that opens later sees the same thing, and
// so the icon of the header is the same in every panel.
//
// A network that fails changes nothing: the answer that is already known stays
// known, and the panel is not told about a failure it cannot do anything with.

import { fetchLatestRelease, isNewerVersion, readReleaseInfo } from '../lib/update-check.js';

export const UPDATE_INFO_KEY = 'updateInfo';
export const UPDATE_ETAG_KEY = 'updateEtag';
export const UPDATE_CHECKED_KEY = 'updateCheckedAt';
export const UPDATE_ALARM_NAME = 'postora-update-check';
// The alarm of the worker: six hours.
export const UPDATE_ALARM_MINUTES = 360;
// The shortest time between two checks, whatever woke the worker up.
export const UPDATE_INTERVAL_MS = 30 * 60 * 1000;

/**
 * The alarm of the release check, made once.
 *
 * A worker that wakes again finds the alarm it left and does not start the
 * six hours over: a busy extension would otherwise never check again. A
 * browser without the alarms API gets no alarm and no crash.
 */
export async function ensureAlarm({
  alarms = globalThis.chrome?.alarms,
  name = UPDATE_ALARM_NAME,
  minutes = UPDATE_ALARM_MINUTES,
} = {}) {
  if (!alarms?.create || typeof alarms.get !== 'function') return false;
  try {
    if (await alarms.get(name)) return false;
    // The promise of the newer browsers is awaited: a refusal to make the
    // alarm must not escape as an error nobody waits for.
    await alarms.create(name, { periodInMinutes: minutes });
    return true;
  } catch {
    // An alarm that cannot be made is not a reason to stop the worker.
    return false;
  }
}

export function createUpdateService({
  storage = globalThis.chrome?.storage?.local,
  runtime = globalThis.chrome?.runtime,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  onChange = () => {},
} = {}) {
  let inFlight = null;

  const currentVersion = () => runtime?.getManifest?.()?.version ?? '0.0.0';

  async function read(keys) {
    if (!storage?.get) return {};
    return (await storage.get(keys)) ?? {};
  }

  /**
   * The release that is known, when it is still worth installing.
   *
   * A release that is not newer than the running extension is the version
   * that is already installed: it is dropped, so the panel never offers it
   * again and the answer of GitHub is asked for fresh.
   */
  function usable(info, version) {
    if (!info || typeof info.version !== 'string') return null;
    return isNewerVersion(info.version, version) ? info : null;
  }

  /**
   * Asks GitHub, unless the last check is recent enough. The answer is
   * written to the storage and handed to the panels.
   *
   * One check at a time: the whole check is one promise, so the cleanup of a
   * release that is not worth keeping can never write over the answer of a
   * check that is running.
   */
  function check({ force = false } = {}) {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const clock = now();
      const state = await read([UPDATE_CHECKED_KEY, UPDATE_ETAG_KEY, UPDATE_INFO_KEY]);
      const stored = state[UPDATE_INFO_KEY] ?? null;
      const running = currentVersion();
      const known = usable(stored, running);
      // The cached release is the installed one: it goes, and the answer of
      // GitHub is asked for again.
      const stale = Boolean(stored) && !known;
      const checkedAt = Number(state[UPDATE_CHECKED_KEY] ?? 0);
      if (!force && checkedAt && clock - checkedAt < UPDATE_INTERVAL_MS) {
        if (stale) await write(null, null, clock);
        return { updateInfo: known, checked: false };
      }
      let info = known;
      let etag = stale ? null : (state[UPDATE_ETAG_KEY] ?? null);
      try {
        const answer = await fetchLatestRelease({ fetchImpl, etag });
        etag = answer.etag ?? etag;
        if (answer.notModified) {
          // The release did not change: the one that is known stays known,
          // unless it is the one that is installed.
          info = stale ? null : known;
        } else {
          info = readReleaseInfo(answer.payload, { currentVersion: running, now: clock });
        }
      } catch {
        // The network failed: the answer that is known stays known.
        info = known;
        if (stale) etag = null;
      }
      await write(info, etag, clock);
      onChange(info);
      return { updateInfo: info, checked: true };
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  /**
   * Writes the release that is known, and the validator of it.
   *
   * A release that is dropped takes its validator with it: the next check
   * asks GitHub for the answer itself, and not for "nothing changed".
   */
  async function write(info, etag, checkedAt) {
    if (!storage?.set) return;
    const changes = { [UPDATE_CHECKED_KEY]: checkedAt, [UPDATE_INFO_KEY]: info ?? null };
    if (info && etag) changes[UPDATE_ETAG_KEY] = etag;
    await storage.set(changes);
    if (!info) await storage.remove?.(UPDATE_ETAG_KEY);
  }

  /**
   * What the panels show: the release that is waiting, if there is one.
   *
   * A read never writes: a check that is running may have a fresher answer,
   * and a lookup must not take it away. The cleanup of a release that is not
   * worth keeping belongs to the check.
   */
  async function info() {
    const state = await read([UPDATE_INFO_KEY]);
    return usable(state[UPDATE_INFO_KEY] ?? null, currentVersion());
  }

  return { check, info };
}
