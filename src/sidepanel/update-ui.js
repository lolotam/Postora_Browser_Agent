// The update button of the header, and the dialog that asks before an update.
//
// The button only exists while a newer release is known. Its tooltip says
// which version is waiting. The dialog says what the update does, where it
// comes from, and what it costs: the extension reloads, running work stops,
// and the account and the settings stay.
//
// The store build never downloads code here: it asks the browser whether the
// store has a newer version, and opens the release page when it does not.

import { isNewerVersion } from '../lib/update-check.js';

export const UPDATE_STAGES = ['downloading', 'verifying', 'installing'];
// How long the browser may take to have a store update ready.
const STORE_WAIT_MS = 30000;

function waitForUpdate(runtime, timeoutMs) {
  let timer = null;
  let listener = null;
  const promise = new Promise((resolve) => {
    listener = () => { clearTimeout(timer); resolve(true); };
    timer = setTimeout(() => resolve(false), timeoutMs);
    runtime?.onUpdateAvailable?.addListener?.(listener);
  });
  return {
    promise,
    cancel() {
      clearTimeout(timer);
      runtime?.onUpdateAvailable?.removeListener?.(listener);
    },
  };
}

/**
 * Asks the browser whether the store has a newer version.
 *
 * The promise form answers with `{status, details}`. The callback form of the
 * older browsers answers with `(status, details)`, where the status is a
 * string. Both are read the same way here, so the answer of the browser is
 * never mistaken for something else.
 */
export function requestUpdateCheck(runtime = globalThis.chrome?.runtime) {
  return new Promise((resolve, reject) => {
    const fn = runtime?.requestUpdateCheck;
    if (typeof fn !== 'function') { reject(new Error('no-update-check')); return; }
    let settled = false;
    const done = (status, details) => {
      if (settled) return;
      settled = true;
      resolve(typeof status === 'string' ? { status, details: details ?? null } : (status ?? {}));
    };
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    try {
      const returned = fn.call(runtime, (status, details) => done(status, details));
      if (returned && typeof returned.then === 'function') returned.then((result) => done(result?.status, result?.details), fail);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * The update of the panel.
 *
 * `elements` are the pieces of the header and of the dialog, so the whole
 * thing can be driven without a browser. `request` asks the worker, and only
 * the worker knows whether a task is running and what the release is.
 */
export function createUpdateUi({
  elements,
  t,
  request,
  runtime = globalThis.chrome?.runtime,
  tabs = globalThis.chrome?.tabs,
  storeBuild = false,
  onNotice = () => {},
} = {}) {
  const state = { info: null, shown: null, stage: '', error: '', working: false };
  const currentVersion = runtime?.getManifest?.()?.version ?? '';
  // The gate of the tasks, while the extension updates itself.
  let gateToken = null;

  function applyTitle() {
    if (!state.info) return;
    const label = t('update.available', { version: state.info.version });
    elements.button.title = label;
    elements.button.setAttribute?.('aria-label', label);
  }

  /**
   * The button is there only while a newer release waits.
   *
   * A release that is not newer than the running extension is the version
   * that is already installed: it is not shown, whatever the worker cached.
   */
  function applyInfo(info) {
    const usable = info && typeof info.version === 'string' && isNewerVersion(info.version, currentVersion) ? info : null;
    state.info = usable;
    elements.button.hidden = !usable;
    elements.dot.hidden = !usable;
    applyTitle();
    // A release that is not the one the dialog shows closes the dialog: the
    // confirmation would install a version the user never read.
    if (state.shown && (!usable || usable.version !== state.shown.version)) {
      state.shown = null;
      if (elements.dialog.open) close();
    }
  }

  function setStage(stage) {
    state.stage = UPDATE_STAGES.includes(stage) ? stage : '';
    elements.status.hidden = !state.stage;
    elements.status.textContent = state.stage ? t(`update.stage.${state.stage}`) : '';
  }

  function setError(message) {
    state.error = message ?? '';
    elements.error.hidden = !state.error;
    elements.error.textContent = state.error;
  }

  /** The words of a failure: the code the worker sent, or a plain refusal. */
  function errorText(error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (code) {
      const key = `update.error.${code}`;
      const text = t(key);
      if (text !== key) return text;
    }
    return t('update.error.unknown');
  }

  function openReleasePage() {
    const url = state.shown?.htmlUrl ?? state.info?.htmlUrl;
    if (!url) return;
    if (tabs?.create) tabs.create({ url });
  }

  /**
   * The store build: the browser installs its own update, or the page opens.
   *
   * The browser answers with the status of the check: `update_available`,
   * `no_update` or `throttled`. Only the first one leads to a reload, and
   only when the browser says the update is ready. Every other answer opens
   the release page, so the user can get the release there.
   *
   * The worker holds the gate of the tasks while this happens: the reload
   * does not end a task that another panel started in the meantime.
   */
  async function storeUpdate() {
    const gate = await request('update-begin');
    gateToken = gate?.token ?? null;
    try {
      const wait = waitForUpdate(runtime, STORE_WAIT_MS);
      try {
        const result = await requestUpdateCheck(runtime);
        if (result?.status === 'update_available' && await wait.promise) {
          // The state is checked again right before the reload: a task that
          // works right now would end in the middle of it.
          const snapshot = await request('update-state').catch(() => null);
          if (snapshot?.agentRunning) {
            setError(t('update.busy'));
            return { reloaded: false, opened: false };
          }
          runtime?.reload?.();
          return { reloaded: true, opened: false };
        }
      } finally {
        wait.cancel();
      }
      openReleasePage();
      return { reloaded: false, opened: true };
    } finally {
      // The gate is given back when the extension does not reload.
      await releaseGate();
    }
  }

  /**
   * Gives the gate of the tasks back.
   *
   * The gate belongs to the panel that took it: only that panel may give it
   * back, and it is given back when the panel goes away, so that a panel that
   * is closed in the middle does not hold it for ever.
   */
  async function releaseGate() {
    const token = gateToken;
    gateToken = null;
    if (!token) return;
    await request('update-end', { token }).catch(() => {});
  }

  globalThis.addEventListener?.('pagehide', () => { void releaseGate(); });
  globalThis.addEventListener?.('beforeunload', () => { void releaseGate(); });

  /** The private build: the native host does the work, and reloads after it. */
  // @store-strip-start
  async function privateUpdate() {
    // The version the user read, and not the one that may have arrived while
    // the dialog was open.
    await request('update-install', { version: state.shown.version });
  }
  // @store-strip-end

  async function confirm() {
    // The release the user read is the release that is installed. The dialog
    // keeps its own copy of it, so a check that lands while the dialog is
    // open cannot change what is installed.
    const shown = state.shown;
    if (!shown || state.working) return;
    if (!state.info || state.info.version !== shown.version) {
      // The release the user read is not the one that is known any more.
      state.shown = null;
      setError(t('update.error.changed'));
      return;
    }
    state.working = true;
    elements.confirm.disabled = true;
    elements.cancel.disabled = true;
    setError('');
    setStage('downloading');
    try {
      if (storeBuild) {
        const outcome = await storeUpdate();
        if (outcome?.opened) close();
        return;
      }
      // @store-strip-start
      else await privateUpdate();
      // @store-strip-end
    } catch (error) {
      setError(errorText(error));
    } finally {
      // Whatever happened, the dialog is ready again: the extension reloads
      // (and the panel goes with it), or the user may try once more.
      state.working = false;
      elements.confirm.disabled = false;
      elements.cancel.disabled = false;
      setStage('');
    }
  }

  /**
   * The dialog: what is installed, what is coming, and what it costs.
   */
  async function open() {
    const info = state.info;
    if (!info) return;
    // The release the dialog shows is the one it keeps: the confirmation
    // installs that version, and not another one that arrived meanwhile.
    state.shown = { version: info.version, htmlUrl: info.htmlUrl };
    let busy = false;
    let updating = false;
    try {
      const snapshot = await request('update-state');
      busy = Boolean(snapshot?.agentRunning);
      updating = Boolean(snapshot?.updating);
    } catch {
      // A worker that cannot answer is not a reason to pretend nothing runs:
      // the install itself refuses a running task.
    }
    // The release may have changed while the worker was asked.
    if (!state.info || state.info.version !== info.version) {
      state.shown = null;
      setError(t('update.error.changed'));
      elements.current.textContent = currentVersion;
      elements.next.textContent = info.version;
      elements.explain.textContent = t('update.explain');
      elements.source.textContent = t('update.source');
      setStage('');
      elements.confirm.disabled = true;
      elements.dialog.showModal();
      return;
    }
    elements.current.textContent = currentVersion;
    elements.next.textContent = info.version;
    elements.explain.textContent = t('update.explain');
    elements.source.textContent = t('update.source');
    setStage('');
    setError(busy ? t('update.busy') : (updating ? t('update.error.update-busy') : ''));
    elements.confirm.disabled = busy || updating;
    elements.dialog.showModal();
  }

  function close() {
    elements.dialog.close();
  }

  elements.button.addEventListener('click', () => { void open(); });
  elements.confirm.addEventListener('click', () => { void confirm(); });
  elements.cancel.addEventListener('click', () => { close(); });
  // There is no button until a release waits.
  applyInfo(null);

  return {
    applyInfo,
    applyTitle,
    open,
    close,
    confirm,
    setStage,
    setError,
    errorText,
    /** Asks the worker what it knows, and shows it. */
    async refresh() {
      try {
        const answer = await request('update-check');
        applyInfo(answer?.updateInfo ?? null);
      } catch {
        // The worker is not there: the button keeps what it had.
      }
    },
    updateLanguage() {
      applyTitle();
    },
    state,
  };
}
