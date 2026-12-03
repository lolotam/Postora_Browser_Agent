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
 * Asks the browser whether the store has a newer version. The callback form
 * works in every version of Chrome; a promise is used when there is one.
 */
export function requestUpdateCheck(runtime = globalThis.chrome?.runtime) {
  return new Promise((resolve, reject) => {
    const fn = runtime?.requestUpdateCheck;
    if (typeof fn !== 'function') { reject(new Error('no-update-check')); return; }
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    try {
      const returned = fn.call(runtime, (result) => done(result));
      if (returned && typeof returned.then === 'function') returned.then(done, fail);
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
  const state = { info: null, stage: '', error: '', working: false };
  const currentVersion = runtime?.getManifest?.()?.version ?? '';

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
    const url = state.info?.htmlUrl;
    if (!url) return;
    if (tabs?.create) tabs.create({ url });
  }

  /** The store build: the browser installs its own update, or the page opens. */
  async function storeUpdate() {
    const wait = waitForUpdate(runtime, STORE_WAIT_MS);
    try {
      const result = await requestUpdateCheck(runtime);
      if (result?.status === 'update_available' && await wait.promise) {
        runtime?.reload?.();
        return;
      }
    } finally {
      wait.cancel();
    }
    openReleasePage();
  }

  /** The private build: the native host does the work, and reloads after it. */
  // @store-strip-start
  async function privateUpdate() {
    await request('update-install', { version: state.info.version });
  }
  // @store-strip-end

  async function confirm() {
    if (!state.info || state.working) return;
    state.working = true;
    elements.confirm.disabled = true;
    elements.cancel.disabled = true;
    setError('');
    setStage('downloading');
    try {
      if (storeBuild) await storeUpdate();
      // @store-strip-start
      else await privateUpdate();
      // @store-strip-end
    } catch (error) {
      state.working = false;
      elements.confirm.disabled = false;
      elements.cancel.disabled = false;
      setStage('');
      setError(errorText(error));
    }
  }

  /** The dialog: what is installed, what is coming, and what it costs. */
  async function open() {
    if (!state.info) return;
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
    elements.current.textContent = currentVersion;
    elements.next.textContent = state.info.version;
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
