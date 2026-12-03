// The update button of the header, and the dialog that asks before the update.
//
// The panel is driven with stand-ins for its pieces, the way the other panels
// of the project are tested.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateUi, requestUpdateCheck } from '../src/sidepanel/update-ui.js';
import { MESSAGES } from '../src/sidepanel/messages.js';

function fakeElement() {
  const listeners = new Map();
  const attributes = new Map();
  const classes = new Set();
  const el = {
    value: '',
    textContent: '',
    title: '',
    hidden: false,
    disabled: false,
    open: false,
    showModalCount: 0,
    closeCount: 0,
    classList: {
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const results = [];
      for (const fn of listeners.get(type) ?? []) results.push(fn({ type, target: el, preventDefault() {}, ...event }));
      return results.length === 1 ? results[0] : results;
    },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    showModal() { el.showModalCount += 1; el.open = true; },
    close() { el.closeCount += 1; el.open = false; },
  };
  return el;
}

function fakeElements() {
  return {
    button: fakeElement(),
    dot: fakeElement(),
    dialog: fakeElement(),
    current: fakeElement(),
    next: fakeElement(),
    explain: fakeElement(),
    source: fakeElement(),
    status: fakeElement(),
    error: fakeElement(),
    cancel: fakeElement(),
    confirm: fakeElement(),
  };
}

/** The words of the panel: the real ones, so a missing key shows up. */
function translate(key, vars = {}) {
  const text = MESSAGES.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''));
}

function fakeRuntime({ version = '1.0.0', check = async () => ({ status: 'no_update' }) } = {}) {
  const listeners = [];
  const reloaded = [];
  return {
    reloaded,
    runtime: {
      getManifest: () => ({ version }),
      // The promise form of Chrome: it answers with {status, details}.
      requestUpdateCheck: () => check().then((result) => {
        if (result?.status === 'update_available') {
          // The browser says the update is ready, the way it does.
          setTimeout(() => { for (const fn of [...listeners]) fn(); }, 0);
        }
        return result;
      }),
      onUpdateAvailable: {
        addListener: (fn) => listeners.push(fn),
        removeListener: (fn) => {
          const at = listeners.indexOf(fn);
          if (at >= 0) listeners.splice(at, 1);
        },
      },
      reload: () => reloaded.push(true),
    },
  };
}

function setup({ runtime = fakeRuntime(), tabs = null, storeBuild = false, request = async () => ({ agentRunning: false }) } = {}) {
  const elements = fakeElements();
  const ui = createUpdateUi({ elements, t: translate, request, runtime: runtime.runtime, tabs, storeBuild });
  return { elements, ui, runtime };
}

// ---------- the button ----------

test('the button is not there while no release waits, and it is there when one does', () => {
  const { elements, ui } = setup();
  assert.equal(elements.button.hidden, true, 'there is no button without an update');
  ui.applyInfo(null);
  assert.equal(elements.button.hidden, true);
  assert.equal(elements.dot.hidden, true);

  ui.applyInfo({ version: '1.1.0', htmlUrl: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0', publishedAt: null, checkedAt: 1 });
  assert.equal(elements.button.hidden, false, 'the button is there');
  assert.equal(elements.dot.hidden, false, 'the dot says there is something new');
});

test('the tooltip names the version that waits, and it is read out as well', () => {
  const { elements, ui } = setup();
  ui.applyInfo({ version: '1.1.0' });
  assert.equal(elements.button.title, 'Update available: v1.1.0');
  assert.equal(elements.button.getAttribute('aria-label'), 'Update available: v1.1.0');

  // The language changes: the words change with it.
  elements.button.title = 'Update available';
  ui.updateLanguage();
  assert.equal(elements.button.title, 'Update available: v1.1.0');
});

test('a release the panel cannot read is not shown', () => {
  const { elements, ui } = setup();
  ui.applyInfo({ version: '1.1.0' });
  ui.applyInfo({});
  assert.equal(elements.button.hidden, true);
  ui.applyInfo(null);
  assert.equal(elements.button.hidden, true);
});

test('a release that is already installed is never shown', () => {
  const { elements, ui } = setup();
  ui.applyInfo({ version: '1.0.0' });
  assert.equal(elements.button.hidden, true, 'the running version is not an update');
  ui.applyInfo({ version: '0.9.0' });
  assert.equal(elements.button.hidden, true, 'an older version is not an update');
  ui.applyInfo({ version: '1.1.0' });
  assert.equal(elements.button.hidden, false, 'a newer version is');
});

// ---------- the dialog ----------

test('the dialog says what is installed, what is coming, where it comes from, and what it costs', async () => {
  const { elements, ui } = setup();
  ui.applyInfo({ version: '1.1.0', htmlUrl: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0' });
  await ui.open();
  assert.equal(elements.dialog.showModalCount, 1);
  assert.equal(elements.current.textContent, '1.0.0');
  assert.equal(elements.next.textContent, '1.1.0');
  assert.equal(elements.explain.textContent, translate('update.explain'));
  assert.equal(elements.source.textContent, translate('update.source'));
  assert.equal(elements.error.hidden, true, 'there is nothing wrong yet');
  assert.equal(elements.confirm.disabled, false);
});

test('a task that works right now stops the update, and the dialog says why', async () => {
  const { elements, ui } = setup({ request: async () => ({ agentRunning: true }) });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  assert.equal(elements.confirm.disabled, true, 'the update cannot start while a task works');
  assert.equal(elements.error.hidden, false);
  assert.equal(elements.error.textContent, translate('update.busy'));
});

test('an update that is already running stops another one, and the dialog says why', async () => {
  const { elements, ui } = setup({ request: async () => ({ agentRunning: false, updating: true }) });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  assert.equal(elements.confirm.disabled, true, 'the update cannot start while another one runs');
  assert.equal(elements.error.textContent, translate('update.error.update-busy'));
});

test('the private build asks the worker to install the release, and shows the progress', async () => {
  const asked = [];
  let release;
  const { elements, ui } = setup({ request: async (type, payload) => {
    asked.push({ type, payload });
    if (type === 'update-install') return new Promise((resolve) => { release = resolve; });
    return {};
  } });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked.filter((entry) => entry.type === 'update-install'), [{ type: 'update-install', payload: { version: '1.1.0' } }]);
  assert.equal(elements.status.hidden, false, 'the work of the host is shown');
  assert.equal(elements.confirm.disabled, true, 'the button cannot be pressed twice');
  release({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.confirm.disabled, false, 'the dialog is ready again');
});

test('a failure is shown with the words of its own code', async () => {
  const { elements, ui } = setup({
    request: async (type) => {
      if (type === 'update-install') {
        const error = new Error('digest');
        error.code = 'digest-mismatch';
        throw error;
      }
      return {};
    },
  });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.error.hidden, false);
  assert.equal(elements.error.textContent, translate('update.error.digest-mismatch'));
  assert.equal(elements.confirm.disabled, false, 'the button is ready for another try');
});

test('a failure the panel does not know is said in general, without the words of the host', async () => {
  const { elements, ui } = setup({
    request: async (type) => {
      if (type === 'update-install') throw new Error('C:\\Users\\someone\\AppData\\Postora\\update\\staging-1.1.0');
      return {};
    },
  });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.error.textContent, translate('update.error.unknown'));
  assert.doesNotMatch(elements.error.textContent, /someone|AppData/);
});

test('the cancel button closes the dialog', async () => {
  const { elements, ui } = setup();
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.cancel.dispatch('click');
  assert.equal(elements.dialog.closeCount, 1);
});

// ---------- the store build ----------

test('the check of the browser is asked with a promise and with a callback', async () => {
  const promised = await requestUpdateCheck({ requestUpdateCheck: () => Promise.resolve({ status: 'no_update', details: null }) });
  assert.deepEqual(promised, { status: 'no_update', details: null });
  // The callback of the older browsers answers with a status and a detail.
  const called = await requestUpdateCheck({ requestUpdateCheck: (callback) => { callback('update_available', { version: '1.1.0' }); } });
  assert.deepEqual(called, { status: 'update_available', details: { version: '1.1.0' } });
  await assert.rejects(requestUpdateCheck({}), /no-update-check/);
});

test('the store build asks the browser for an update, and reloads when there is one', async () => {
  const runtime = fakeRuntime({ check: async () => ({ status: 'update_available', details: { version: '1.1.0' } }) });
  const { elements, ui } = setup({ runtime, storeBuild: true });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(runtime.reloaded, [true], 'the extension is reloaded for the store update');
});

test('the store build opens the release page when the browser has no update', async () => {
  const opened = [];
  const asked = [];
  const runtime = fakeRuntime({ check: async () => ({ status: 'no_update', details: null }) });
  const { elements, ui } = setup({
    runtime,
    storeBuild: true,
    tabs: { create: (options) => opened.push(options) },
    request: async (type, payload) => { asked.push({ type, payload }); return type === 'update-begin' ? { token: 'gate-1' } : {}; },
  });
  ui.applyInfo({ version: '1.1.0', htmlUrl: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(opened, [{ url: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0' }]);
  assert.deepEqual(runtime.reloaded, [], 'nothing was reloaded');
  // The worker holds the gate of the tasks while the browser gets its update.
  assert.deepEqual(asked.map((entry) => entry.type), ['update-state', 'update-begin', 'update-end']);
});

test('the store build reloads only when no task works right now', async () => {
  const runtime = fakeRuntime({ check: async () => ({ status: 'update_available', details: { version: '1.1.0' } }) });
  const { elements, ui } = setup({
    runtime,
    storeBuild: true,
    request: async (type) => (type === 'update-state' ? { agentRunning: true } : {}),
  });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(runtime.reloaded, [], 'a task that works right now is not ended by the reload');
  assert.equal(elements.error.textContent, translate('update.busy'));
});

test('the store build opens the release page when the browser throttles the check', async () => {
  const opened = [];
  const runtime = fakeRuntime({ check: async () => ({ status: 'throttled', details: null }) });
  const { elements, ui } = setup({ runtime, storeBuild: true, tabs: { create: (options) => opened.push(options) } });
  ui.applyInfo({ version: '1.1.0', htmlUrl: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opened.length, 1, 'the release page is opened');
});

test('the dialog is ready again after the store build opened the release page', async () => {
  const runtime = fakeRuntime({ check: async () => ({ status: 'no_update', details: null }) });
  const { elements, ui } = setup({ runtime, storeBuild: true, tabs: { create: () => {} } });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(elements.confirm.disabled, false, 'the button is not stuck');
  assert.equal(elements.cancel.disabled, false, 'the cancel button is not stuck');
  assert.equal(elements.status.hidden, true, 'the progress is gone');
  assert.equal(elements.dialog.closeCount, 1, 'the dialog is closed: the release page is open');
  // And the dialog may be opened again.
  await ui.open();
  assert.equal(elements.dialog.showModalCount, 2);
});

test('the confirmation installs the version the user read, and not one that arrived later', async () => {
  const asked = [];
  const { elements, ui } = setup({ request: async (type, payload) => { asked.push({ type, payload }); return {}; } });
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  // A check lands while the dialog is open and names another release.
  ui.applyInfo({ version: '1.2.0' });
  assert.equal(elements.dialog.closeCount, 1, 'the dialog of the old release is closed');
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked.filter((entry) => entry.type === 'update-install'), [], 'nothing is installed');
});

test('a release that changes while the dialog opens is refused, and the dialog says so', async () => {
  const asked = [];
  let uiRef = null;
  const { elements, ui } = setup({
    request: async (type, payload) => {
      asked.push({ type, payload });
      // The release changes while the worker is asked.
      if (type === 'update-state') uiRef.applyInfo({ version: '1.2.0' });
      return {};
    },
  });
  uiRef = ui;
  ui.applyInfo({ version: '1.1.0' });
  await ui.open();
  assert.equal(elements.error.textContent, translate('update.error.changed'));
  elements.confirm.dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked.filter((entry) => entry.type === 'update-install'), [], 'nothing is installed');
});

// ---------- the words ----------

test('every word of the update exists in both languages', () => {
  const keys = [
    'update.available', 'update.availableShort', 'update.title', 'update.current', 'update.newVersion',
    'update.explain', 'update.source', 'update.confirm', 'update.busy', 'update.done',
    'update.stage.downloading', 'update.stage.verifying', 'update.stage.installing',
    'update.error.unknown', 'update.error.changed', 'update.error.version-invalid', 'update.error.version-not-newer', 'update.error.busy',
    'update.error.update-busy', 'update.error.host-missing', 'update.error.host-too-old', 'update.error.download-failed',
    'update.error.digest-missing', 'update.error.digest-mismatch', 'update.error.zip-unsafe',
    'update.error.zip-too-many', 'update.error.zip-too-large', 'update.error.zip-bomb',
    'update.error.staging-invalid', 'update.error.key-mismatch', 'update.error.target-checkout',
    'update.error.target-invalid', 'update.error.install-failed',
  ];
  for (const language of Object.keys(MESSAGES)) {
    for (const key of keys) assert.ok(MESSAGES[language][key], `${language} is missing ${key}`);
  }
});
