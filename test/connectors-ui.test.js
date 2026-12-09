// The Connectors page of the Settings.
//
// The page edits the configuration of the connectors and shows what the worker
// answers. It never talks to a server and it never holds a key: the worker
// sends the list, the tests and the approvals, and a stored key is never sent
// back — the page only says that there is one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createConnectorsUi } from '../src/sidepanel/connectors.js';
import { REMOTE_PRESETS, canonicalPresetUrl, findRemotePresetByUrl } from '../src/connectors/remote-presets.js';
import { setLanguage, t } from '../src/sidepanel/i18n.js';

// A DOM with just enough of itself to draw in. It is deliberately plainer
// than a browser: the page may only use what a real element offers.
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

  removeEventListener(type, handler) {
    const list = this.listeners.get(type) ?? [];
    const at = list.indexOf(handler);
    if (at >= 0) list.splice(at, 1);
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

  /** Every element in the tree, so a test can look for what was drawn. */
  all() {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }

  /** The inputs of the tree, so a test can press one. */
  inputs() {
    return this.all().filter((node) => node.tagName === 'INPUT');
  }
}

class FakeDocument {
  constructor(ids = []) {
    this.nodes = new Map();
    this.activeElement = null;
    this.violations = [];
    this.documentElement = {};
    for (const id of ids) this.nodes.set(id, new FakeNode('div', this));
    // The fields of the keys hold their input, like the page of the extension
    // does: the "saved" line is drawn beside it.
    for (const id of ['connectorTokenInput', 'connectorHeaderValue']) {
      const field = new FakeNode('label', this);
      field.append(this.nodes.get(id));
      this.nodes.get(id).parentNode = field;
    }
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

/** Every id the page looks for. */
const IDS = [
  'connectorsList', 'connectorsUnconnectedList', 'connectorsTabConnected', 'connectorsTabUnconnected',
  'connectorsConnectedCount', 'connectorsUnconnectedCount', 'connectorsConnectedPanel', 'connectorsUnconnectedPanel',
  'connectorsEmpty', 'connectorsError', 'connectorsAdd', 'sumConnectors',
  'connectorLogo', 'connectorName', 'connectorNameEditBtn', 'connectorEmailSub', 'connectorConnectedBadge', 'connectorDisconnect',
  'connectorInlineEditor', 'connectorInlineNameInput', 'connectorInlineEmailInput', 'connectorInlineCancel', 'connectorInlineSave',
  'connectorSubtabOverview', 'connectorSubtabPermissions', 'connectorOverviewPanel', 'connectorPermissionsPanel',
  'connectorAddress', 'connectorCopyUrl', 'connectorOverviewEmail', 'connectorOverviewRead', 'connectorOverviewWrite',
  'connectorShowAllToolsBtn', 'connectorOverviewFrom', 'connectorOverviewSafety',
  'connectorSignIn', 'connectorSignInRow', 'connectorSignInState', 'connectorSignInBtn', 'connectorSignOutBtn',
  'connectorClientIdField', 'connectorClientIdInput', 'connectorOauthNote',
  'connectorEnabled', 'connectorAskEveryCall', 'connectorTest', 'connectorEdit', 'connectorRemove',
  'connectorStatus', 'connectorError', 'connectorLastError',
  'connectorPermGroups', 'connectorAllGroupBar', 'connectorBulkAll', 'connectorReadGroupBar', 'connectorReadGroupToggle', 'connectorReadGroupCount', 'connectorBulkRead',
  'connectorWriteGroupBar', 'connectorWriteGroupToggle', 'connectorWriteGroupCount', 'connectorBulkWrite',
  'connectorTools', 'connectorToolsNote', 'connectorReview',
  'connectorDialog', 'connectorDialogTitle', 'connectorDialogError', 'connectorDialogCancel', 'connectorDialogSignIn',
  'connectorDialogClientIdField', 'connectorDialogDocsLink', 'connectorDialogClientIdInput',
  'connectorDialogSave', 'connectorNameInput', 'connectorAddressInput', 'connectorEmailInput', 'connectorAuthType',
  'connectorTokenField', 'connectorTokenInput', 'connectorGetKeyLink', 'connectorHeadersField', 'connectorHeaderName',
  'connectorHeaderValue', 'connectorSecretAddress', 'connectorTabWebsite', 'connectorTabLocal',
  'connectorTabImport', 'connectorPanelWebsite', 'connectorPanelLocal',
  'connectorLocalPresets', 'connectorLocalFields', 'connectorLocalCustomBtn', 'connectorLocalCustom',
  'connectorLocalCommandInput', 'connectorLocalArgsInput', 'connectorLocalCwdInput',
  'connectorLocalVars', 'connectorLocalVarAdd', 'connectorLocalLine',
  'connectorLocalCard', 'connectorLocalStatus', 'connectorLocalApproval', 'connectorLocalStart',
  'connectorLocalStop', 'connectorLocalProgram', 'connectorLocalHashes', 'connectorLocalStderr',
  'connectorLocalError',
  'connectorReviewDialog', 'connectorReviewTitle', 'connectorReviewTools',
  'connectorReviewError', 'connectorReviewCancel', 'connectorReviewApprove', 'connectorRemoveDialog',
  'connectorRemoveText', 'connectorRemoveCancel', 'connectorRemoveConfirm',
  'connectorConfirmDialog', 'connectorConfirmText', 'connectorConfirmReason', 'connectorConfirmAddress',
  'connectorConfirmRecipient', 'connectorConfirmAllow', 'connectorConfirmDeny',
];

/** The state of a sign-in, as the worker shows it. */
function authState(over = {}) {
  return {
    method: 'none',
    signedIn: false,
    needsSignIn: false,
    signedOut: false,
    issuerHost: '',
    clientId: '',
    expiresAt: 0,
    ...over,
  };
}

/** A connector as the worker shows it. */
function connector(over = {}) {
  return {
    id: 'c_1',
    name: 'Acme',
    kind: 'remote',
    enabled: false,
    address: 'https://acme.test/mcp',
    addressSecret: false,
    onboardingDraft: false,
    onboardingActive: false,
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
    auth: authState(),
    ...over,
  };
}

/** A local connector, as the worker shows it. */
function localConnector(over = {}) {
  return connector({
    kind: 'local',
    address: '',
    local: { command: 'node', args: [], cwd: '', envNames: [], hasEnv: false },
    ...over,
  });
}

/** A tool as the worker shows it. */
function tool(over = {}) {
  return {
    name: 'echo',
    protocolName: 'echo',
    description: 'Says back what it is given.',
    hint: false,
    access: 'write',
    enabled: false,
    chosen: false,
    ...over,
  };
}

/**
 * A worker of the test: it holds the list of the connectors and the list of
 * the tools, and it answers like the worker of the extension does.
 */
function fakeWorker() {
  const state = {
    revision: 3,
    connectors: [],
    tools: [tool()],
    reviewId: 'rv_first',
    /** The failure the next call runs into. */
    failure: null,
    /** The question the worker asks while it signs a connector in. */
    onSignIn: null,
    /** The state of the program of a local connector. */
    local: {
      id: 'c_1',
      name: 'Files',
      running: false,
      status: 'not-started',
      error: '',
      toolCount: 0,
      program: '',
      programHash: '',
      commandHash: '',
      needsApproval: false,
      stderr: '',
    },
  };
  const calls = [];
  // A connector may have a list of its own; a connector without one shares
  // the list and the review id of the worker.
  const toolsOf = (id) => state.toolsBy?.[id] ?? state.tools;
  const reviewIdOf = (id) => state.reviewIdBy?.[id] ?? state.reviewId;

  async function request(type, payload = {}) {
    calls.push({ type, payload });
    if (state.failure) {
      const failure = state.failure;
      state.failure = null;
      throw failure;
    }
    if (type === 'connectors-list') return { revision: state.revision, connectors: state.connectors };
    if (type === 'connectors-add') {
      const isLocal = payload.connector?.kind === 'local';
      const onboardingDraft = payload.connector?.onboardingDraft === true;
      const added = connector({
        id: 'c_2',
        name: payload.connector?.name,
        kind: isLocal ? 'local' : 'remote',
        address: isLocal ? '' : payload.connector?.address,
        accountEmail: payload.connector?.accountEmail ?? '',
        onboardingDraft,
        onboardingActive: onboardingDraft,
        authType: payload.connector?.authType ?? 'none',
        hasKey: Boolean(payload.connector?.token),
        local: isLocal ? { ...payload.connector.local, hasEnv: Object.keys(payload.connector.local?.env ?? {}).length > 0 } : null,
      });
      state.connectors = [...state.connectors, added];
      state.revision += 1;
      return {
        revision: state.revision,
        connectors: state.connectors,
        id: added.id,
        ...(onboardingDraft ? { onboardingLease: `lease-${added.id}` } : {}),
      };
    }
    if (type === 'connectors-update') {
      state.connectors = state.connectors.map((one) => (one.id === payload.id
        ? {
          ...one,
          ...(payload.patch?.enabled !== undefined ? { enabled: payload.patch.enabled } : {}),
          ...(payload.patch?.disconnect ? { enabled: false } : {}),
          ...(payload.patch?.askEveryCall !== undefined ? { askEveryCall: payload.patch.askEveryCall } : {}),
          ...(payload.patch?.name ? { name: payload.patch.name } : {}),
          ...(payload.patch?.accountEmail !== undefined ? { accountEmail: payload.patch.accountEmail } : {}),
          ...(payload.patch?.authType ? { authType: payload.patch.authType } : {}),
          ...(payload.patch?.local ? { local: { ...payload.patch.local, hasEnv: Object.keys(payload.patch.local.env ?? {}).length > 0 } } : {}),
          ...(payload.patch?.enabled === true || payload.patch?.name || payload.patch?.accountEmail !== undefined || payload.patch?.authType ? { onboardingDraft: false, onboardingActive: false } : {}),
        }
        : one));
      state.revision += 1;
      return { revision: state.revision, connectors: state.connectors };
    }
    if (type === 'connectors-remove') {
      if (payload.onlyOnboardingDraft) {
        if (Number.isSafeInteger(payload.revision) && payload.revision !== state.revision) {
          throw Object.assign(new Error('The connector list changed.'), { code: 'conflict' });
        }
        const target = state.connectors.find((one) => one.id === payload.id);
        if (!target) throw Object.assign(new Error('This connector is gone.'), { code: 'not-found' });
        if (target.onboardingActive === true && payload.onboardingLease !== `lease-${target.id}`) {
          throw Object.assign(new Error('Another panel is setting up this connector.'), { code: 'not-draft' });
        }
        if (target.onboardingDraft !== true || target.enabled === true || target.pinned || target.approved || target.accountEmail || target.auth?.signedIn || target.auth?.signedOut) {
          throw Object.assign(new Error('This connector is no longer an onboarding draft.'), { code: 'not-draft' });
        }
      }
      state.connectors = state.connectors.filter((one) => one.id !== payload.id);
      state.revision += 1;
      return { revision: state.revision, connectors: state.connectors };
    }
    if (type === 'connectors-test') {
      return {
        revision: state.revision,
        connectors: state.connectors,
        connector: { ...state.connectors.find((one) => one.id === payload.id), tools: toolsOf(payload.id) },
      };
    }
    if (type === 'connectors-review') {
      return {
        revision: state.revision,
        connectors: state.connectors,
        reviewId: reviewIdOf(payload.id),
        connector: { ...state.connectors.find((one) => one.id === payload.id), tools: toolsOf(payload.id) },
      };
    }
    if (type === 'connectors-approve') {
      const found = state.connectors.find((one) => one.id === payload.id);
      state.connectors = state.connectors.map((one) => (one.id === payload.id ? { ...one, pinned: true, approved: true } : one));
      state.revision += 1;
      return {
        revision: state.revision,
        connectors: state.connectors,
        connector: { ...found, pinned: true, approved: true, tools: toolsOf(payload.id).map((one) => ({ ...one, chosen: true, enabled: payload.choices?.[one.protocolName]?.enabled !== false })) },
      };
    }
    if (type === 'connectors-signin') {
      const found = state.connectors.find((one) => one.id === payload.id);
      if (found?.onboardingDraft === true && found?.onboardingActive === true && payload.onboardingLease !== `lease-${found.id}`) {
        throw Object.assign(new Error('Another panel is setting up this connector.'), { code: 'sign-in-running' });
      }
      // The worker asks its question while the sign-in runs.
      if (typeof state.onSignIn === 'function') state.onSignIn(payload);
      const auth = authState({ method: 'oauth', signedIn: true, issuerHost: 'auth.acme.test', clientId: payload.clientId ?? '' });
      state.connectors = state.connectors.map((one) => (one.id === payload.id ? { ...one, onboardingDraft: false, onboardingActive: false, auth } : one));
      state.revision += 1;
      return { revision: state.revision, connectors: state.connectors, connector: { ...found, onboardingDraft: false, onboardingActive: false, auth } };
    }
    if (type === 'connectors-signout') {
      const found = state.connectors.find((one) => one.id === payload.id);
      const auth = authState({ method: 'oauth', needsSignIn: true });
      state.connectors = state.connectors.map((one) => (one.id === payload.id ? { ...one, auth } : one));
      state.revision += 1;
      return { revision: state.revision, connectors: state.connectors, connector: { ...found, auth } };
    }
    if (type === 'connectors-local-state') return { ...state.local, id: payload.id };
    if (type === 'connectors-local-start') {
      state.local = { ...state.local, running: true, status: 'review', toolCount: 3 };
      return { revision: state.revision, connectors: state.connectors };
    }
    if (type === 'connectors-local-stop') {
      state.local = { ...state.local, running: false, status: 'not-started' };
      return { ...state.local, id: payload.id };
    }
    throw new Error(`Unknown request ${type}`);
  }

  return { state, calls, request };
}

/**
 * The port of the questions, as the panel has it.
 *
 * The worker sends its questions here, and the panel answers them here.
 */
function fakePort() {
  const port = {
    posted: [],
    listeners: [],
    disconnected: false,
    postMessage(message) { this.posted.push(message); },
    disconnect() { this.disconnected = true; },
    onMessage: {
      addListener(fn) { port.listeners.push(fn); },
      removeListener(fn) {
        const at = port.listeners.indexOf(fn);
        if (at >= 0) port.listeners.splice(at, 1);
      },
    },
  };
  /** A message from the worker to the panel. */
  port.send = (message) => { for (const fn of [...port.listeners]) fn(message); };
  return port;
}

/** A page of the test, with the document it draws in. */
function makePage(worker = fakeWorker(), { language = 'en', connectConfirmPort = null, tabs = undefined } = {}) {
  const document = new FakeDocument(IDS);
  setLanguage(language, document);
  const opened = [];
  const ui = createConnectorsUi({
    document,
    ...(tabs ? { tabs } : {}),
    request: worker.request,
    t,
    connectConfirmPort,
    getSessionId: () => 'session-1',
    onOpenConnector: (id, opener) => opened.push({ id, opener }),
  });
  return { document, ui, worker, opened };
}

/** A tick of the event loop, so a promise of the page may end. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the list of the connectors is drawn with the state of every one of them', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_1', name: 'Acme', enabled: true, status: 'ready', approved: true, toolCount: 2 }),
    connector({ id: 'c_2', name: 'Notion', status: 'off' }),
  ];
  const { document, ui } = makePage(worker);

  await ui.refresh();

  const connectedRows = document.getElementById('connectorsList').children;
  assert.equal(connectedRows.length, 1);
  assert.match(connectedRows[0].textContent, /Acme/);
  assert.match(connectedRows[0].textContent, /Connected/);
  const offRow = document.getElementById('connectorsUnconnectedList').children.find((node) => node.dataset.connector === 'c_2');
  assert.ok(offRow, 'the off connector is in the Unconnected tab');
  assert.match(offRow.textContent, /Notion/);
  assert.match(offRow.textContent, /Off/);
  assert.equal(document.getElementById('connectorsEmpty').hidden, true);
  assert.match(document.getElementById('sumConnectors').textContent, /1/);
  assert.deepEqual(document.violations, []);
});

test('a connector is added from the dialog, with its key in the key field', async () => {
  const worker = fakeWorker();
  const { document, ui } = makePage(worker);

  document.getElementById('connectorsAdd').dispatch('click');
  assert.equal(document.getElementById('connectorDialog').open, true);
  document.getElementById('connectorNameInput').value = 'Acme';
  document.getElementById('connectorAddressInput').value = 'https://acme.test/mcp';
  document.getElementById('connectorAuthType').value = 'bearer';
  document.getElementById('connectorAuthType').dispatch('change');
  document.getElementById('connectorTokenInput').value = 'the-secret-key';
  document.getElementById('connectorDialogSave').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-add');
  assert.ok(call, 'the worker was asked to add the connector');
  assert.equal(call.payload.connector.name, 'Acme');
  assert.equal(call.payload.connector.address, 'https://acme.test/mcp');
  assert.equal(call.payload.connector.token, 'the-secret-key');
  assert.equal(call.payload.connector.authType, 'bearer');
  assert.equal(document.getElementById('connectorDialog').open, false);
});

test('a name another connector already has is refused and the page says why', async () => {
  const worker = fakeWorker();
  const { document, ui } = makePage(worker);

  document.getElementById('connectorsAdd').dispatch('click');
  document.getElementById('connectorNameInput').value = 'Acme';
  document.getElementById('connectorAddressInput').value = 'https://acme.test/mcp';
  worker.state.failure = Object.assign(new Error('Another connector has this name.'), { code: 'duplicate-name' });
  document.getElementById('connectorDialogSave').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(document.getElementById('connectorDialogError').hidden, false);
  assert.match(document.getElementById('connectorDialogError').textContent, /Another connector has this name/);
  assert.equal(document.getElementById('connectorDialog').open, true, 'the dialog stays open');
});

test('a change of a connector is written to the worker', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorEdit').dispatch('click');
  document.getElementById('connectorNameInput').value = 'Acme Tools';
  document.getElementById('connectorDialogSave').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-update');
  assert.ok(call, 'the worker was asked to change the connector');
  assert.equal(call.payload.id, 'c_1');
  assert.equal(call.payload.patch.name, 'Acme Tools');
  assert.equal(call.payload.revision, worker.state.revision - 1, 'the revision the page read is sent');
});

test('a connector is removed only after the confirmation', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorRemove').dispatch('click');
  assert.equal(document.getElementById('connectorRemoveDialog').open, true);
  assert.match(document.getElementById('connectorRemoveText').textContent, /Acme/);
  assert.equal(worker.calls.filter((one) => one.type === 'connectors-remove').length, 0, 'nothing is removed yet');

  document.getElementById('connectorRemoveConfirm').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-remove');
  assert.ok(call, 'the worker was asked to remove the connector');
  assert.equal(call.payload.id, 'c_1');
  assert.equal(document.getElementById('connectorRemoveDialog').open, false);
});

test('the switch of a connector is saved at once, with the revision the page read', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const row = document.getElementById('connectorsUnconnectedList').children.find((node) => node.dataset.connector === 'c_1');
  const box = row.inputs()[0];
  box.checked = true;
  box.dispatch('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-update');
  assert.ok(call, 'the worker was asked to switch the connector');
  assert.equal(call.payload.id, 'c_1');
  assert.equal(call.payload.patch.enabled, true);
  assert.equal(call.payload.revision, 3);
});

test('a stale revision is refused and the page reads the list again', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  worker.state.failure = Object.assign(new Error('The connector list changed; read it again.'), { code: 'conflict' });
  const row = document.getElementById('connectorsUnconnectedList').children.find((node) => node.dataset.connector === 'c_1');
  const box = row.inputs()[0];
  box.checked = true;
  box.dispatch('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(document.getElementById('connectorsError').hidden, false);
  assert.match(document.getElementById('connectorsError').textContent, /another panel/);
  assert.ok(worker.calls.filter((one) => one.type === 'connectors-list').length >= 2, 'the list is read again');
});

test('one choice sets the mode of every tool of the connector', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true })];
  worker.state.tools = [tool({ name: 'echo', hint: true }), tool({ name: 'add', protocolName: 'add', description: 'Adds two numbers.' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const all = document.getElementById('connectorBulkAll');
  assert.deepEqual(all.children.map((option) => option.value), ['needs-approval', 'always-ask', 'blocked'], 'the menu of every tool never offers the cardless "always allow"');
  all.value = 'always-ask';
  all.dispatch('change');

  document.getElementById('connectorReviewApprove').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.ok(call, 'the worker was asked to approve the list');
  assert.deepEqual(call.payload.choices, {
    echo: { enabled: true, access: 'write', permission: 'always-ask' },
    add: { enabled: true, access: 'write', permission: 'always-ask' },
  });
});

test('the review shows the tools of the server and the approval sends the review id', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'Acme', enabled: true })];
  worker.state.tools = [tool({ name: 'echo', hint: true }), tool({ name: 'add', description: 'Adds two numbers.' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorReview').dispatch('click');
  const rows = document.getElementById('connectorReviewTools').children;
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /echo/);
  assert.match(rows[0].textContent, /Says back what it is given/);
  assert.match(rows[0].textContent, /The server says this tool only reads/);
  assert.match(rows[1].textContent, /Adds two numbers/);

  // The mark of a tool that only reads is the user's own: the hint alone
  // never sets it.
  const marks = rows[0].inputs().filter((box) => box.dataset.field === 'access');
  assert.equal(marks[0].checked, false);

  document.getElementById('connectorReviewApprove').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.ok(call, 'the worker was asked to approve the list');
  assert.equal(call.payload.id, 'c_1');
  assert.equal(call.payload.reviewId, 'rv_first');
});

test('a tool the user marked as reading is sent with the approval', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorReview').dispatch('click');
  const mark = document.getElementById('connectorReviewTools').children[0].inputs().find((box) => box.dataset.field === 'access');
  mark.checked = true;
  mark.dispatch('change');
  document.getElementById('connectorReviewApprove').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-approve');
  // Every tool the dialog showed is sent, with the mode it was drawn with: a
  // tool the user never touched may not take a mode of an older list.
  assert.deepEqual(call.payload.choices, { echo: { enabled: true, access: 'read', permission: 'always-allow' } });
});

test('a list that changed while the user was looking at it is refused', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');
  document.getElementById('connectorReview').dispatch('click');

  // Another panel tested the connection and the server showed another list.
  worker.state.failure = Object.assign(new Error('The tool list changed since it was shown; look at it again.'), { code: 'list-changed' });
  document.getElementById('connectorReviewApprove').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(document.getElementById('connectorReviewError').hidden, false);
  assert.match(document.getElementById('connectorReviewError').textContent, /changed since you saw them/);
  assert.ok(worker.calls.filter((one) => one.type === 'connectors-review').length >= 2, 'the list is asked for again');
});

test('two panels: the test of one panel changes the list the other one reviews', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true })];
  const panelA = makePage(worker);
  const panelB = makePage(worker);
  await panelA.ui.refresh();
  await panelA.ui.openConnector('c_1');
  panelA.document.getElementById('connectorReview').dispatch('click');

  // Panel B tests the connection: the server shows another list now.
  worker.state.tools = [tool({ name: 'echo' }), tool({ name: 'third', description: 'A new tool.' })];
  worker.state.reviewId = 'rv_second';
  await panelB.ui.refresh();
  await panelB.ui.openConnector('c_1');

  const refused = Object.assign(new Error('The tool list changed since it was shown; look at it again.'), { code: 'list-changed' });
  worker.state.failure = refused;
  panelA.document.getElementById('connectorReviewApprove').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(panelA.document.getElementById('connectorReviewError').hidden, false);
  assert.match(panelA.document.getElementById('connectorReviewError').textContent, /changed since you saw them/);
});

test('a list that changed is named as such in the list of the connectors', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, pinned: true, toolsChanged: true, status: 'review' })];
  const { document, ui } = makePage(worker);

  await ui.refresh();

  const row = document.getElementById('connectorsList').children[0];
  assert.match(row.textContent, /The tools changed/);
});

test('one switch of a list that was not approved approves nothing', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: false })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const box = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  box.checked = false;
  box.dispatch('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(worker.calls.some((one) => one.type === 'connectors-approve'), false, 'nothing was approved by one switch');
});

test('a tool of the page is switched at once, with the review id of the list', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const box = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  box.checked = false;
  box.dispatch('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.ok(call, 'the worker was asked to save the choice');
  assert.equal(call.payload.reviewId, 'rv_first', 'the choice comes with the review id of the list');
  assert.deepEqual(call.payload.choices, { echo: { enabled: false, access: 'write' } });
});

test('the "ask before every call" choice is written to the worker', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const box = document.getElementById('connectorAskEveryCall');
  box.checked = true;
  box.dispatch('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = worker.calls.find((one) => one.type === 'connectors-update');
  assert.ok(call, 'the worker was asked to change the connector');
  assert.equal(call.payload.patch.askEveryCall, true);
  assert.equal(call.payload.id, 'c_1');
});

test('the last error of the connector is shown on its page', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, status: 'error', error: 'The connector did not answer in time.' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  assert.equal(document.getElementById('connectorLastError').hidden, false);
  assert.match(document.getElementById('connectorLastError').textContent, /did not answer/);
});

test('a key is never shown again after it was saved', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'bearer', hasKey: true })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorEdit').dispatch('click');
  const field = document.getElementById('connectorTokenInput');
  assert.equal(field.hidden, true, 'the field of the key is hidden');
  assert.equal(field.value, '', 'the key is not in the page');
  const saved = document.getElementById('connectorTokenInput').parentNode.children.find((node) => node.className === 'key-saved');
  assert.ok(saved, 'the page says that a key is stored');
  assert.match(saved.textContent, /Saved/);
  assert.equal(saved.textContent.includes('the-secret-key'), false);
});

test('the key the user typed is gone from the page after it was saved', async () => {
  const worker = fakeWorker();
  const { document, ui } = makePage(worker);

  document.getElementById('connectorsAdd').dispatch('click');
  document.getElementById('connectorNameInput').value = 'Acme';
  document.getElementById('connectorAddressInput').value = 'https://acme.test/mcp';
  document.getElementById('connectorAuthType').value = 'bearer';
  document.getElementById('connectorAuthType').dispatch('change');
  document.getElementById('connectorTokenInput').value = 'the-secret-key';
  document.getElementById('connectorDialogSave').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const field = document.getElementById('connectorTokenInput');
  assert.equal(field.value, '', 'the key is not left in the field');
  const texts = document.getElementById('connectorDialog').all().map((node) => node.textContent).join(' ');
  assert.equal(texts.includes('the-secret-key'), false, 'the key is nowhere in the dialog');
  assert.equal(document.getElementById('connectorTokenInput').getAttribute('value'), null);
});

test('the focus goes back to the button that opened the dialog', async () => {
  const worker = fakeWorker();
  const { document, ui } = makePage(worker);

  document.getElementById('connectorsAdd').dispatch('click');
  assert.equal(document.getElementById('connectorDialog').open, true);
  document.getElementById('connectorDialogCancel').dispatch('click');
  assert.equal(document.getElementById('connectorDialog').open, false);
  assert.equal(document.activeElement, document.getElementById('connectorsAdd'));
});

test('the page is in Arabic, and the layout follows the direction of the text', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', name: 'أكمه', enabled: true, status: 'ready', approved: true, toolCount: 2 })];
  const { document, ui } = makePage(worker, { language: 'ar' });

  await ui.refresh();
  await ui.openConnector('c_1');

  const row = document.getElementById('connectorsList').children[0];
  assert.match(row.textContent, /أكمه/);
  assert.match(row.textContent, /متصل/);
  assert.match(row.textContent, /2 أداة/);
  assert.equal(document.getElementById('connectorsEmpty').hidden, true);
  assert.equal(document.getElementById('sumConnectors').textContent, '1 موصّلات');
  // The words the page writes itself are Arabic too.
  assert.equal(document.getElementById('connectorSignIn').textContent, 'من غير تسجيل دخول');
});

test('the page asks the worker and never talks to a server itself', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');
  document.getElementById('connectorTest').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const types = worker.calls.map((one) => one.type);
  assert.deepEqual(types, ['connectors-list', 'connectors-review', 'connectors-test']);
});

// --- the sign-in with the server ----------------------------------------------

test('no sign-in starts without a click of the user', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  assert.equal(worker.calls.some((one) => one.type === 'connectors-signin'), false, 'nothing was signed in');
  assert.equal(document.getElementById('connectorSignInRow').hidden, false, 'the sign-in is shown');
  assert.equal(document.getElementById('connectorSignInBtn').disabled, false, 'the button is ready');
  assert.match(document.getElementById('connectorSignInState').textContent, /Not signed in yet/);
});

test('the click of the user signs the connector in, and the connection is tested', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  // The page waits until the worker has the port of the questions.
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-signin');
  assert.ok(call, 'the worker was asked to sign the connector in');
  assert.equal(call.payload.id, 'c_1');
  assert.ok(worker.calls.some((one) => one.type === 'connectors-test'), 'the connection was tested after the sign-in');
  assert.match(document.getElementById('connectorSignInState').textContent, /Signed in with auth\.acme\.test/);
});

test('the client id the user typed goes with the sign-in', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorClientIdInput').value = 'client_of_the_user';
  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-signin');
  assert.equal(call.payload.clientId, 'client_of_the_user');
});

test('a connector that was signed in before asks to sign in again', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({
    id: 'c_1',
    authType: 'oauth',
    auth: authState({ method: 'oauth', signedOut: true, needsSignIn: true, issuerHost: 'auth.acme.test' }),
  })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  assert.equal(document.getElementById('connectorSignInBtn').textContent, 'Sign in again');
  assert.match(document.getElementById('connectorSignInState').textContent, /has to be done again/);
  assert.equal(document.getElementById('connectorSignOutBtn').hidden, true, 'there is nothing to sign out of');
});

test('a signed in connector can be signed out', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({
    id: 'c_1',
    authType: 'oauth',
    auth: authState({ method: 'oauth', signedIn: true, issuerHost: 'auth.acme.test' }),
  })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  assert.equal(document.getElementById('connectorSignOutBtn').hidden, false, 'the sign-out is shown');

  document.getElementById('connectorSignOutBtn').dispatch('click');
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-signout');
  assert.ok(call, 'the worker was asked to sign the connector out');
  assert.equal(call.payload.id, 'c_1');
});

test('the question of the worker is shown with its address, and the answer goes back', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  worker.state.onSignIn = () => {
    port.send({
      type: 'connectors-confirm',
      id: 'q_1',
      kind: 'private-address',
      url: 'http://192.168.1.5/token',
      reason: 'the token endpoint',
    });
  };
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  // The page waits until the worker has the port of the questions.
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  const dialog = document.getElementById('connectorConfirmDialog');
  assert.equal(dialog.open, true, 'the question is asked');
  assert.equal(document.getElementById('connectorConfirmAddress').textContent, 'http://192.168.1.5/token', 'the address is shown as it is');
  assert.match(document.getElementById('connectorConfirmText').textContent, /private network/);
  assert.match(document.getElementById('connectorConfirmReason').textContent, /token endpoint/);

  document.getElementById('connectorConfirmAllow').dispatch('click');
  await tick();

  const answer = port.posted.find((one) => one.type === 'connectors-confirm-answer');
  assert.ok(answer, 'the answer went back on the port');
  assert.equal(answer.id, 'q_1');
  assert.equal(answer.allowed, true);
  assert.equal(dialog.open, false, 'the dialog is closed');
});

test('a question the user says no to is answered no', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  worker.state.onSignIn = () => {
    port.send({ type: 'connectors-confirm', id: 'q_2', kind: 'private-address', url: 'http://192.168.1.5/token', reason: 'the token endpoint' });
  };
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  document.getElementById('connectorConfirmDeny').dispatch('click');
  await tick();

  const answer = port.posted.find((one) => one.type === 'connectors-confirm-answer');
  assert.equal(answer.allowed, false);
});

test('a question about a secret address names the server that would get it', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  worker.state.onSignIn = () => {
    port.send({
      type: 'connectors-confirm',
      id: 'q_3',
      kind: 'secret-resource',
      url: 'https://acme.test/private-path',
      reason: 'the whole address of this connector is a secret',
      recipient: 'auth.acme.test',
    });
  };
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  assert.match(document.getElementById('connectorConfirmText').textContent, /secret/);
  assert.equal(document.getElementById('connectorConfirmAddress').textContent, 'https://acme.test/private-path');
  assert.equal(document.getElementById('connectorConfirmRecipient').hidden, false);
  assert.match(document.getElementById('connectorConfirmRecipient').textContent, /auth\.acme\.test/);
});

test('the focus goes back to the button that opened the question', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  worker.state.onSignIn = () => {
    port.send({ type: 'connectors-confirm', id: 'q_4', kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the server' });
  };
  await ui.refresh();
  await ui.openConnector('c_1');

  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  assert.equal(document.activeElement, document.getElementById('connectorConfirmAllow'), 'the question takes the focus');

  document.getElementById('connectorConfirmAllow').dispatch('click');
  await tick();
  assert.equal(document.activeElement, document.getElementById('connectorSignInBtn'), 'the focus goes back to the button');
});

test('the client id is a plain field, and the sign-in button is ready', async () => {
  const html = fs.readFileSync(new URL('../src/sidepanel/index.html', import.meta.url), 'utf8');
  const field = html.match(/<input[^>]*id="connectorClientIdInput"[^>]*>/)?.[0] ?? '';
  assert.match(field, /type="text"/, 'the client id is typed as it is');
  assert.equal(field.includes('password'), false, 'the client id is not a secret');
  const button = html.match(/<button[^>]*id="connectorSignInBtn"[^>]*>/)?.[0] ?? '';
  assert.equal(button.includes('disabled'), false, 'the button of the sign-in is not a placeholder');
});

test('the add dialog says where the sign-in with the server is asked', async () => {  const worker = fakeWorker();
  const { document, ui } = makePage(worker);

  document.getElementById('connectorsAdd').dispatch('click');
  assert.equal(document.getElementById('connectorOauthNote').hidden, true, 'the note is not shown for every sign-in');

  document.getElementById('connectorAuthType').value = 'oauth';
  document.getElementById('connectorAuthType').dispatch('change');
  assert.equal(document.getElementById('connectorOauthNote').hidden, false, 'the note says where the sign-in is asked');
  assert.equal(document.getElementById('connectorTokenField').hidden, true, 'the key field is not shown');
});

test('the page of the sign-in is in Arabic too', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', authType: 'oauth' })];
  const port = fakePort();
  const { document, ui } = makePage(worker, { language: 'ar', connectConfirmPort: () => port });
  worker.state.onSignIn = () => {
    port.send({ type: 'connectors-confirm', id: 'q_5', kind: 'private-address', url: 'http://10.0.0.1/', reason: 'the token endpoint' });
  };
  await ui.refresh();
  await ui.openConnector('c_1');

  assert.equal(document.getElementById('connectorSignInBtn').textContent, 'تسجيل دخول');
  assert.match(document.getElementById('connectorSignInState').textContent, /لسه ما اتسجّلش الدخول/);

  document.getElementById('connectorSignInBtn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  assert.match(document.getElementById('connectorConfirmText').textContent, /شبكة خاصة/);
  assert.match(document.getElementById('connectorConfirmReason').textContent, /نقطة تسليم التوكن/);
});

test('Business Manager catalog shows preset account count badge and switches tabs', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_p1',
      name: 'Postora Work',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      accountEmail: 'work@postora.cloud',
      enabled: true,
      approved: true,
      status: 'ready',
      toolCount: 3,
    }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  assert.equal(document.getElementById('connectorsConnectedCount').textContent, '1');
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  assert.ok(postoraCard, 'Postora stays in catalog to add more accounts');
  assert.match(postoraCard.textContent, /✓ 1/);
  assert.match(postoraCard.textContent, /Add account/);

  document.getElementById('connectorsTabUnconnected').dispatch('click');
  assert.equal(document.getElementById('connectorsUnconnectedPanel').hidden, false);
  assert.equal(document.getElementById('connectorsConnectedPanel').hidden, true);
});

test('clicking an OAuth catalog preset signs in, enables, and opens the review without approving anything', async () => {
  const worker = fakeWorker();
  worker.state.tools = [
    tool({ name: 'list_posts', protocolName: 'list_posts', hint: true }),
    tool({ name: 'publish_post', protocolName: 'publish_post', hint: false }),
  ];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  const trigger = postoraCard.all().find((node) => node.tagName === 'BUTTON');
  trigger.dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  await tick();

  const addCall = worker.calls.find((one) => one.type === 'connectors-add');
  assert.ok(addCall);
  assert.equal(addCall.payload.connector.address, 'https://api.postora.cloud/functions/v1/mcp');
  assert.equal(addCall.payload.connector.authType, 'oauth');
  // The connector is added, signed in, switched on, tested and reviewed.
  const flow = worker.calls.map((one) => one.type);
  assert.deepEqual(
    flow.slice(flow.indexOf('connectors-add')),
    ['connectors-add', 'connectors-signin', 'connectors-update', 'connectors-test', 'connectors-review'],
  );
  const updateCall = worker.calls.find((one) => one.type === 'connectors-update');
  assert.equal(updateCall.payload.patch.enabled, true);
  // The hint of the server marks nothing and approves nothing: the user sees
  // the whole list and says what every tool may do.
  assert.equal(worker.calls.some((one) => one.type === 'connectors-approve'), false, 'nothing was approved without the user');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the review waits for the user');
  const reviewRows = document.getElementById('connectorReviewTools').children;
  assert.deepEqual(reviewRows.map((row) => row.dataset.tool), ['list_posts', 'publish_post']);
  assert.deepEqual(
    reviewRows.map((row) => row.inputs().find((box) => box.dataset.field === 'access').checked),
    [false, false],
    'the hint alone never marks a tool as reading',
  );

  document.getElementById('connectorReviewApprove').dispatch('click');
  await tick();
  await tick();

  const approveCall = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.ok(approveCall, 'the click of the user approves the list');
  assert.equal(approveCall.payload.reviewId, 'rv_first');
  assert.equal(document.getElementById('connectorsConnectedPanel').hidden, false, 'switches to green Connected tab');
});

test('signing in again a connector that is approved keeps the permissions the user saved', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_1',
      name: 'Postora',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      authType: 'oauth',
      enabled: false,
      approved: true,
      pinned: true,
      status: 'off',
    }),
  ];
  worker.state.tools = [
    tool({ name: 'list_posts', protocolName: 'list_posts', hint: true, chosen: true, enabled: true, access: 'read', permission: 'always-allow' }),
    tool({ name: 'publish_post', protocolName: 'publish_post', hint: false, chosen: true, enabled: false, access: 'write', permission: 'blocked' }),
  ];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  await tick();

  assert.equal(worker.calls.some((one) => one.type === 'connectors-add'), false, 'the connector that is there is signed in again');
  assert.equal(worker.calls.some((one) => one.type === 'connectors-approve'), false, 'the saved permissions are not written over');
  assert.equal(document.getElementById('connectorReviewDialog').open, false, 'a list that is approved asks for no review');
  assert.deepEqual(ui.state.choices, {
    list_posts: { enabled: true, access: 'read', permission: 'always-allow' },
    publish_post: { enabled: false, access: 'write', permission: 'blocked' },
  });
});

test('unchecking "Reads only" asks before every call instead of needing approval', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true })];
  worker.state.tools = [
    tool({ name: 'get_feed', protocolName: 'get_feed', hint: true, chosen: true, enabled: true, access: 'read', permission: 'always-allow' }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const row = document.getElementById('connectorTools').children.find((one) => one.dataset.tool === 'get_feed');
  const mark = row.inputs().find((box) => box.dataset.field === 'access');
  mark.checked = false;
  mark.dispatch('change');
  await tick();
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.ok(call);
  assert.deepEqual(call.payload.choices.get_feed, { enabled: true, access: 'write', permission: 'always-ask' });
  // The tool stays in the group the hint of the server put it in.
  assert.equal(document.getElementById('connectorTools').children[0].dataset.group, 'read');
});

test('the catalog counts an account only when the worker says it is that entry', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_clean',
      name: 'Postora',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      presetId: 'postora',
      enabled: true,
      approved: true,
      status: 'ready',
    }),
    connector({
      id: 'c_query',
      name: 'Postora Private',
      // The page never shows the query of an address, so the address alone
      // cannot tell the two apart.
      address: 'https://api.postora.cloud/functions/v1/mcp',
      presetId: '',
      enabled: true,
      approved: true,
      status: 'ready',
    }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  assert.match(postoraCard.textContent, /✓ 1/, 'only the connector of the entry is counted');
});

test('inline card rename saves updated name and accountEmail', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_1', name: 'Notion', accountEmail: 'old@acme.com', enabled: true, approved: true }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const row = document.getElementById('connectorsList').children[0];
  const editBtn = row.all().find((node) => node.dataset.action === 'rename');
  editBtn.dispatch('click');

  const updatedRow = document.getElementById('connectorsList').children[0];
  const nameInput = updatedRow.inputs().find((node) => node.dataset.cardEdit === 'name');
  const emailInput = updatedRow.inputs().find((node) => node.dataset.cardEdit === 'email');
  const saveBtn = updatedRow.all().find((node) => node.dataset.cardAction === 'save');
  nameInput.value = 'Notion Ops';
  emailInput.value = 'ops@acme.com';
  saveBtn.dispatch('click');
  await tick();

  const call = worker.calls.find((one) => one.type === 'connectors-update');
  assert.ok(call);
  assert.deepEqual(call.payload.patch, { name: 'Notion Ops', accountEmail: 'ops@acme.com' });
  assert.match(document.getElementById('connectorsList').children[0].textContent, /ops@acme\.com/);
});

test('detail Overview, 4-mode Permissions select, bulk select, and Disconnect work cleanly', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_1', name: 'Postora', address: 'https://api.postora.cloud/functions/v1/mcp', accountEmail: 'me@postora.cloud', enabled: true, approved: true }),
  ];
  worker.state.tools = [
    tool({ name: 'get_feed', protocolName: 'get_feed', hint: true, chosen: true, enabled: true, access: 'read', permission: 'always-allow' }),
    tool({ name: 'create_post', protocolName: 'create_post', hint: false, chosen: true, enabled: true, access: 'write', permission: 'needs-approval' }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  assert.equal(document.getElementById('connectorOverviewEmail').textContent, 'me@postora.cloud');
  assert.match(document.getElementById('connectorOverviewRead').textContent, /get_feed/);
  assert.match(document.getElementById('connectorOverviewWrite').textContent, /create_post/);

  document.getElementById('connectorSubtabOverview').dispatch('click');
  assert.equal(document.getElementById('connectorOverviewPanel').hidden, false);
  assert.equal(document.getElementById('connectorPermissionsPanel').hidden, true);
  document.getElementById('connectorShowAllToolsBtn').dispatch('click');
  assert.equal(document.getElementById('connectorPermissionsPanel').hidden, false);

  const writeRow = document.getElementById('connectorTools').children.find((node) => node.dataset.tool === 'create_post');
  const select = writeRow.all().find((node) => node.tagName === 'SELECT');
  select.value = 'always-ask';
  select.dispatch('change');
  await tick();

  const permCall = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.equal(permCall.payload.choices.create_post.permission, 'always-ask');

  const bulkRead = document.getElementById('connectorBulkRead');
  bulkRead.value = 'blocked';
  bulkRead.dispatch('change');
  await tick();
  const bulkCalls = worker.calls.filter((one) => one.type === 'connectors-approve');
  assert.equal(bulkCalls[bulkCalls.length - 1].payload.choices.get_feed.permission, 'blocked');

  document.getElementById('connectorDisconnect').dispatch('click');
  await tick();
  const disconnectCall = worker.calls.find((one) => one.type === 'connectors-update' && one.payload.patch.disconnect === true);
  assert.ok(disconnectCall);
  assert.equal(disconnectCall.payload.patch.enabled, false);
  assert.equal(document.getElementById('connectorsUnconnectedPanel').hidden, false);
});

test('catalog includes all 24 official remote presets with high-res SVG logos', async () => {
  assert.equal(REMOTE_PRESETS.length, 24);
  for (const id of ['postora', 'meta', 'meta_developer', 'composio', 'n8n']) {
    const entry = REMOTE_PRESETS.find((one) => one.id === id);
    assert.ok(entry, `${id} preset exists`);
    assert.ok(entry.logoUrl, `${id} preset has logoUrl`);
  }
  const worker = fakeWorker();
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const metaCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'meta');
  assert.ok(metaCard, 'Meta card rendered in catalog');
  const metaImg = metaCard.all().find((node) => node.tagName === 'IMG');
  assert.ok(metaImg, 'Meta card renders crisp vector IMG');
  assert.match(metaImg.getAttribute('src') ?? '', /^data:image\/svg\+xml;utf8,/);

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  const postoraImg = postoraCard.all().find((node) => node.tagName === 'IMG');
  assert.match(postoraImg?.getAttribute('src') ?? '', /logo\.png$/);
});

test('refreshed permissions of the worker win over saved choices, and an unsaved edit stays only for the list it was made for', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true })];
  const echo = (over) => tool({ name: 'echo', chosen: true, ...over });
  const add = (over) => tool({ name: 'add', protocolName: 'add', chosen: true, access: 'write', permission: 'needs-approval', ...over });
  worker.state.tools = [echo({ enabled: true, access: 'write', permission: 'always-ask' }), add({ enabled: true })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');
  assert.equal(ui.state.choices.echo.permission, 'always-ask', 'the page starts with what the worker says is stored');

  // The server changed what it says about a tool, and the page tests again.
  worker.state.tools = [echo({ enabled: false, access: 'write', permission: 'blocked' }), add({ enabled: true })];
  worker.state.reviewId = 'rv_second';
  document.getElementById('connectorTest').dispatch('click');
  await tick();
  assert.deepEqual(ui.state.choices.echo, { enabled: false, access: 'write', permission: 'blocked' }, 'a choice that was saved before does not win over what the worker says now');

  // The list is read again: the page holds the new list and its review id.
  await ui.openConnector('c_1');
  assert.equal(ui.state.review.reviewId, 'rv_second');
  assert.deepEqual(ui.state.choices.echo, { enabled: false, access: 'write', permission: 'blocked' });
  const echoRow = document.getElementById('connectorTools').children.find((one) => one.dataset.tool === 'echo');
  assert.equal(echoRow.all().find((node) => node.tagName === 'SELECT').value, 'blocked');

  // An edit of the user that could not be saved stays on top of the list.
  worker.state.failure = new Error('The worker is gone.');
  const addBox = document.getElementById('connectorTools').children.find((one) => one.dataset.tool === 'add').inputs().find((one) => one.dataset.field === 'enabled');
  addBox.checked = false;
  addBox.dispatch('change');
  await tick();
  await tick();
  assert.equal(document.getElementById('connectorError').hidden, false, 'the page says that the save failed');
  assert.equal(ui.state.choices.add.enabled, false, 'the edit that was not saved is kept');

  // The server changes its mind again: its new value is shown, and the edit
  // that is still not saved stays on top of it.
  worker.state.tools = [echo({ enabled: true, access: 'read', permission: 'always-allow' }), add({ enabled: true })];
  await ui.openConnector('c_1');
  assert.deepEqual(ui.state.choices.echo, { enabled: true, access: 'read', permission: 'always-allow' }, 'the refreshed permission is shown');
  assert.equal(ui.state.choices.add.enabled, false, 'the unsaved edit of the same list stays');

  // The server shows another list: the edit was made for a list that is gone.
  worker.state.tools = [echo({ enabled: true, access: 'read', permission: 'always-allow' }), add({ enabled: true }), tool({ name: 'third', protocolName: 'third', description: 'A new tool.' })];
  await ui.openConnector('c_1');
  assert.equal(ui.state.choices.add.enabled, true, 'an edit for a list that changed is gone');
  assert.deepEqual(Object.keys(ui.state.choices).sort(), ['add', 'echo']);

  // An edit for a connector that points somewhere else is gone as well.
  worker.state.failure = new Error('The worker is gone.');
  const echoBox = document.getElementById('connectorTools').children.find((one) => one.dataset.tool === 'echo').inputs().find((one) => one.dataset.field === 'enabled');
  echoBox.checked = false;
  echoBox.dispatch('change');
  await tick();
  await tick();
  assert.equal(ui.state.choices.echo.enabled, false, 'the edit is not saved yet');
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true, address: 'https://elsewhere.test/mcp' })];
  worker.state.revision += 1;
  await ui.openConnector('c_1');
  assert.equal(ui.state.choices.echo.enabled, true, 'an edit for another destination is gone');
});

test('a save that is on its way for one connector never overwrites the connector the user opened', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_a', name: 'Alpha', enabled: true, approved: true }),
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: true }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'echo', chosen: true, enabled: true, access: 'write', permission: 'always-ask' })],
    c_b: [tool({ name: 'search', protocolName: 'search', chosen: true, enabled: true, access: 'read', permission: 'always-allow' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  // The answer of the worker to a save is held back until the test lets it
  // go: the save of Alpha is on its way while the user works on Beta.
  const gates = new Map();
  const gate = (id) => {
    let open;
    gates.set(id, new Promise((resolve) => { open = resolve; }));
    return () => open();
  };
  const openAlpha = gate('c_a');
  const openBeta = gate('c_b');
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    const answer = await inner(type, payload);
    const held = type === 'connectors-approve' ? gates.get(payload.id) : null;
    if (held) await held;
    return answer;
  };
  const { document, ui } = makePage({ ...worker, request });
  await ui.refresh();
  await ui.openConnector('c_a');

  const alphaBox = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  alphaBox.checked = false;
  alphaBox.dispatch('change');
  await tick();
  const saves = () => worker.calls.filter((one) => one.type === 'connectors-approve');
  assert.equal(saves().length, 1, 'the save of Alpha is on its way');

  // While it is on its way the user opens Beta and changes a tool of Beta.
  await ui.openConnector('c_b');
  const betaRow = document.getElementById('connectorTools').children.find((one) => one.dataset.tool === 'search');
  const betaSelect = betaRow.all().find((node) => node.tagName === 'SELECT');
  betaSelect.value = 'blocked';
  betaSelect.dispatch('change');
  await tick();
  assert.equal(saves().length, 1, 'the save of Beta waits for the one that is on its way');

  // The answer of Alpha comes: it must not touch what Beta shows.
  openAlpha();
  await tick();
  await tick();

  assert.equal(saves().length, 2, 'the save of Beta went out after the one of Alpha');
  assert.deepEqual(saves().map((one) => one.payload.id), ['c_a', 'c_b']);
  assert.equal(saves()[0].payload.reviewId, 'rv_a');
  assert.equal(saves()[1].payload.reviewId, 'rv_b', 'the save of Beta carries the review id of Beta');
  assert.equal(saves()[1].payload.choices.search.permission, 'blocked', 'the save of Beta carries the choice of Beta');
  assert.equal(ui.state.review.id, 'c_b', 'the tools of Alpha are not drawn under the name of Beta');
  assert.equal(ui.state.review.reviewId, 'rv_b');
  assert.deepEqual(document.getElementById('connectorTools').children.map((one) => one.dataset.tool), ['search']);
  assert.equal(ui.state.choices.search.permission, 'blocked', 'the choice of Beta is still on the screen while its save is on its way');

  openBeta();
  await tick();
  await tick();
  assert.equal(ui.state.review.id, 'c_b');
  assert.equal(saves().length, 2, 'nothing was saved twice');
});

test('an account label the user cleared is not filled with the address the server gave', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_1',
      name: 'Notion',
      enabled: true,
      approved: true,
      accountEmail: '',
      auth: authState({ method: 'oauth', signedIn: true, email: 'oauth@acme.com' }),
    }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  // The card of the connector.
  const row = document.getElementById('connectorsList').children[0];
  const cardEmail = row.all().find((node) => node.className === 'connector-card-email');
  assert.equal(cardEmail.textContent, '', 'the card shows no account');
  assert.equal(cardEmail.hidden, true, 'the card hides the line of an empty account');
  assert.equal(row.textContent.includes('oauth@acme.com'), false);

  // The head of the page of the connector.
  assert.equal(document.getElementById('connectorEmailSub').textContent, '');
  assert.equal(document.getElementById('connectorEmailSub').hidden, true);

  // The Overview.
  assert.equal(document.getElementById('connectorOverviewEmail').textContent, '—');

  // The inline editor of the name and the account.
  document.getElementById('connectorNameEditBtn').dispatch('click');
  assert.equal(document.getElementById('connectorInlineEmailInput').value, '');

  // The dialog that changes the connector.
  document.getElementById('connectorEdit').dispatch('click');
  assert.equal(document.getElementById('connectorEmailInput').value, '');

  // The inline editor of the card.
  document.getElementById('connectorsList').children[0].all().find((node) => node.dataset.action === 'rename').dispatch('click');
  const editor = document.getElementById('connectorsList').children[0].inputs().find((node) => node.dataset.cardEdit === 'email');
  assert.equal(editor.value, '');

  // A label the user typed is still shown.
  worker.state.connectors = [connector({
    id: 'c_1',
    name: 'Notion',
    enabled: true,
    approved: true,
    accountEmail: 'typed@acme.com',
    auth: authState({ method: 'oauth', signedIn: true, email: 'oauth@acme.com' }),
  })];
  await ui.refresh();
  assert.match(document.getElementById('connectorsList').children[0].textContent, /typed@acme\.com/);
});

test('a connector the worker calls custom is not dressed as an entry of the catalog', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_1',
      name: 'Postora Private',
      // The page never shows the query of an address, so the address alone
      // cannot tell a custom connector from the entry of the catalog.
      address: 'https://api.postora.cloud/functions/v1/mcp',
      presetId: '',
      enabled: true,
      approved: true,
      status: 'ready',
    }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const row = document.getElementById('connectorsList').children[0];
  assert.equal(row.all().find((node) => node.className === 'connector-card-logo').dataset.brand, 'custom', 'the card is not branded as the entry');
  assert.equal(document.getElementById('connectorLogo').dataset.brand, 'custom', 'the head of the page is not branded as the entry');
  assert.equal(document.getElementById('connectorOverviewFrom').textContent, t('connector.overviewFromCustom'));
  assert.notEqual(t('connector.overviewFromCustom'), t('connector.overviewFromCatalog'));

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  assert.doesNotMatch(postoraCard.textContent, /✓/, 'the entry of the catalog counts no account for it');

  // A connector the worker names as the entry is branded as the entry.
  worker.state.connectors = [connector({
    id: 'c_1',
    name: 'Postora',
    address: 'https://api.postora.cloud/functions/v1/mcp',
    presetId: 'postora',
    enabled: true,
    approved: true,
    status: 'ready',
  })];
  await ui.openConnector('c_1');
  assert.equal(document.getElementById('connectorLogo').dataset.brand, 'postora');
  assert.equal(document.getElementById('connectorOverviewFrom').textContent, t('connector.overviewFromCatalog'));
});

test('a Disconnect that failed leaves the button to try again', async () => {
  const worker = fakeWorker();
  const oauth = (id, name, over = {}) => connector({
    id,
    name,
    authType: 'oauth',
    enabled: true,
    approved: true,
    status: 'ready',
    auth: authState({ method: 'oauth', signedIn: true, issuerHost: 'auth.acme.test' }),
    ...over,
  });
  worker.state.connectors = [oauth('c_1', 'Alpha'), oauth('c_2', 'Beta')];
  // The worker switches a connector off and then fails to clear its sign-in,
  // as it does when the server of the sign-in does not answer.
  const failing = new Map([
    ['c_1', authState({ method: 'oauth', signedIn: true, issuerHost: 'auth.acme.test' })],
    ['c_2', authState({ method: 'oauth', signedIn: false, needsSignIn: true })],
  ]);
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-update' && payload.patch?.disconnect && failing.has(payload.id)) {
      const auth = failing.get(payload.id);
      failing.delete(payload.id);
      worker.calls.push({ type, payload });
      worker.state.connectors = worker.state.connectors.map((one) => (one.id === payload.id ? { ...one, enabled: false, status: 'off', auth } : one));
      worker.state.revision += 1;
      throw new Error('The sign-out did not work.');
    }
    return inner(type, payload);
  };
  const { document, ui } = makePage({ ...worker, request });
  await ui.refresh();
  const disconnect = document.getElementById('connectorDisconnect');
  const disconnects = () => worker.calls.filter((one) => one.type === 'connectors-update' && one.payload.patch.disconnect === true);
  const switchOf = (id, checked) => {
    const rows = [...document.getElementById('connectorsList').children, ...document.getElementById('connectorsUnconnectedList').children];
    const row = rows.find((node) => node.dataset.connector === id);
    const box = row.inputs()[0];
    box.checked = checked;
    box.dispatch('change');
  };

  // The sign-in is still there, and the connector is off: the button stays.
  await ui.openConnector('c_1');
  assert.equal(disconnect.hidden, false);
  disconnect.dispatch('click');
  await tick();
  await tick();
  assert.equal(document.getElementById('connectorEnabled').checked, false, 'the connector is off');
  assert.equal(document.getElementById('connectorError').hidden, false, 'the page says what went wrong');
  assert.match(document.getElementById('connectorError').textContent, /sign-out did not work/);
  assert.equal(disconnect.hidden, false, 'the button stays to try again');

  // The second try works.
  disconnect.dispatch('click');
  await tick();
  await tick();
  assert.equal(disconnects().length, 2, 'the click went to the worker again');
  assert.equal(document.getElementById('connectorsUnconnectedPanel').hidden, false, 'the page goes back to Unconnected');

  // The worker says the connector is not signed in any more and still failed
  // to clear it: the button stays all the same.
  await ui.openConnector('c_2');
  disconnect.dispatch('click');
  await tick();
  await tick();
  assert.equal(document.getElementById('connectorEnabled').checked, false);
  assert.equal(disconnect.hidden, false, 'the retry is offered for a connector that is off and not signed in');

  // A connector that is switched on again is disconnected like any other one
  // that is on: the retry of the failed Disconnect is over.
  switchOf('c_2', true);
  await tick();
  assert.equal(disconnect.hidden, false, 'a connector that is on can be disconnected');
  switchOf('c_2', false);
  await tick();
  assert.equal(disconnect.hidden, true, 'the retry is not offered any more');

  // A connector that never failed to disconnect has nothing to retry.
  worker.state.connectors = [...worker.state.connectors, oauth('c_3', 'Gamma', {
    enabled: false,
    status: 'off',
    auth: authState({ method: 'oauth', signedIn: false, needsSignIn: true }),
  })];
  await ui.openConnector('c_3');
  assert.equal(disconnect.hidden, true);
});

test('an address of the catalog keeps its trailing slash, and a query or a fragment is never one', () => {
  assert.equal(canonicalPresetUrl('https://api.githubcopilot.com/mcp/'), 'https://api.githubcopilot.com/mcp/', 'a trailing slash is part of the path');
  assert.equal(canonicalPresetUrl('https://api.githubcopilot.com/mcp'), 'https://api.githubcopilot.com/mcp');
  assert.notEqual(canonicalPresetUrl('https://api.githubcopilot.com/mcp/'), canonicalPresetUrl('https://api.githubcopilot.com/mcp'));
  assert.equal(findRemotePresetByUrl('https://api.githubcopilot.com/mcp/')?.id, 'github');
  assert.equal(findRemotePresetByUrl('https://api.githubcopilot.com/mcp'), null, '/mcp is not /mcp/');
  assert.equal(canonicalPresetUrl('https://mcp.notion.com/mcp?x=1'), '', 'a query is another resource');
  assert.equal(canonicalPresetUrl('https://mcp.notion.com/mcp#part'), '', 'a fragment is another resource');
  assert.equal(findRemotePresetByUrl('https://mcp.notion.com/mcp?x=1'), null);
  assert.equal(findRemotePresetByUrl('https://mcp.notion.com/mcp#part'), null);
  assert.equal(canonicalPresetUrl('https://mcp.stripe.com/'), 'https://mcp.stripe.com', 'the root slash is still dropped');
  assert.equal(findRemotePresetByUrl('https://mcp.stripe.com/')?.id, 'stripe');
  assert.equal(canonicalPresetUrl('HTTPS://MCP.NOTION.COM/mcp'), 'https://mcp.notion.com/mcp');
  assert.equal(findRemotePresetByUrl('https://mcp.notion.com/mcp')?.id, 'notion');
});

test('a bare query or fragment delimiter is never an address of the catalog', () => {
  // `new URL('https://mcp.notion.com/mcp?')` has no query and no fragment,
  // and still the address is not the clean address of the entry.
  assert.equal(canonicalPresetUrl('https://mcp.notion.com/mcp?'), '', 'an empty query is still a query');
  assert.equal(canonicalPresetUrl('https://mcp.notion.com/mcp#'), '', 'an empty fragment is still a fragment');
  assert.equal(findRemotePresetByUrl('https://mcp.notion.com/mcp?'), null);
  assert.equal(findRemotePresetByUrl('https://mcp.notion.com/mcp#'), null);
  assert.equal(canonicalPresetUrl('https://mcp.notion.com/mcp'), 'https://mcp.notion.com/mcp', 'the clean address is the entry');
  assert.equal(findRemotePresetByUrl('https://mcp.notion.com/mcp')?.id, 'notion');
});

test('the onboarding of one connector never draws over the connector the user opened', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_a',
      name: 'Postora',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      authType: 'oauth',
      enabled: false,
      approved: true,
      pinned: true,
      status: 'off',
    }),
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: false, status: 'review' }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'list_posts', protocolName: 'list_posts', chosen: true, enabled: true, access: 'read', permission: 'always-allow' })],
    c_b: [tool({ name: 'search', protocolName: 'search' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();
  await ui.openConnector('c_b');

  // The user says what a tool of Beta may do: the list of Beta waits for the
  // button that approves it.
  const searchBox = document.getElementById('connectorTools').children
    .find((one) => one.dataset.tool === 'search').inputs().find((one) => one.dataset.field === 'enabled');
  searchBox.checked = false;
  searchBox.dispatch('change');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the review of Beta waits for the user');

  // The entry of the catalog that is already approved is signed in again while
  // the user is on Beta.
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  await tick();
  await tick();

  const flow = worker.calls.map((one) => one.type);
  assert.equal(flow.includes('connectors-add'), false, 'the connector that is there is signed in again');
  assert.deepEqual(
    flow.slice(flow.indexOf('connectors-signin')),
    ['connectors-signin', 'connectors-update', 'connectors-test', 'connectors-review'],
  );
  assert.equal(worker.calls.some((one) => one.type === 'connectors-approve'), false, 'nothing was approved');
  // Beta is the connector the user is on: its list and its choices are its own.
  assert.equal(ui.state.current, 'c_b');
  assert.equal(ui.state.review.id, 'c_b', 'the tools of the onboarding are not drawn under the name of Beta');
  assert.equal(ui.state.review.reviewId, 'rv_b');
  assert.deepEqual(ui.state.choices, { search: { enabled: false, access: 'write' } }, 'the choice of Beta is untouched');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the review of Beta is still open');
  assert.deepEqual(
    document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool),
    ['search'],
    'the review shows the tools of Beta',
  );
});

test('a queued save whose edits are gone never approves a list the user did not review', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_a', name: 'Alpha', enabled: true, approved: true }),
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: true }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'echo', chosen: true, enabled: true, access: 'write', permission: 'always-ask' })],
    c_b: [tool({ name: 'search', protocolName: 'search', chosen: true, enabled: true, access: 'read', permission: 'always-allow' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  // The answer of the worker to the save of Alpha is held back until the test
  // lets it go: the save of Alpha is on its way while the user works on Beta.
  let openAlpha;
  const held = new Promise((resolve) => { openAlpha = resolve; });
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    const answer = await inner(type, payload);
    if (type === 'connectors-approve' && payload.id === 'c_a') await held;
    return answer;
  };
  const { document, ui } = makePage({ ...worker, request });
  const saves = () => worker.calls.filter((one) => one.type === 'connectors-approve');
  await ui.refresh();
  await ui.openConnector('c_a');

  const alphaBox = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  alphaBox.checked = false;
  alphaBox.dispatch('change');
  await tick();
  assert.equal(saves().length, 1, 'the save of Alpha is on its way');

  // While it is on its way the user opens Beta and changes a tool of Beta.
  await ui.openConnector('c_b');
  const betaBox = document.getElementById('connectorTools').children
    .find((one) => one.dataset.tool === 'search').inputs().find((one) => one.dataset.field === 'enabled');
  betaBox.checked = false;
  betaBox.dispatch('change');
  await tick();
  assert.equal(saves().length, 1, 'the save of Beta waits for the one that is on its way');

  // The server shows another list for Beta: the edit was made for a list that
  // is gone, and the list that is there now was never reviewed.
  worker.state.toolsBy = {
    ...worker.state.toolsBy,
    c_b: [
      tool({ name: 'search', protocolName: 'search', chosen: true, enabled: true, access: 'read', permission: 'always-allow' }),
      tool({ name: 'delete_all', protocolName: 'delete_all', description: 'Deletes everything.' }),
    ],
  };
  worker.state.reviewIdBy = { ...worker.state.reviewIdBy, c_b: 'rv_b_second' };
  await ui.openConnector('c_b');

  openAlpha();
  await tick();
  await tick();

  assert.deepEqual(saves().map((one) => one.payload.id), ['c_a'], 'the new list of Beta is not approved behind the back of the user');
  assert.equal(ui.state.review.reviewId, 'rv_b_second');
  assert.deepEqual(
    document.getElementById('connectorTools').children.map((one) => one.dataset.tool),
    ['search', 'delete_all'],
    'the page shows the list that is there now',
  );
  assert.deepEqual(
    ui.state.choices.search,
    { enabled: true, access: 'read', permission: 'always-allow' },
    'the edit that was made for the list that is gone is dropped',
  );
});

test('a queued save of a connector that is not approved any more waits for the review', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_a', name: 'Alpha', enabled: true, approved: true }),
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: true }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'echo', chosen: true, enabled: true, access: 'write', permission: 'always-ask' })],
    c_b: [tool({ name: 'search', protocolName: 'search', chosen: true, enabled: true, access: 'read', permission: 'always-allow' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  let openAlpha;
  const held = new Promise((resolve) => { openAlpha = resolve; });
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    const answer = await inner(type, payload);
    if (type === 'connectors-approve' && payload.id === 'c_a') await held;
    return answer;
  };
  const { document, ui } = makePage({ ...worker, request });
  const saves = () => worker.calls.filter((one) => one.type === 'connectors-approve');
  await ui.refresh();
  await ui.openConnector('c_a');

  const alphaBox = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  alphaBox.checked = false;
  alphaBox.dispatch('change');
  await tick();

  await ui.openConnector('c_b');
  const betaBox = document.getElementById('connectorTools').children
    .find((one) => one.dataset.tool === 'search').inputs().find((one) => one.dataset.field === 'enabled');
  betaBox.checked = false;
  betaBox.dispatch('change');
  await tick();
  assert.equal(saves().length, 1, 'the save of Beta waits for the one that is on its way');

  // Another panel changed Beta: its list is not approved any more.
  worker.state.connectors = worker.state.connectors.map((one) => (one.id === 'c_b' ? { ...one, approved: false } : one));
  worker.state.revision += 1;
  await ui.refresh();

  openAlpha();
  await tick();
  await tick();

  assert.deepEqual(saves().map((one) => one.payload.id), ['c_a'], 'the list of Beta is not approved behind the back of the user');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the list of Beta waits for the review');
  assert.deepEqual(document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool), ['search']);
  assert.equal(ui.state.choices.search.enabled, false, 'the edit of the user is still there');
});

test('a failed approval of a connector that is off keeps the choices of the user for another try', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: false, status: 'review' })];
  worker.state.tools = [
    tool({ name: 'echo' }),
    tool({ name: 'add', protocolName: 'add', description: 'Adds two numbers.' }),
  ];
  const { document, ui } = makePage(worker);
  const reviewRow = (name) => document.getElementById('connectorReviewTools').children.find((one) => one.dataset.tool === name);
  const enabledBoxOf = (name) => reviewRow(name).inputs().find((one) => one.dataset.field === 'enabled');
  await ui.refresh();
  await ui.openConnector('c_1');
  document.getElementById('connectorReview').dispatch('click');

  // The user says what a tool may do in the review.
  const echoBox = enabledBoxOf('echo');
  echoBox.checked = false;
  echoBox.dispatch('change');
  assert.deepEqual(ui.state.choices.echo, { enabled: false, access: 'write' });

  // The approval fails, and the worker says the connector is switched off now.
  worker.state.connectors = [connector({ id: 'c_1', enabled: false, approved: false, status: 'off' })];
  worker.state.failure = new Error('The worker is gone.');
  document.getElementById('connectorReviewApprove').dispatch('click');
  await tick();
  await tick();

  assert.equal(document.getElementById('connectorReviewError').hidden, false, 'the page says what went wrong');
  assert.deepEqual(ui.state.choices.echo, { enabled: false, access: 'write' }, 'the choice of the user is kept for another try');
  assert.equal(enabledBoxOf('echo').checked, false, 'the review still shows the choice of the user');

  // The second try sends the choices of the user, and every tool the dialog
  // showed with the mode it was drawn with.
  document.getElementById('connectorReviewApprove').dispatch('click');
  await tick();
  await tick();
  const calls = worker.calls.filter((one) => one.type === 'connectors-approve');
  assert.equal(calls.length, 2, 'the click went to the worker again');
  assert.deepEqual(calls[1].payload.choices, {
    echo: { enabled: false, access: 'write', permission: 'blocked' },
    add: { enabled: true, access: 'write', permission: 'always-ask' },
  });
});

test('a Disconnect that failed keeps its retry while the user opens other connectors', async () => {
  const worker = fakeWorker();
  const oauth = (id, name, over = {}) => connector({
    id,
    name,
    authType: 'oauth',
    enabled: true,
    approved: true,
    status: 'ready',
    auth: authState({ method: 'oauth', signedIn: true, issuerHost: 'auth.acme.test' }),
    ...over,
  });
  // What the worker says of a connector whose sign-in it failed to clear: off,
  // and not signed in.
  const off = { enabled: false, status: 'off', auth: authState({ method: 'oauth', signedIn: false, needsSignIn: true }) };
  worker.state.connectors = [oauth('c_a', 'Alpha'), oauth('c_c', 'Gamma'), oauth('c_b', 'Beta', off)];
  const failing = new Set(['c_a', 'c_c']);
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-update' && payload.patch?.disconnect && failing.has(payload.id)) {
      failing.delete(payload.id);
      worker.calls.push({ type, payload });
      worker.state.connectors = worker.state.connectors.map((one) => (one.id === payload.id ? { ...one, ...off } : one));
      worker.state.revision += 1;
      throw new Error('The sign-out did not work.');
    }
    return inner(type, payload);
  };
  const { document, ui } = makePage({ ...worker, request });
  await ui.refresh();
  const disconnect = document.getElementById('connectorDisconnect');
  const disconnects = () => worker.calls.filter((one) => one.type === 'connectors-update' && one.payload.patch.disconnect === true);
  const switchOf = (id, checked) => {
    const rows = [...document.getElementById('connectorsList').children, ...document.getElementById('connectorsUnconnectedList').children];
    const row = rows.find((node) => node.dataset.connector === id);
    const box = row.inputs()[0];
    box.checked = checked;
    box.dispatch('change');
  };

  // Both Disconnects fail: every connector keeps a retry of its own.
  await ui.openConnector('c_a');
  disconnect.dispatch('click');
  await tick();
  await tick();
  assert.equal(disconnect.hidden, false, 'the retry of Alpha is offered');
  await ui.openConnector('c_c');
  disconnect.dispatch('click');
  await tick();
  await tick();
  assert.equal(disconnect.hidden, false, 'the retry of Gamma is offered');
  assert.equal(disconnects().length, 2, 'both clicks went to the worker');

  // The user opens another connector and comes back.
  await ui.openConnector('c_b');
  assert.equal(disconnect.hidden, true, 'Beta never failed to disconnect');
  await ui.openConnector('c_a');
  assert.equal(disconnect.hidden, false, 'the retry of Alpha is still offered');
  await ui.openConnector('c_c');
  assert.equal(disconnect.hidden, false, 'the retry of Gamma is still offered');
  await ui.openConnector('c_b');
  assert.equal(disconnect.hidden, true, 'Beta still has nothing to retry');

  // The second try of Alpha works: its retry is over, the one of Gamma stays.
  await ui.openConnector('c_a');
  disconnect.dispatch('click');
  await tick();
  await tick();
  assert.equal(disconnects().length, 3, 'the second click of Alpha went to the worker');
  assert.equal(document.getElementById('connectorsUnconnectedPanel').hidden, false, 'the page goes back to Unconnected');
  await ui.openConnector('c_a');
  assert.equal(disconnect.hidden, true, 'nothing is left to retry for Alpha');
  await ui.openConnector('c_c');
  assert.equal(disconnect.hidden, false, 'the retry of Gamma is untouched');

  // A connector that is switched on again is disconnected like any other one
  // that is on: the retry of Gamma is over.
  switchOf('c_c', true);
  await tick();
  switchOf('c_c', false);
  await tick();
  await ui.openConnector('c_c');
  assert.equal(disconnect.hidden, true, 'the retry is not offered any more');
});

test('an approval that is on its way locks the review and ignores the choices made meanwhile', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: false, status: 'review' })];
  worker.state.tools = [
    tool({ name: 'echo' }),
    tool({ name: 'add', protocolName: 'add', description: 'Adds two numbers.' }),
  ];
  // The answer of the worker to the approval is held back until the test lets
  // it go, and it is a failure the first time.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let refuse = true;
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-approve' && refuse) {
      worker.calls.push({ type, payload });
      await held;
      throw new Error('The worker is gone.');
    }
    return inner(type, payload);
  };
  const { document, ui } = makePage({ ...worker, request });
  const reviewTools = document.getElementById('connectorReviewTools');
  // The real page answers querySelectorAll: the controls of the review are
  // locked with the button.
  reviewTools.querySelectorAll = () => reviewTools.all().filter((node) => node.tagName === 'INPUT' || node.tagName === 'SELECT');
  const controls = () => reviewTools.all().filter((node) => node.tagName === 'INPUT' || node.tagName === 'SELECT');
  const approveButton = document.getElementById('connectorReviewApprove');
  const approvals = () => worker.calls.filter((one) => one.type === 'connectors-approve');
  await ui.refresh();
  await ui.openConnector('c_1');
  document.getElementById('connectorReview').dispatch('click');

  // The user says what a tool may do, then approves.
  const echoBox = reviewTools.children.find((one) => one.dataset.tool === 'echo').inputs().find((one) => one.dataset.field === 'enabled');
  echoBox.checked = false;
  echoBox.dispatch('change');
  approveButton.dispatch('click');
  await tick();

  assert.equal(approvals().length, 1, 'the approval is on its way');
  assert.equal(approveButton.disabled, true, 'the button of the approval is locked');
  assert.ok(controls().length > 0, 'the review has controls');
  assert.ok(controls().every((one) => one.disabled === true), 'the controls of the review are locked');

  // A control that changes while the answer is on its way changes nothing.
  const addMark = reviewTools.children.find((one) => one.dataset.tool === 'add').inputs().find((one) => one.dataset.field === 'access');
  addMark.checked = true;
  addMark.dispatch('change');
  assert.deepEqual(ui.state.choices, { echo: { enabled: false, access: 'write' } }, 'the choice made meanwhile is ignored');
  assert.equal(addMark.checked, false, 'the control goes back to the choice that is sent');
  // A second click on the button sends nothing.
  approveButton.dispatch('click');
  await tick();
  assert.equal(approvals().length, 1, 'one approval is on its way at a time');

  // The answer is a failure: the review is unlocked, and the choice the user
  // made before is still there.
  release();
  await tick();
  await tick();
  assert.equal(document.getElementById('connectorReviewError').hidden, false, 'the page says what went wrong');
  assert.equal(approveButton.disabled, false, 'the button of the approval is unlocked');
  assert.ok(controls().every((one) => one.disabled === false), 'the controls of the review are unlocked');
  assert.deepEqual(ui.state.choices, { echo: { enabled: false, access: 'write' } });

  // The second try sends the choice the user made before, not the one that was
  // ignored, and every tool the dialog showed with the mode it was drawn with.
  refuse = false;
  approveButton.dispatch('click');
  await tick();
  await tick();
  assert.equal(approvals().length, 2, 'the click went to the worker again');
  assert.deepEqual(approvals()[1].payload.choices, {
    echo: { enabled: false, access: 'write', permission: 'blocked' },
    add: { enabled: true, access: 'write', permission: 'always-ask' },
  });
});
test('the bulk menu of a group never offers the cardless mode and cannot promote a tool the user did not mark', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true })];
  worker.state.tools = [
    tool({ name: 'get_feed', protocolName: 'get_feed', hint: true, chosen: false, enabled: true, access: 'write' }),
    tool({ name: 'create_post', protocolName: 'create_post', hint: false, chosen: false, enabled: true, access: 'write' }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');

  const bulkRead = document.getElementById('connectorBulkRead');
  const values = bulkRead.children.map((node) => node.value);
  assert.equal(values.includes('always-allow'), false, 'the cardless mode is not offered for a whole group');
  assert.deepEqual(values, ['needs-approval', 'always-ask', 'blocked']);
  // The row of a tool still offers it: that mark is the choice of the user.
  const row = document.getElementById('connectorTools').children.find((one) => one.dataset.tool === 'get_feed');
  const rowSelect = row.all().find((node) => node.tagName === 'SELECT');
  assert.equal(rowSelect.children.some((node) => node.value === 'always-allow'), true, 'the row of a tool still offers it');

  // Asked for anyway, it changes nothing: a tool the user never marked as
  // reading may not become a cardless read because the server hinted it.
  bulkRead.value = 'always-allow';
  bulkRead.dispatch('change');
  await tick();
  assert.equal(worker.calls.some((one) => one.type === 'connectors-approve'), false, 'nothing was saved');
  assert.equal(ui.state.choices.get_feed, undefined, 'the tool the server only hinted about is untouched');
  assert.equal(ui.state.choices.create_post, undefined);
});

test('a rename that leaves the email alone never writes the email of the sign-in', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_1',
      name: 'Postora',
      authType: 'oauth',
      enabled: true,
      approved: true,
      auth: authState({ method: 'oauth', signedIn: true, email: 'token@acme.test' }),
    }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');
  const updates = () => worker.calls.filter((one) => one.type === 'connectors-update');

  // The inline editor shows the email of the sign-in; a rename that does not
  // touch it must not freeze it as the choice of the user.
  document.getElementById('connectorInlineEditor').hidden = true;
  document.getElementById('connectorNameEditBtn').dispatch('click');
  assert.equal(document.getElementById('connectorInlineEmailInput').value, 'token@acme.test');
  document.getElementById('connectorInlineNameInput').value = 'Postora Main';
  document.getElementById('connectorInlineSave').dispatch('click');
  await tick();
  assert.deepEqual(updates()[0].payload.patch, { name: 'Postora Main' });
  assert.equal('accountEmail' in updates()[0].payload.patch, false, 'the fallback email is not frozen');

  // The dialog says the same.
  document.getElementById('connectorEdit').dispatch('click');
  assert.equal(document.getElementById('connectorEmailInput').value, 'token@acme.test');
  document.getElementById('connectorNameInput').value = 'Postora Ops';
  document.getElementById('connectorDialogSave').dispatch('click');
  await tick();
  assert.equal(updates()[1].payload.patch.name, 'Postora Ops');
  assert.equal('accountEmail' in updates()[1].payload.patch, false, 'the dialog does not freeze it either');

  // An email the user does change is written.
  document.getElementById('connectorEdit').dispatch('click');
  document.getElementById('connectorEmailInput').value = 'typed@acme.test';
  document.getElementById('connectorDialogSave').dispatch('click');
  await tick();
  assert.equal(updates()[2].payload.patch.accountEmail, 'typed@acme.test');
});

test('a connector that is set up while the user reviews another one never takes the page over', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: false, status: 'review' }),
    connector({ id: 'c_a', name: 'Postora Work', address: 'https://api.postora.cloud/functions/v1/mcp', enabled: false, approved: false, status: 'off' }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'list_posts', protocolName: 'list_posts', hint: true })],
    c_b: [tool({ name: 'search', protocolName: 'search' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();
  await ui.openConnector('c_b');
  document.getElementById('connectorReview').dispatch('click');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the review of Beta is open');

  // Alpha is set up from the catalog while the user looks at Beta.
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  await tick();
  await tick();

  assert.equal(worker.calls.some((one) => one.type === 'connectors-signin'), true, 'Alpha was signed in');
  assert.equal(ui.state.current, 'c_b', 'the page stays on the connector the user opened');
  assert.equal(ui.state.review.id, 'c_b', 'the list of Alpha is not drawn under the name of Beta');
  assert.deepEqual(document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool), ['search'], 'the review still shows the tools of Beta');
});

test('a connector that is set up while an approval is on its way never unlocks or takes the review over', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: false, status: 'review' }),
    connector({ id: 'c_a', name: 'Postora Work', address: 'https://api.postora.cloud/functions/v1/mcp', enabled: false, approved: false, status: 'off' }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'list_posts', protocolName: 'list_posts', hint: true })],
    c_b: [tool({ name: 'search', protocolName: 'search' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-approve' && payload.id === 'c_b') await held;
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  const approveButton = document.getElementById('connectorReviewApprove');
  await ui.refresh();
  await ui.openConnector('c_b');
  document.getElementById('connectorReview').dispatch('click');
  approveButton.dispatch('click');
  await tick();
  assert.equal(approveButton.disabled, true, 'the approval of Beta is on its way');

  // Alpha is set up while that approval waits for the worker.
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  await tick();
  await tick();

  assert.equal(worker.calls.some((one) => one.type === 'connectors-signin'), true, 'Alpha was signed in');
  assert.equal(ui.state.current, 'c_b', 'the page stays on the connector the user is approving');
  assert.equal(approveButton.disabled, true, 'the approval that is on its way is not unlocked');
  assert.deepEqual(document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool), ['search'], 'the review still shows the tools of Beta');

  release();
  await tick();
  await tick();
  const approval = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.equal(approval.payload.id, 'c_b', 'the approval of Beta went through');
  assert.equal(approval.payload.reviewId, 'rv_b');
});

test('a list that changes under an open review is drawn again, and the approval carries the new review id', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: false, status: 'review' })];
  worker.state.tools = [tool({ name: 'echo' })];
  worker.state.reviewId = 'rv_first';
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');
  document.getElementById('connectorReview').dispatch('click');
  assert.deepEqual(document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool), ['echo']);

  // The worker holds another list now, and the page reads it again.
  worker.state.tools = [tool({ name: 'echo' }), tool({ name: 'third', protocolName: 'third', description: 'A new tool.' })];
  worker.state.reviewId = 'rv_second';
  await ui.openConnector('c_1');

  assert.deepEqual(document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool), ['echo', 'third'], 'the review shows the list that is there now');
  document.getElementById('connectorReviewApprove').dispatch('click');
  await tick();
  const call = worker.calls.find((one) => one.type === 'connectors-approve');
  assert.equal(call.payload.reviewId, 'rv_second', 'the approval carries the review id of the list that is shown');
  assert.deepEqual(Object.keys(call.payload.choices).sort(), ['echo', 'third']);
});

test('a queued save never opens a review the page holds no list for', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_a', name: 'Alpha', enabled: true, approved: true }),
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: true }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'echo', chosen: true, enabled: true, access: 'write', permission: 'always-ask' })],
    c_b: [tool({ name: 'search', protocolName: 'search', chosen: true, enabled: true, access: 'write', permission: 'always-ask' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  const approvals = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-approve') {
      approvals.push(payload);
      if (payload.id === 'c_a') await held;
    }
    return inner(type, payload);
  };
  const { document, ui } = makePage({ ...worker, request });
  await ui.refresh();
  await ui.openConnector('c_a');

  const alphaBox = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  alphaBox.checked = false;
  alphaBox.dispatch('change');
  await tick();
  assert.equal(approvals.length, 1, 'the save of Alpha is on its way');

  // The user opens Beta and changes a tool of Beta: its save waits.
  await ui.openConnector('c_b');
  const betaBox = document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');
  betaBox.checked = false;
  betaBox.dispatch('change');
  await tick();
  assert.equal(approvals.length, 1, 'the save of Beta waits for the one that is on its way');

  // Another panel took the approval of Beta away, and the page holds no list
  // of Beta any more.
  worker.state.connectors = worker.state.connectors.map((one) => (one.id === 'c_b' ? { ...one, approved: false } : one));
  worker.state.revision += 1;
  worker.state.failure = new Error('The worker is gone.');
  await ui.openConnector('c_b');
  assert.equal(ui.state.review, null, 'the page holds no list of Beta');

  release();
  await tick();
  await tick();
  await tick();

  assert.equal(approvals.length, 1, 'nothing was approved behind the back of the user');
  assert.equal(document.getElementById('connectorReviewDialog').open, false, 'no empty review was opened');
});

test('an edit made for a list is gone when a tool changes its hint or the destination changes', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true, destinationHash: 'sha256:one', listFingerprint: 'sha256:list' })];
  worker.state.tools = [tool({ name: 'echo', chosen: true, enabled: true, access: 'write', permission: 'always-ask' })];
  const { document, ui } = makePage(worker);
  await ui.refresh();
  await ui.openConnector('c_1');
  const enabledBox = () => document.getElementById('connectorTools').children[0].inputs().find((one) => one.dataset.field === 'enabled');

  worker.state.failure = new Error('The worker is gone.');
  enabledBox().checked = false;
  enabledBox().dispatch('change');
  await tick();
  await tick();
  assert.equal(ui.state.choices.echo.enabled, false, 'the edit is not saved yet');

  // The server says another thing about the same tool: the edit was made for
  // a tool that is not this one any more.
  worker.state.tools = [tool({ name: 'echo', chosen: true, enabled: true, access: 'write', permission: 'always-ask', hint: true })];
  worker.state.reviewId = 'rv_second';
  await ui.openConnector('c_1');
  assert.equal(ui.state.choices.echo.enabled, true, 'an edit for a tool that changed its hint is gone');

  // The same holds for a destination whose query changed on the same path.
  worker.state.failure = new Error('The worker is gone.');
  enabledBox().checked = false;
  enabledBox().dispatch('change');
  await tick();
  await tick();
  assert.equal(ui.state.choices.echo.enabled, false);
  worker.state.connectors = [connector({ id: 'c_1', enabled: true, approved: true, destinationHash: 'sha256:two', listFingerprint: 'sha256:list' })];
  worker.state.revision += 1;
  await ui.openConnector('c_1');
  assert.equal(ui.state.choices.echo.enabled, true, 'an edit for another destination is gone');
});

test('a sign-in that fails while the user reviews another connector never takes the page over', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_b', name: 'Beta', enabled: true, approved: false, status: 'review' }),
    connector({ id: 'c_a', name: 'Postora Work', address: 'https://api.postora.cloud/functions/v1/mcp', enabled: false, approved: false, status: 'off' }),
  ];
  worker.state.toolsBy = {
    c_a: [tool({ name: 'list_posts', protocolName: 'list_posts', hint: true })],
    c_b: [tool({ name: 'search', protocolName: 'search' })],
  };
  worker.state.reviewIdBy = { c_a: 'rv_a', c_b: 'rv_b' };
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    // The worker writes every call down before it answers, and this one
    // fails.
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      throw new Error('The sign-in did not work.');
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();
  await ui.openConnector('c_b');
  document.getElementById('connectorReview').dispatch('click');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the review of Beta is open');

  // Alpha is set up from the catalog while the user looks at Beta, and
  // its sign-in fails.
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();
  await tick();
  await tick();

  assert.equal(worker.calls.some((one) => one.type === 'connectors-signin'), true, 'Alpha was asked to sign in');
  assert.equal(ui.state.current, 'c_b', 'the page stays on the connector the user is reviewing');
  assert.equal(ui.state.review.id, 'c_b', 'the list of Beta is still the list of the page');
  assert.equal(ui.state.review.reviewId, 'rv_b', 'and it is still the list that was reviewed');
  assert.equal(document.getElementById('connectorReviewDialog').open, true, 'the review of Beta is still open');
  assert.deepEqual(
    document.getElementById('connectorReviewTools').children.map((one) => one.dataset.tool),
    ['search'],
    'the review still shows the tools of Beta',
  );
  assert.equal(document.getElementById('connectorsError').hidden, false, 'the failure is said on the list');
  assert.match(document.getElementById('connectorsError').textContent, /sign-in did not work/);
});

test('an OAuth preset click that hits no-metadata removes its draft and opens editable setup dialog without auto-opening a tab', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      throw Object.assign(new Error('No OAuth metadata.'), { code: 'no-metadata' });
    }
    return inner(type, payload);
  };
  const created = [];
  const tabs = { create: (options) => created.push(options) };
  const port = fakePort();
  const { document, ui, opened } = makePage({ ...worker, request }, { connectConfirmPort: () => port, tabs });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  const addCall = worker.calls.find((one) => one.type === 'connectors-add');
  assert.equal(addCall?.payload?.connector?.onboardingDraft, true, 'preset click stages as an onboardingDraft');
  const removeCall = worker.calls.find((one) => one.type === 'connectors-remove');
  assert.equal(removeCall?.payload?.onlyOnboardingDraft, true, 'cleanup uses onlyOnboardingDraft guard');
  const preset = REMOTE_PRESETS.find((one) => one.id === 'postora');
  assert.equal(worker.state.connectors.length, 0, 'no connector is left behind');
  assert.equal(opened.length, 0, 'no connector page is opened');
  assert.equal(created.length, 0, 'never ambushes user by auto-opening docsUrl tab');
  assert.equal(document.getElementById('connectorDialog').open, true, 'setup dialog opens so user can fix URL or switch auth');
  assert.equal(document.getElementById('connectorAddressInput').readOnly, false, 'address is editable after no-metadata');
  assert.equal(document.getElementById('connectorDialogDocsLink').href, preset.docsUrl);
  assert.equal(document.getElementById('connectorDialogDocsLink').hidden, false);
  assert.equal(document.getElementById('connectorDialogError').hidden, false);
  assert.match(document.getElementById('sumConnectors').textContent, /0/);
});

test('user-cancelled OAuth attempt leaves no connector behind and opens no setup dialog', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      throw Object.assign(new Error('Sign-in error: denied'), { code: 'denied' });
    }
    return inner(type, payload);
  };
  const created = [];
  const tabs = { create: (options) => created.push(options) };
  const port = fakePort();
  const { document, ui, opened } = makePage({ ...worker, request }, { connectConfirmPort: () => port, tabs });
  await ui.refresh();

  const postoraCard = () => document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard().all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(worker.state.connectors.length, 0, 'cancelled OAuth attempt is removed');
  assert.equal(opened.length, 0, 'does not navigate to connector detail page');
  assert.equal(created.length, 0, 'user cancellation opens no external tab');
  assert.equal(document.getElementById('connectorDialog').open, false, 'user cancellation does not reopen setup dialog');
  assert.equal(document.getElementById('connectorsError').hidden, false);
});

test('client-id-needed and registration-failed open setup dialog with Client ID input, docs link, bearer fallback, and retry onboarding cleanly', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  let errorCode = 'client-id-needed';
  let failOnce = false;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin' && (!payload.clientId || failOnce)) {
      failOnce = false;
      worker.calls.push({ type, payload });
      throw Object.assign(new Error('Need client id or manual auth.'), { code: errorCode });
    }
    return inner(type, payload);
  };
  const created = [];
  const tabs = { create: (options) => created.push(options) };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port, tabs });
  await ui.refresh();

  const preset = REMOTE_PRESETS.find((one) => one.id === 'postora');
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(worker.state.connectors.length, 0, 'initial staged draft is removed');
  assert.equal(created.length, 0, 'docs link is exposed in dialog instead of opening an unexpected tab');
  assert.equal(document.getElementById('connectorDialog').open, true, 'setup dialog opens for Client ID entry');
  assert.equal(document.getElementById('connectorDialogClientIdField').hidden, false, 'dialog Client ID field is visible');
  assert.equal(document.getElementById('connectorDialogDocsLink').href, preset.docsUrl);
  assert.equal(document.getElementById('connectorGetKeyLink').href, preset.docsUrl);
  assert.equal(document.getElementById('connectorDialogSave').hidden, true, 'Save is hidden in OAuth preset setup mode');
  assert.equal(document.getElementById('connectorDialogError').hidden, false);
  assert.equal(document.getElementById('connectorDialogError').textContent, t('connector.errClientIdNeeded'));

  // Switching AuthType to bearer reveals token input and Save button for PAT onboarding.
  document.getElementById('connectorAuthType').value = 'bearer';
  document.getElementById('connectorAuthType').dispatch('change');
  assert.equal(document.getElementById('connectorTokenField').hidden, false);
  assert.equal(document.getElementById('connectorDialogSave').hidden, false);
  document.getElementById('connectorAuthType').value = 'oauth';
  document.getElementById('connectorAuthType').dispatch('change');
  assert.equal(document.getElementById('connectorDialogSave').hidden, true);

  // A failed retry (e.g. registration-failed) removes the new staged draft and reopens the dialog keeping the typed clientId.
  failOnce = true;
  errorCode = 'registration-failed';
  document.getElementById('connectorDialogClientIdInput').value = 'my-client-123';
  document.getElementById('connectorDialogSignIn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(worker.state.connectors.length, 0, 'failed retry removes its staged draft too');
  assert.equal(document.getElementById('connectorDialog').open, true, 'dialog reopens on retry failure');
  assert.equal(document.getElementById('connectorDialogClientIdInput').value, 'my-client-123', 'typed clientId is preserved');

  // Retrying with working sign-in completes onboarding.
  document.getElementById('connectorDialogSignIn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 8; i += 1) await tick();

  const signInCalls = worker.calls.filter((one) => one.type === 'connectors-signin');
  assert.equal(signInCalls.at(-1)?.payload?.clientId, 'my-client-123');
  assert.equal(signInCalls.at(-1)?.payload?.onboardingLease, 'lease-c_2');
  assert.equal(worker.state.connectors.length, 1);
  assert.equal(worker.state.connectors[0].enabled, true);
  assert.equal(worker.state.connectors[0].onboardingDraft, false);
});

test('Client ID retry keeps accountEmail out of failed drafts, saves it after sign-in, and preserves signed-in connectors if test fails', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  let failSignIn = true;
  let failTest = false;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin' && failSignIn) {
      worker.calls.push({ type, payload });
      throw Object.assign(new Error('Need client id.'), { code: 'client-id-needed' });
    }
    if (type === 'connectors-test' && failTest) {
      worker.calls.push({ type, payload });
      throw new Error('Server test failed.');
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui, opened } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  // Retry with an email entered while sign-in still fails: email is omitted from staged add so cleanup removes the draft.
  document.getElementById('connectorEmailInput').value = 'owner@acme.test';
  document.getElementById('connectorDialogClientIdInput').value = 'client-abc';
  document.getElementById('connectorDialogSignIn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  const stagedAdds = worker.calls.filter((one) => one.type === 'connectors-add');
  assert.equal(stagedAdds.at(-1)?.payload?.connector?.accountEmail, undefined, 'accountEmail is not saved on failed draft');
  assert.equal(worker.state.connectors.length, 0, 'failed retry with email still cleans up staged draft');
  assert.equal(document.getElementById('connectorDialog').open, true);
  assert.equal(document.getElementById('connectorEmailInput').value, 'owner@acme.test', 'typed email stays in reopened form');
  assert.equal(document.getElementById('connectorDialogClientIdInput').value, 'client-abc');
  assert.equal(document.getElementById('connectorAddressInput').readOnly, true, 'preset retry destination stays locked');
  assert.equal(document.getElementById('connectorAuthType').disabled, false, 'user may switch from OAuth to API key');

  // Now sign-in succeeds, email is saved, and post-sign-in test failure keeps connector and opens its detail screen.
  failSignIn = false;
  failTest = true;
  document.getElementById('connectorDialogSignIn').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 8; i += 1) await tick();

  assert.equal(worker.state.connectors.length, 1, 'signed-in connector is preserved on test failure');
  assert.equal(worker.state.connectors[0].accountEmail, 'owner@acme.test');
  assert.deepEqual(opened, [{ id: 'c_2', opener: null }], 'navigates to signed-in connector detail page on post-sign-in failure');
  assert.equal(document.getElementById('connectorDialog').open, false, 'does not reopen add form after sign-in');
  assert.match(document.getElementById('connectorError').textContent, /Server test failed/);
});

test('refresh prunes unleased onboardingDraft records, revisits expired leased drafts on later refresh, and rechecks after conflicts', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_orphan',
      name: 'Postora',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      onboardingDraft: true,
      onboardingActive: false,
      authType: 'oauth',
      enabled: false,
      pinned: false,
      approved: false,
      auth: authState({ method: 'oauth', signedIn: false, signedOut: false }),
    }),
    connector({
      id: 'c_active_other_panel',
      name: 'Linear',
      address: 'https://mcp.linear.app/mcp',
      onboardingDraft: true,
      onboardingActive: true,
      authType: 'oauth',
      enabled: false,
      pinned: false,
      approved: false,
      auth: authState({ method: 'oauth', signedIn: false, signedOut: false }),
    }),
    connector({
      id: 'c_promoted',
      name: 'Notion Draft',
      address: 'https://mcp.notion.com/mcp',
      onboardingDraft: true,
      onboardingActive: false,
      authType: 'oauth',
      enabled: false,
      pinned: false,
      approved: false,
      auth: authState({ method: 'oauth', signedIn: false, signedOut: false }),
    }),
    connector({
      id: 'c_manual_no_email',
      name: 'Manual Postora',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      onboardingDraft: false,
      authType: 'oauth',
      enabled: false,
      pinned: false,
      approved: false,
      auth: authState({ method: 'oauth', signedIn: false, signedOut: false }),
    }),
    connector({
      id: 'c_restored',
      name: 'Postora Backup',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      accountEmail: 'saved@postora.cloud',
      authType: 'oauth',
      enabled: false,
      pinned: false,
      approved: false,
      auth: authState({ method: 'oauth', signedIn: false, signedOut: false }),
    }),
  ];
  // Simulate another panel enabling `c_promoted` right before its removal lands.
  const inner = worker.request;
  let injectedConflict = false;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-remove' && payload.id === 'c_promoted' && !injectedConflict) {
      injectedConflict = true;
      worker.calls.push({ type, payload });
      worker.state.connectors = worker.state.connectors.map((one) => (one.id === 'c_promoted'
        ? { ...one, enabled: true, onboardingDraft: false }
        : one));
      worker.state.revision += 1;
      throw Object.assign(new Error('Conflict'), { code: 'conflict' });
    }
    return inner(type, payload);
  };
  const { document, ui } = makePage({ ...worker, request });
  await ui.refresh();

  assert.equal(worker.calls.filter((one) => one.type === 'connectors-remove' && one.payload.id === 'c_orphan').length, 1);
  assert.equal(worker.calls.some((one) => one.type === 'connectors-remove' && one.payload.id === 'c_active_other_panel'), false, 'leased draft from another panel is never pruned');
  assert.equal(worker.calls.filter((one) => one.type === 'connectors-remove' && one.payload.id === 'c_promoted').length, 1, 'conflict retry rechecks eligibility and skips promoted record');
  assert.deepEqual(worker.state.connectors.map((one) => one.id), ['c_active_other_panel', 'c_promoted', 'c_manual_no_email', 'c_restored']);
  assert.match(document.getElementById('sumConnectors').textContent, /1/);
  assert.equal(document.getElementById('connectorsUnconnectedCount').textContent, String(REMOTE_PRESETS.length + 3));

  // Once the foreign lease expires (onboardingActive flips false), a subsequent refresh cleans it up.
  worker.state.connectors = worker.state.connectors.map((one) => (one.id === 'c_active_other_panel'
    ? { ...one, onboardingActive: false }
    : one));
  await ui.refresh();
  assert.equal(worker.calls.some((one) => one.type === 'connectors-remove' && one.payload.id === 'c_active_other_panel'), true, 'expired foreign draft is pruned on later refresh');
  assert.deepEqual(worker.state.connectors.map((one) => one.id), ['c_promoted', 'c_manual_no_email', 'c_restored']);
});

test('preset card does not reuse another panel onboardingDraft and busy guard blocks concurrent Save & Sign in', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_other_panel_draft',
      name: 'Linear Draft',
      address: 'https://mcp.linear.app/mcp',
      onboardingDraft: true,
      onboardingActive: true,
      authType: 'oauth',
      enabled: false,
    }),
  ];
  let resolveSignIn;
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin' && payload.id === 'c_2') {
      worker.calls.push({ type, payload });
      return new Promise((resolve) => { resolveSignIn = () => resolve(inner(type, payload)); });
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();

  const linearCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'linear');
  linearCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  // Clicking the preset staged a brand-new c_2 rather than trying to sign in to c_other_panel_draft.
  const addCall = worker.calls.find((one) => one.type === 'connectors-add');
  assert.equal(addCall?.payload?.connector?.onboardingDraft, true);
  assert.equal(worker.calls.some((one) => one.type === 'connectors-signin' && one.payload.id === 'c_other_panel_draft'), false);
  assert.equal(document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'figma').all().find((node) => node.tagName === 'BUTTON').disabled, true);

  // Opening the add dialog and clicking Save & Sign in while c_2 sign-in is busy is ignored so confirmPort is not clobbered.
  document.getElementById('connectorsAdd').dispatch('click');
  document.getElementById('connectorNameInput').value = 'Custom OAuth';
  document.getElementById('connectorAddressInput').value = 'https://custom.example/mcp';
  document.getElementById('connectorAuthType').value = 'oauth';
  document.getElementById('connectorAuthType').dispatch('change');
  const callsBefore = worker.calls.length;
  document.getElementById('connectorDialogSignIn').dispatch('click');
  await tick();
  assert.equal(worker.calls.length, callsBefore, 'busy guard blocks Save & Sign in while OAuth flow is active');

  resolveSignIn();
  for (let i = 0; i < 6; i += 1) await tick();
  assert.equal(worker.state.connectors.find((one) => one.id === 'c_2')?.enabled, true);
});

test('clicking an OAuth preset card does not mutate a disabled non-OAuth connector for the same URL on failure', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_bearer',
      name: 'Postora Bearer',
      address: 'https://api.postora.cloud/functions/v1/mcp',
      authType: 'bearer',
      enabled: false,
      pinned: true,
      approved: true,
      hasKey: true,
    }),
  ];
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      throw Object.assign(new Error('Denied.'), { code: 'denied' });
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(worker.calls.some((one) => one.type === 'connectors-update'), false, 'never mutates non-OAuth saved connector');
  assert.equal(worker.state.connectors.length, 1);
  assert.equal(worker.state.connectors[0].id, 'c_bearer');
  assert.equal(worker.state.connectors[0].authType, 'bearer');
  assert.equal(worker.state.connectors[0].approved, true);
  assert.equal(worker.state.connectors[0].pinned, true);
});

test('Monday.com catalog card stages current /mcp endpoint even when a disabled /sse OAuth record exists', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({
      id: 'c_sse',
      name: 'Monday Legacy',
      address: 'https://mcp.monday.com/sse',
      authType: 'oauth',
      enabled: false,
    }),
  ];
  const port = fakePort();
  const { document, ui } = makePage(worker, { connectConfirmPort: () => port });
  await ui.refresh();

  const mondayCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'monday');
  mondayCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  const addCall = worker.calls.find((one) => one.type === 'connectors-add');
  assert.equal(addCall?.payload?.connector?.address, 'https://mcp.monday.com/mcp', 'stages /mcp rather than reusing /sse');
  assert.equal(worker.state.connectors.find((one) => one.id === 'c_sse')?.address, 'https://mcp.monday.com/sse');
  assert.equal(worker.state.connectors.find((one) => one.id === 'c_2')?.enabled, true);
});

test('async client-id-needed failure does not overwrite an open custom add dialog', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  let rejectSignIn;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      return new Promise((_resolve, reject) => { rejectSignIn = reject; });
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  // While sign-in is waiting, the user opens the custom Add dialog and enters custom text.
  document.getElementById('connectorsAdd').dispatch('click');
  document.getElementById('connectorNameInput').value = 'My Custom Server';
  document.getElementById('connectorAddressInput').value = 'https://custom.example/mcp';

  rejectSignIn(Object.assign(new Error('Need client id.'), { code: 'client-id-needed' }));
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(document.getElementById('connectorNameInput').value, 'My Custom Server', 'custom form input is preserved');
  assert.equal(document.getElementById('connectorAddressInput').value, 'https://custom.example/mcp');
  assert.equal(document.getElementById('connectorsError').hidden, false, 'error is reported on list instead of overwriting form');
});

test('Unconnected card remove button confirms and deletes pre-existing unconnected connectors on the catalog', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_old', name: 'Old Draft', authType: 'oauth', enabled: false }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const oldRow = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.connector === 'c_old');
  const removeBtn = oldRow.all().find((node) => node.dataset.action === 'remove');
  assert.ok(removeBtn, 'unconnected row exposes an explicit remove button');
  removeBtn.dispatch('click');
  assert.equal(document.getElementById('connectorRemoveDialog').open, true, 'confirmation dialog opens');

  document.getElementById('connectorRemoveConfirm').dispatch('click');
  for (let i = 0; i < 4; i += 1) await tick();

  assert.equal(worker.state.connectors.length, 0);
  assert.equal(document.getElementById('connectorRemoveDialog').open, false);
  assert.equal(ui.state.current, '', 'stays on catalog when deleting from card');
});

test('Meta, Meta Developer, Atlassian, and Monday.com presets resolve current and legacy URLs cleanly', () => {
  const monday = REMOTE_PRESETS.find((one) => one.id === 'monday');
  assert.equal(monday?.url, 'https://mcp.monday.com/mcp');
  assert.equal(findRemotePresetByUrl('https://mcp.monday.com/mcp')?.id, 'monday');
  assert.equal(findRemotePresetByUrl('https://mcp.monday.com/sse')?.id, 'monday');

  const meta = REMOTE_PRESETS.find((one) => one.id === 'meta');
  assert.equal(meta?.url, 'https://mcp.facebook.com/ads');
  assert.equal(findRemotePresetByUrl('https://mcp.facebook.com/ads')?.id, 'meta');
  assert.equal(findRemotePresetByUrl('https://mcp.facebook.com/mcp')?.id, 'meta');

  const metaDev = REMOTE_PRESETS.find((one) => one.id === 'meta_developer');
  assert.equal(metaDev?.url, 'https://mcp.facebook.com/devtools');
  assert.equal(findRemotePresetByUrl('https://mcp.facebook.com/devtools')?.id, 'meta_developer');
  assert.equal(findRemotePresetByUrl('https://developers.facebook.com/mcp')?.id, 'meta_developer');

  const atlassian = REMOTE_PRESETS.find((one) => one.id === 'atlassian');
  assert.equal(atlassian?.url, 'https://mcp.atlassian.com/v1/mcp');
  assert.equal(findRemotePresetByUrl('https://mcp.atlassian.com/v1/mcp')?.id, 'atlassian');
  assert.equal(findRemotePresetByUrl('https://mcp.atlassian.com/v1/sse')?.id, 'atlassian');
});

test('dialog Save & Sign in reserves OAuth busy lock synchronously while connectors-add is pending', async () => {
  const worker = fakeWorker();
  let releaseAdd;
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-add') {
      worker.calls.push({ type, payload });
      return new Promise((resolve) => { releaseAdd = () => resolve(inner(type, payload)); });
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();

  document.getElementById('connectorsAdd').dispatch('click');
  document.getElementById('connectorNameInput').value = 'Dialog Pending';
  document.getElementById('connectorAddressInput').value = 'https://dialog.example/mcp';
  document.getElementById('connectorAuthType').value = 'oauth';
  document.getElementById('connectorAuthType').dispatch('change');
  document.getElementById('connectorDialogSignIn').dispatch('click');

  // While connectors-add is still in flight, preset cards are already disabled and clicking one is blocked.
  const linearBtn = () => document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'linear').all().find((node) => node.tagName === 'BUTTON');
  assert.equal(linearBtn().disabled, true, 'preset card disabled synchronously before connectors-add resolves');
  const callsDuringAdd = worker.calls.length;
  linearBtn().dispatch('click');
  await tick();
  assert.equal(worker.calls.length, callsDuringAdd, 'concurrent preset click is ignored while dialog add is pending');

  releaseAdd();
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();
  assert.equal(worker.state.connectors.find((one) => one.name === 'Dialog Pending')?.enabled, true);
  assert.equal(linearBtn().disabled, false, 'preset cards re-enable after dialog OAuth flow finishes');
});

test('a close event that is still queued when the setup dialog opens again does not reset the new form', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      throw Object.assign(new Error('Need client id or manual auth.'), { code: 'client-id-needed' });
    }
    return inner(type, payload);
  };
  const port = fakePort();
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port, tabs: { create: () => {} } });
  await ui.refresh();

  // The user opens the add dialog and closes it. The browser delivers the
  // close event of a dialog later, not inside the code that closed it.
  document.getElementById('connectorsAdd').dispatch('click');
  document.getElementById('connectorDialogCancel').dispatch('click');
  assert.equal(document.getElementById('connectorDialog').open, false, 'the add dialog is closed');

  // Before that event is delivered, an OAuth preset fails and the setup
  // dialog opens for the Client ID.
  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(document.getElementById('connectorDialog').open, true, 'the setup dialog is open');
  document.getElementById('connectorDialogClientIdInput').value = 'my-client-123';

  // The queued close event of the earlier dialog arrives now.
  document.getElementById('connectorDialog').dispatch('close');

  assert.equal(document.getElementById('connectorDialogClientIdInput').value, 'my-client-123', 'the typed Client ID stays');
  assert.equal(document.getElementById('connectorAddressInput').readOnly, true, 'the address stays locked');
  assert.equal(document.getElementById('connectorDialogSave').hidden, true, 'the form is still the setup of the preset');
});

test('the close event of a dialog that is not opened again still clears the form', async () => {
  const worker = fakeWorker();
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const firecrawlCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'firecrawl');
  firecrawlCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  assert.equal(document.getElementById('connectorDialog').open, true, 'the setup of the preset is open');
  document.getElementById('connectorDialogClientIdInput').value = 'my-client-123';

  // The Escape key closes the dialog without the page clearing anything
  // first: the close event is what clears the form.
  document.getElementById('connectorDialog').close();
  document.getElementById('connectorDialog').dispatch('close');

  assert.equal(document.getElementById('connectorDialogClientIdInput').value, '', 'the Client ID is cleared');
});

test('a draft another panel is setting up has no remove button on its card', async () => {
  const worker = fakeWorker();
  worker.state.connectors = [
    connector({ id: 'c_active', name: 'Active Draft', authType: 'oauth', onboardingDraft: true, onboardingActive: true }),
    connector({ id: 'c_idle', name: 'Idle Draft', authType: 'bearer', onboardingDraft: true, onboardingActive: false }),
  ];
  const { document, ui } = makePage(worker);
  await ui.refresh();

  const active = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.connector === 'c_active');
  assert.ok(active, 'the draft that is being set up is shown');
  assert.equal(active.all().find((node) => node.dataset.action === 'remove'), undefined, 'it offers no removal: the sign-in needs it');

  const idle = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.connector === 'c_idle');
  assert.ok(idle.all().find((node) => node.dataset.action === 'remove'), 'a draft nobody is setting up can be removed');
});

test('a preset sign-in that fails does not open a setup form over an open removal question', async () => {
  const worker = fakeWorker();
  const inner = worker.request;
  let rejectSignIn;
  const request = async (type, payload = {}) => {
    if (type === 'connectors-signin') {
      worker.calls.push({ type, payload });
      return new Promise((_resolve, reject) => { rejectSignIn = reject; });
    }
    return inner(type, payload);
  };
  const port = fakePort();
  worker.state.connectors = [connector({ id: 'c_old', name: 'Old Draft', authType: 'oauth' })];
  const { document, ui } = makePage({ ...worker, request }, { connectConfirmPort: () => port });
  await ui.refresh();

  const postoraCard = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.preset === 'postora');
  postoraCard.all().find((node) => node.tagName === 'BUTTON').dispatch('click');
  await tick();
  port.send({ type: 'connectors-confirm-ready' });
  await tick();

  // While the sign-in waits, the user asks to remove an unconnected connector.
  const oldRow = document.getElementById('connectorsUnconnectedList').children.find((one) => one.dataset.connector === 'c_old');
  oldRow.all().find((node) => node.dataset.action === 'remove').dispatch('click');
  assert.equal(document.getElementById('connectorRemoveDialog').open, true, 'the removal question is open');

  rejectSignIn(Object.assign(new Error('Need client id.'), { code: 'client-id-needed' }));
  for (let i = 0; i < 6; i += 1) await tick();

  assert.equal(document.getElementById('connectorDialog').open, false, 'no setup form opens over the question');
  assert.equal(document.getElementById('connectorRemoveDialog').open, true, 'the question the user asked is still the one they see');
});
