// The Connectors list of the `+` menu of the composer.
//
// The menu shows the connectors of the user: a checkbox that attaches one to
// this chat, and a switch that turns it on everywhere. The attached set
// belongs to the chat it was made in, and the `@` of the composer offers the
// names of the connectors that are on.
//
// The DOM here is deliberately plainer than a browser: the menu may only use
// what a real element offers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { createConnectorsMenu } from '../src/sidepanel/connectors-menu.js';
import { createConnectorsUi } from '../src/sidepanel/connectors.js';
import { createComposerAutocomplete } from '../src/sidepanel/composer-autocomplete.js';
import { setLanguage, t } from '../src/sidepanel/i18n.js';

class FakeNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.id = '';
    this.type = '';
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.focusCount = 0;
    this.open = false;
    this._text = '';
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = value === null || value === undefined ? '' : String(value);
    for (const child of this.children.splice(0)) child.parentNode = null;
  }

  /** The page may never build markup out of a word from the worker. */
  get innerHTML() {
    return this._innerHTML ?? '';
  }

  set innerHTML(value) {
    this._innerHTML = value;
    this.ownerDocument?.violations.push('innerHTML');
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      node.parentNode?.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children.splice(0)) child.parentNode = null;
    this.append(...nodes);
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  dispatch(type, event = {}) {
    for (const handler of [...(this.listeners.get(type) ?? [])]) {
      handler({ type, target: this, preventDefault() {}, stopPropagation() {}, ...event });
    }
  }

  focus() {
    this.focusCount += 1;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
  }

  /** Every element of the tree, so a test can look for what was drawn. */
  all() {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }

  /** The inputs of the tree, so a test can press one. */
  inputs() {
    return this.all().filter((node) => node.tagName === 'INPUT');
  }

  /** The rows of the list that can take the focus. */
  querySelectorAll(selector) {
    const wanted = String(selector).split(',').map((part) => part.trim().toUpperCase());
    return this.all().filter((node) => wanted.includes(node.tagName));
  }
}

class FakeDocument {
  constructor(ids = []) {
    this.nodes = new Map();
    this.activeElement = null;
    this.violations = [];
    this.documentElement = { lang: '', dir: '' };
    for (const id of ids) this.nodes.set(id, new FakeNode('div', this));
  }

  createElement(tag) {
    return new FakeNode(tag, this);
  }

  getElementById(id) {
    return this.nodes.get(id) ?? null;
  }

  querySelectorAll() {
    return [];
  }
}

/** Every id the menu looks for, and the ones of the Settings page. */
const IDS = [
  'connectorsMenu', 'composerPlusMain', 'connectorsMenuList', 'connectorsMenuEmpty',
  'connectorsMenuHint', 'connectorsMenuError', 'connectorsMenuManage', 'connectorsMenuAsk',
  'connectorsMenuAskTitle', 'connectorsMenuAskText', 'connectorsMenuAskOn', 'connectorsMenuAskNo',
  'connectorChips',
  'connectorsList', 'connectorsEmpty', 'connectorsError', 'sumConnectors',
];

/** A connector as the worker shows it. */
function connector(over = {}) {
  return {
    id: 'c_1',
    name: 'Acme',
    kind: 'remote',
    enabled: false,
    address: 'https://acme.test/mcp',
    addressSecret: false,
    authType: 'none',
    hasKey: false,
    hasHeaders: false,
    pinned: false,
    approved: false,
    toolsChanged: false,
    status: 'off',
    error: '',
    toolCount: 0,
    askEveryCall: false,
    reviewId: '',
    ...over,
  };
}

/**
 * A worker of the test: it holds the list of the connectors and answers like
 * the worker of the extension does.
 */
function fakeWorker() {
  const state = { revision: 3, connectors: [] };
  const calls = [];

  async function request(type, payload = {}) {
    calls.push({ type, payload });
    if (type === 'connectors-list') return { revision: state.revision, connectors: state.connectors };
    if (type === 'connectors-update') {
      state.connectors = state.connectors.map((one) => (one.id === payload.id
        ? { ...one, enabled: payload.patch?.enabled === true, status: payload.patch?.enabled ? 'idle' : 'off' }
        : one));
      state.revision += 1;
      return { revision: state.revision, connectors: state.connectors };
    }
    if (type === 'connectors-review') {
      return {
        revision: state.revision,
        connectors: state.connectors,
        reviewId: 'rv_1',
        connector: { ...state.connectors.find((one) => one.id === payload.id), tools: [] },
      };
    }
    throw new Error(`Unknown request ${type}`);
  }

  return { state, calls, request };
}

/** The menu, its document and the chat it is about. */
function makeMenu(worker = fakeWorker(), { language = 'en', chat = 'chat-a' } = {}) {
  const document = new FakeDocument(IDS);
  setLanguage(language, document);
  const chats = { current: chat };
  const managed = [];
  const menu = createConnectorsMenu({
    document,
    request: worker.request,
    t,
    getSessionId: () => chats.current,
    onManage: () => managed.push(true),
  });
  return { document, menu, worker, chats, managed };
}

/** The row of a connector in the menu. */
function rowOf(document, index = 0) {
  return document.getElementById('connectorsMenuList').children[index];
}

/** The checkbox that attaches a connector. */
function attachOf(document, index = 0) {
  return rowOf(document, index).children[0];
}

/** The switch that turns a connector on. */
function switchOf(document, index = 0) {
  return rowOf(document, index).inputs()[0];
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a connector that is on is attached to this chat and shown as a chip', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: true })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  attachOf(document).dispatch('click');

  assert.deepEqual(menu.attachedIds(), ['c_1']);
  assert.equal(attachOf(document).getAttribute('aria-checked'), 'true');
  const chips = document.getElementById('connectorChips');
  assert.equal(chips.hidden, false);
  assert.match(chips.textContent, /Acme/);
  // The name of a connector is text, never markup.
  assert.deepEqual(document.violations, []);
});

test('an OAuth onboarding draft is hidden in the menu while manually saved or restored OAuth connectors stay visible', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_draft', name: 'Draft', authType: 'oauth', onboardingDraft: true, enabled: false, approved: false, pinned: false, auth: { signedIn: false, signedOut: false } }),
    connector({ id: 'c_manual', name: 'Manual OAuth', authType: 'oauth', onboardingDraft: false, enabled: false, approved: false, pinned: false, auth: { signedIn: false, signedOut: false } }),
    connector({ id: 'c_restored', name: 'Restored OAuth', authType: 'oauth', accountEmail: 'saved@acme.test', enabled: false, approved: false, pinned: false, auth: { signedIn: false, signedOut: false } }),
    connector({ id: 'c_1', name: 'Acme', enabled: true }),
  ];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  const list = document.getElementById('connectorsMenuList');
  assert.equal(list.children.length, 3);
  assert.doesNotMatch(list.textContent, /Draft/);
  assert.deepEqual(menu.connectors().map((one) => one.id), ['c_manual', 'c_restored', 'c_1']);
  assert.match(document.getElementById('sumConnectors').textContent, /1/);
});

test('the chip removes the connector from this chat', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: true })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();
  attachOf(document).dispatch('click');

  const chips = document.getElementById('connectorChips');
  const remove = chips.children[0].children[1];
  assert.ok(remove.getAttribute('aria-label'), 'the remove button names the connector');
  remove.dispatch('click');

  assert.deepEqual(menu.attachedIds(), []);
  assert.equal(chips.hidden, true);
  assert.equal(attachOf(document).getAttribute('aria-checked'), 'false');
});

test('the switch of the menu is the switch of the Settings page', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme' })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  const box = switchOf(document);
  assert.equal(box.checked, false);
  box.checked = true;
  box.dispatch('change');
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-update');
  assert.ok(call, 'the worker was asked to switch the connector');
  assert.equal(call.payload.id, 'c_1');
  assert.equal(call.payload.patch.enabled, true);
  assert.equal(call.payload.revision, 3, 'the revision the menu read is sent');

  // The Settings page reads the same list and shows the same state.
  const page = createConnectorsUi({ document, request: worker.request, t });
  await page.refresh();
  const settingsSwitch = document.getElementById('connectorsList').children[0].inputs()[0];
  assert.equal(settingsSwitch.checked, true, 'the Settings page shows the connector as on');
});

test('a connector that was switched in the Settings page is off in the menu', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: true })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  // The Settings page switches the connector off.
  const page = createConnectorsUi({ document, request: worker.request, t });
  await page.refresh();
  const settingsSwitch = document.getElementById('connectorsList').children[0].inputs()[0];
  settingsSwitch.checked = false;
  settingsSwitch.dispatch('change');
  await tick();

  // The worker tells every panel: the menu draws the new state.
  menu.applyState({ revision: worker.state.revision, connectors: worker.state.connectors });
  assert.equal(switchOf(document).checked, false, 'the menu shows the connector as off');
  assert.match(document.getElementById('connectorsMenuList').textContent, /Acme/);
});

test('attaching a connector that is off asks to turn it on first', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: false })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  attachOf(document).dispatch('click');

  assert.deepEqual(menu.attachedIds(), [], 'nothing is attached before the answer');
  const ask = document.getElementById('connectorsMenuAsk');
  assert.equal(ask.hidden, false);
  assert.match(document.getElementById('connectorsMenuAskTitle').textContent, /Acme/);
  assert.equal(worker.calls.filter((one) => one.type === 'connectors-update').length, 0, 'nothing is written yet');

  document.getElementById('connectorsMenuAskOn').dispatch('click');
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-update');
  assert.ok(call, 'the worker was asked to turn the connector on');
  assert.equal(call.payload.patch.enabled, true);
  assert.deepEqual(menu.attachedIds(), ['c_1'], 'the connector is attached once it is on');
});

test('a question about an off connector that is cancelled changes nothing', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: false })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  attachOf(document).dispatch('click');
  document.getElementById('connectorsMenuAskNo').dispatch('click');
  await tick();

  assert.deepEqual(menu.attachedIds(), []);
  assert.equal(worker.calls.filter((one) => one.type === 'connectors-update').length, 0, 'nothing was written');
  assert.equal(document.getElementById('connectorsMenuAsk').hidden, true);
});

test('the `@` of the composer offers the connectors that are on and attaches the chosen one', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_1', name: 'Acme', enabled: true }),
    connector({ id: 'c_2', name: 'Notion', enabled: false }),
  ];
  const { menu } = makeMenu(worker);
  await menu.refresh();

  const { input, list } = fakeComposer();
  const autocomplete = createComposerAutocomplete({
    input,
    list,
    getSessionId: () => 'chat-a',
    getProject: () => null,
    getConnectors: () => menu.activeConnectors(),
    onAttachConnector: (id) => { menu.attach(id); },
    request: async () => ({ entries: [] }),
    t,
    resize: () => {},
  });

  input.triggerInput('@');
  assert.equal(autocomplete.isOpen(), true);
  assert.deepEqual(autocomplete.items().map((item) => item.id), ['connector:c_1'], 'only the connector that is on is offered');

  assert.equal(input.triggerKeyDown('Enter'), true);
  assert.equal(input.value, '@Acme ');
  assert.deepEqual(menu.attachedIds(), ['c_1'], 'the chosen connector is attached');
});

test('the attached set belongs to its chat and is never shared with another one', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: true })];
  const { document, menu, chats } = makeMenu(worker);
  await menu.refresh();

  attachOf(document).dispatch('click');
  assert.deepEqual(menu.attachedIds(), ['c_1']);

  chats.current = 'chat-b';
  menu.renderChips();
  assert.deepEqual(menu.attachedIds(), [], 'the other chat has its own set');
  assert.equal(document.getElementById('connectorChips').hidden, true);

  chats.current = 'chat-a';
  menu.renderChips();
  assert.deepEqual(menu.attachedIds(), ['c_1'], 'the first chat keeps its own set');
  assert.equal(document.getElementById('connectorChips').hidden, false);
});

test('the list of the menu is reachable with the keyboard alone', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: true })];
  const { document, menu } = makeMenu(worker);
  await menu.refresh();

  menu.openList();
  assert.equal(document.getElementById('connectorsMenu').hidden, false);
  assert.equal(document.activeElement, attachOf(document), 'the first row takes the focus');

  menu.moveFocus(1);
  assert.equal(document.activeElement, switchOf(document), 'the switch is the next stop');
  menu.moveFocus(1);
  assert.equal(document.activeElement, attachOf(document), 'the list goes round');
});

test('Escape closes the menu and the focus goes back to the `+` button', () => {
  const source = fs.readFileSync(new URL('../src/sidepanel/panel.js', import.meta.url), 'utf8');
  const handler = source.slice(
    source.indexOf("document.addEventListener('keydown', (e) => {"),
    source.indexOf("\ndocument.addEventListener('click'"),
  );
  const elements = new Map();
  const listeners = new Map();
  let focused = '';
  let closed = false;
  const document = { addEventListener(type, fn) { listeners.set(type, fn); } };
  const $ = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        hidden: id !== 'composerPlusMenu',
        open: false,
        focus() { focused = id; },
      });
    }
    return elements.get(id);
  };
  const context = vm.createContext({
    document,
    $,
    closeComposerMenus() { closed = true; },
  });
  vm.runInContext(handler, context);

  const keydown = listeners.get('keydown');
  assert.ok(keydown, 'the panel listens for the Escape key');
  keydown({ key: 'Escape', defaultPrevented: false });

  assert.equal(closed, true, 'the menu is closed');
  assert.equal(focused, 'attachBtn', 'the focus goes back to the `+` button');
});

test('the task carries the connectors the user attached to this chat', async () => {
  const { attachedConnectorIds } = await import('../src/background/session-runner.js');
  assert.deepEqual(attachedConnectorIds(['c_1', 'c_2']), ['c_1', 'c_2']);
  assert.deepEqual(attachedConnectorIds(['c_1', 'c_1']), ['c_1'], 'the same id is not repeated');
  assert.deepEqual(attachedConnectorIds(['c_1', 'not an id', 42, null]), ['c_1'], 'only an id of the store is kept');
  assert.deepEqual(attachedConnectorIds('c_1'), [], 'a list is expected');
  assert.deepEqual(attachedConnectorIds(undefined), []);
});

test('the runner keeps the attached connectors and gives them to the registry', async () => {
  const store = {};
  globalThis.chrome = {
    debugger: { onDetach: { addListener() {} }, detach: async () => {} },
    tabs: { onRemoved: { addListener() {} } },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter((key) => key in store).map((key) => [key, structuredClone(store[key])])),
        set: async (obj) => Object.assign(store, structuredClone(obj)),
        remove: async (keys) => [].concat(keys).forEach((key) => delete store[key]),
      },
    },
  };
  const { SessionRunner } = await import('../src/background/session-runner.js');
  const sessions = await import('../src/sessions/store.js');
  const meta = await sessions.createStoredSession('Attached');
  const runner = new SessionRunner({ meta, body: await sessions.loadSession(meta.id), color: 'cyan', isTakenByOther: () => null, onSessionsChanged: () => {} });

  // The panel's message carries the ids, and the runner keeps them.
  const started = [];
  runner.start = (text, options) => started.push({ text, options });
  runner.receive({ type: 'run', text: 'use the connector', attachedConnectors: ['c_1'] });
  assert.deepEqual(started[0].options.attached, ['c_1']);

  // The registry is refreshed with them, so the block of the prompt lists the
  // attached connectors first.
  runner.setAttachedConnectors(['c_1', 'c_2']);
  assert.deepEqual(runner.attachedConnectorIds(), ['c_1', 'c_2']);
  const seen = [];
  runner.connectors.refresh = async (options) => { seen.push(options); };
  await runner.refreshConnectors({});
  assert.deepEqual(seen[0].attached, ['c_1', 'c_2']);

  runner.dispose();
});

/** The composer of the test: just enough of it to type in. */
function fakeComposer() {
  const inputListeners = new Map();
  const input = {
    value: '',
    selectionStart: 0,
    setSelectionRange(start) { this.selectionStart = start; },
    focus() {},
    addEventListener(name, fn) { inputListeners.set(name, fn); },
    triggerInput(val) {
      this.value = val;
      this.selectionStart = val.length;
      inputListeners.get('input')?.();
    },
    triggerKeyDown(key, opts = {}) {
      let prevented = false;
      inputListeners.get('keydown')?.({
        key,
        ...opts,
        preventDefault() { prevented = true; },
        stopPropagation() {},
      });
      return prevented;
    },
  };
  const doc = {
    createElement(tag) {
      return {
        tag,
        type: '',
        className: '',
        dir: '',
        textContent: '',
        children: [],
        attrs: {},
        listeners: new Map(),
        setAttribute(key, value) { this.attrs[key] = value; },
        addEventListener(key, fn) { this.listeners.set(key, fn); },
        append(...nodes) { this.children.push(...nodes); },
      };
    },
  };
  const list = {
    hidden: true,
    children: [],
    ownerDocument: doc,
    replaceChildren(...nodes) { this.children = nodes; },
  };
  return { input, list };
}
