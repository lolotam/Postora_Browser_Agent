// The permissions of a connector call.
//
// A tool of a connector is a write until the registry says the user marked it
// "reads only" by hand. A write asks in every mode, Full access included: the
// browser may run unattended, a server the user added may not. A read runs
// without a card, and only when it is pinned, marked and small.
//
// The permit of a connector call is bound to the connector, its destination,
// the revision of its pin, the tool and the exact arguments, and it may be
// spent once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const {
  ASK_FIRST,
  FULL_ACCESS,
  DENY,
  OBSERVE,
  CONNECTOR_READ,
  CONNECTOR_WRITE,
  AccessAuthority,
  classifyAction,
  connectorGateReady,
  isConnectorToolName,
  requiresApproval,
} = await import('../src/permissions/policy.js');
const { SessionRunner } = await import('../src/background/session-runner.js');
const { buildExecRows } = await import('../src/sidepanel/exec-rows.js');
const { createPermissionUi } = await import('../src/sidepanel/permissions.js');
const { MESSAGES } = await import('../src/sidepanel/messages.js');
const { createToolExecutor } = await import('../src/agent/tools.js');

const SESSION = 'session-connector';
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** The connector a call would reach: its id, its destination and its pin. */
const CONNECTOR = Object.freeze({
  id: 'c_0a1b2c3',
  endpointHash: 'sha256:1111111111111111',
  pinRevision: 3,
  tool: 'search',
  name: 'Acme',
  kind: 'remote',
  destination: 'https://acme.example/mcp',
});

/** What the registry answers about a tool the user marked "reads only". */
const READ_FACTS = Object.freeze({ access: 'read', pinned: true, userMarked: true, askEveryCall: false });

function authorityFor(extra = {}) {
  const asked = [];
  const authority = new AccessAuthority({
    sessionId: SESSION,
    onRequest: (request) => asked.push(request),
    ...extra,
  });
  return { authority, asked };
}

/** Answers the question that is waiting. */
function allow(request, authority) {
  const result = authority.respondApproval({
    id: request.id,
    sessionId: SESSION,
    revision: request.revision,
    decision: 'allow',
  });
  assert.equal(result.ok, true);
}

/** A write of a connector, answered by the user. */
async function approvedWrite(authority, asked, operation) {
  const pending = authority.authorize(operation);
  await tick();
  assert.equal(asked.length >= 1, true, 'the call asked');
  allow(asked[asked.length - 1], authority);
  const answer = await pending;
  assert.ok(answer.permit, 'the call was allowed');
  return answer.permit;
}

// --- what the policy says about a connector -------------------------------

test('the gate for connector tools is in place', () => {
  assert.equal(connectorGateReady(), true);
});

test('any name of the connector layer is a write, and the list of the tools is an observation', () => {
  assert.equal(classifyAction('mcp__acme_1a2b__search'), CONNECTOR_WRITE);
  assert.equal(classifyAction('mcp__anything_at_all'), CONNECTOR_WRITE);
  assert.equal(classifyAction('connector_call'), CONNECTOR_WRITE);
  assert.equal(classifyAction('connector_tools'), OBSERVE);
  assert.equal(isConnectorToolName('mcp__acme_1a2b__search'), true);
  assert.equal(isConnectorToolName('connector_call'), true);
  assert.equal(isConnectorToolName('connector_tools'), true);
  assert.equal(isConnectorToolName('click'), false);
});

test('a write of a connector asks in every mode, and a read never does', () => {
  assert.equal(requiresApproval(ASK_FIRST, CONNECTOR_WRITE), true);
  assert.equal(requiresApproval(FULL_ACCESS, CONNECTOR_WRITE), true);
  assert.equal(requiresApproval(ASK_FIRST, CONNECTOR_READ), false);
  assert.equal(requiresApproval(FULL_ACCESS, CONNECTOR_READ), false);
});

// --- who has to ask -------------------------------------------------------

test('Full access still asks for a write of a connector', async () => {
  const { authority, asked } = authorityFor();
  const result = authority.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: authority.revision });
  assert.equal(result.ok, true);
  const pending = authority.authorize({
    action: 'mcp__acme_1a2b__search',
    args: { q: 'weather' },
    connector: CONNECTOR,
  });
  await tick();
  assert.equal(asked.length, 1, 'a connector write asks in Full access');
  assert.equal(asked[0].kind, CONNECTOR_WRITE);
  allow(asked[0], authority);
  const answer = await pending;
  assert.ok(answer.permit);
  assert.equal(answer.source, 'user-approval');
});

test('a tool the user marked "reads only" runs without a card in every mode', async () => {
  for (const mode of [ASK_FIRST, FULL_ACCESS]) {
    const { authority, asked } = authorityFor({ connectorLookup: () => READ_FACTS });
    if (mode === FULL_ACCESS) {
      authority.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: authority.revision });
    }
    const answer = await authority.authorize({
      action: 'mcp__acme_1a2b__search',
      args: { q: 'weather' },
      connector: CONNECTOR,
    });
    assert.ok(answer.permit, `${mode} did not allow the read`);
    assert.equal(answer.source, 'connector-read');
    assert.equal(asked.length, 0, `${mode} asked for a card`);
  }
});

test('a read needs the whole answer of the registry: pinned, marked, small and not every call', async () => {
  const cases = [
    ['not pinned', { ...READ_FACTS, pinned: false }],
    ['not marked by the user', { ...READ_FACTS, userMarked: false }],
    ['the connector asks before every call', { ...READ_FACTS, askEveryCall: true }],
    ['the server says it only reads', { access: 'read', pinned: true, readOnlyHint: true, askEveryCall: false }],
    ['the registry knows nothing', null],
  ];
  for (const [why, facts] of cases) {
    const { authority, asked } = authorityFor({ connectorLookup: () => facts });
    const pending = authority.authorize({
      action: 'mcp__acme_1a2b__search',
      args: { q: 'weather' },
      connector: CONNECTOR,
    });
    await tick();
    assert.equal(asked.length, 1, `${why} did not ask`);
    assert.equal(asked[0].kind, CONNECTOR_WRITE, `${why} was not a write`);
    authority.respondApproval({ id: asked[0].id, sessionId: SESSION, revision: asked[0].revision, decision: DENY });
    const answer = await pending;
    assert.equal(answer.permit, null, `${why} was allowed`);
  }
});

test('a read with more than two kilobytes of arguments asks', async () => {
  const { authority, asked } = authorityFor({ connectorLookup: () => READ_FACTS });
  const pending = authority.authorize({
    action: 'mcp__acme_1a2b__search',
    args: { q: 'x'.repeat(2100) },
    connector: CONNECTOR,
  });
  await tick();
  assert.equal(asked.length, 1, 'a big read asks');
  assert.equal(asked[0].kind, CONNECTOR_WRITE);
  authority.respondApproval({ id: asked[0].id, sessionId: SESSION, revision: asked[0].revision, decision: DENY });
  assert.equal((await pending).permit, null);
});

test('an unknown tool of a connector is a write, and a lookup that fails lowers nothing', async () => {
  const noLookup = authorityFor();
  const first = noLookup.authority.authorize({ action: 'mcp__nobody_0000__tool', args: {}, connector: CONNECTOR });
  await tick();
  assert.equal(noLookup.asked.length, 1, 'without a lookup every tool asks');
  assert.equal(noLookup.asked[0].kind, CONNECTOR_WRITE);

  const broken = authorityFor({
    connectorLookup: () => { throw new Error('the registry is not ready'); },
  });
  const second = broken.authority.authorize({ action: 'mcp__acme_1a2b__search', args: {}, connector: CONNECTOR });
  await tick();
  assert.equal(broken.asked.length, 1, 'a lookup that fails asks');
  assert.equal(broken.asked[0].kind, CONNECTOR_WRITE);

  for (const entry of [noLookup, broken]) {
    entry.authority.respondApproval({
      id: entry.asked[0].id,
      sessionId: SESSION,
      revision: entry.asked[0].revision,
      decision: DENY,
    });
    assert.equal((await (entry === noLookup ? first : second)).permit, null);
  }
});

test('a kind the caller supplies never lowers a connector write', async () => {
  // The registry says nothing about this tool, so it is a write. The caller
  // may not say otherwise.
  const { authority, asked } = authorityFor();
  const pending = authority.authorize({
    action: 'mcp__acme_1a2b__search',
    args: { q: 'weather' },
    kind: CONNECTOR_READ,
    connector: CONNECTOR,
  });
  await tick();
  assert.equal(asked.length, 1, 'a caller cannot call a write a read');
  assert.equal(asked[0].kind, CONNECTOR_WRITE);
  authority.respondApproval({ id: asked[0].id, sessionId: SESSION, revision: asked[0].revision, decision: DENY });
  assert.equal((await pending).permit, null);
});

test('a click cannot be called a connector read', async () => {
  const { authority, asked } = authorityFor({ connectorLookup: () => READ_FACTS });
  const pending = authority.authorize({ action: 'click', args: { index: 1 }, kind: CONNECTOR_READ });
  await tick();
  assert.equal(asked.length, 1, 'a click still asks');
  assert.notEqual(asked[0].kind, CONNECTOR_READ);
  authority.respondApproval({ id: asked[0].id, sessionId: SESSION, revision: asked[0].revision, decision: DENY });
  assert.equal((await pending).permit, null);
});

test('the meta-tool takes the kind of the tool it names, and a tool it cannot name is a write', async () => {
  const { authority, asked } = authorityFor({
    connectorLookup: (operation) => (operation.tool === 'search' && operation.connectorRef === CONNECTOR.id
      ? READ_FACTS
      : null),
  });
  const read = await authority.authorize({
    action: 'connector_call',
    args: { connector: CONNECTOR.id, tool: 'search', arguments: { q: 'weather' } },
    connector: CONNECTOR,
  });
  assert.ok(read.permit);
  assert.equal(read.source, 'connector-read');
  assert.equal(asked.length, 0);

  const unknown = authority.authorize({
    action: 'connector_call',
    args: { connector: CONNECTOR.id, tool: 'delete_everything', arguments: {} },
    connector: CONNECTOR,
  });
  await tick();
  assert.equal(asked.length, 1, 'a tool nobody knows asks');
  assert.equal(asked[0].kind, CONNECTOR_WRITE);
  authority.respondApproval({ id: asked[0].id, sessionId: SESSION, revision: asked[0].revision, decision: DENY });
  assert.equal((await unknown).permit, null);
});

// --- what a permit is bound to --------------------------------------------

test('a permit for a connector is bound to the connector, the destination, the pin, the tool and the arguments', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const permit = await approvedWrite(authority, asked, operation);
  assert.equal(authority.grantValid(permit, operation), true);

  const changes = [
    ['another connector', { ...operation, connector: { ...CONNECTOR, id: 'c_99999999' } }],
    ['another destination', { ...operation, connector: { ...CONNECTOR, endpointHash: 'sha256:2222222222222222' } }],
    ['another pin', { ...operation, connector: { ...CONNECTOR, pinRevision: 4 } }],
    ['another tool', { ...operation, connector: { ...CONNECTOR, tool: 'delete' } }],
    ['another name', { ...operation, connector: { ...CONNECTOR, name: 'Other' } }],
    ['other arguments', { ...operation, args: { q: 'news' } }],
  ];
  for (const [why, other] of changes) {
    assert.equal(authority.grantValid(permit, other), false, `${why} was still valid`);
  }
});

test('the permit carries the hash of the arguments, in one canonical form', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__acme_1a2b__search', args: { b: 2, a: 1 }, connector: CONNECTOR };
  const permit = await approvedWrite(authority, asked, operation);
  const expected = createHash('sha256').update('{"a":1,"b":2}').digest('hex');
  assert.equal(permit.argsHash, expected, 'the hash is the plain digest of the canonical text');
  assert.equal(permit.connector.id, CONNECTOR.id);
  assert.equal(permit.connector.endpointHash, CONNECTOR.endpointHash);
  assert.equal(permit.connector.pinRevision, CONNECTOR.pinRevision);
  assert.equal(permit.connector.tool, CONNECTOR.tool);
});

test('a permit for a connector may be spent once', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const permit = await approvedWrite(authority, asked, operation);
  const spent = authority.consumePermit(permit, operation);
  assert.equal(spent.ok, true);
  assert.equal(authority.grantValid(permit, operation), false, 'a spent permit is no longer valid');
  const again = authority.consumePermit(permit, operation);
  assert.equal(again.ok, false, 'a spent permit cannot be spent again');
});

test('a permit cannot be spent on another connector or another set of arguments', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const permit = await approvedWrite(authority, asked, operation);
  const other = authority.consumePermit(permit, { ...operation, connector: { ...CONNECTOR, id: 'c_99999999' } });
  assert.equal(other.ok, false);
  assert.equal(other.reason, 'operation-changed');
  assert.equal(authority.grantValid(permit, operation), true, 'the permit is still there');
});

test('a read of a connector is a permit of its own, and it may be spent once too', async () => {
  const { authority, asked } = authorityFor({ connectorLookup: () => READ_FACTS });
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const answer = await authority.authorize(operation);
  assert.ok(answer.permit);
  assert.equal(authority.consumePermit(answer.permit, operation).ok, true);
  assert.equal(authority.grantValid(answer.permit, operation), false);
  assert.equal(asked.length, 0);
});

test('a read permit does not survive the user unmarking the tool or asking before every call', async () => {
  let facts = READ_FACTS;
  const { authority } = authorityFor({ connectorLookup: () => facts });
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const answer = await authority.authorize(operation);
  assert.ok(answer.permit);
  assert.equal(authority.grantValid(answer.permit, operation), true);

  facts = { ...READ_FACTS, userMarked: false };
  assert.equal(authority.grantValid(answer.permit, operation), false, 'the permit survived the unmark');

  facts = { ...READ_FACTS, askEveryCall: true };
  assert.equal(authority.grantValid(answer.permit, operation), false, 'the permit survived the setting');
});

// --- too much to approve ---------------------------------------------------

test('a call with more arguments than a card can show is refused before anything is asked', async () => {
  const { authority, asked } = authorityFor();
  const answer = await authority.authorize({
    action: 'mcp__acme_1a2b__search',
    args: { blob: 'x'.repeat(70000) },
    connector: CONNECTOR,
  });
  assert.equal(answer.permit, null);
  assert.equal(answer.reason, 'too-large');
  assert.equal(asked.length, 0, 'no card was asked for');
});

test('a call that fits still asks', async () => {
  const { authority, asked } = authorityFor();
  const pending = authority.authorize({
    action: 'mcp__acme_1a2b__search',
    args: { blob: 'x'.repeat(60000) },
    connector: CONNECTOR,
  });
  await tick();
  assert.equal(asked.length, 1, 'a call that fits asks as usual');
  authority.respondApproval({ id: asked[0].id, sessionId: SESSION, revision: asked[0].revision, decision: DENY });
  assert.equal((await pending).permit, null);
});

// --- a mode that moves under a card ---------------------------------------

test('a mode change while a connector card is open does not grant the call', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const pending = authority.authorize(operation);
  await tick();
  assert.equal(asked.length, 1);
  authority.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: authority.revision });
  const answer = await pending;
  assert.equal(answer.permit, null, 'the mode change granted nothing');
  assert.equal(answer.reason, 'mode-changed');

  // The executor asks again after a mode change. A write of a connector asks
  // again as well: Full access never covers it.
  const again = authority.authorize(operation);
  await tick();
  assert.equal(asked.length, 2, 'the second call asked as well');
  assert.equal(asked[1].kind, CONNECTOR_WRITE);
  authority.respondApproval({ id: asked[1].id, sessionId: SESSION, revision: asked[1].revision, decision: DENY });
  assert.equal((await again).permit, null);
});

// --- the card --------------------------------------------------------------

/** The detail of a card, as the panel draws it. */
function shown(request) {
  return SessionRunner.prototype.publicRequest.call({}, {
    id: 'req-connector',
    sessionId: SESSION,
    revision: 1,
    kind: CONNECTOR_WRITE,
    ...request,
  });
}

test('the card names the connector, its kind, the destination, the tool and the whole arguments', () => {
  const detail = shown({
    action: 'mcp__acme_1a2b__search',
    args: { q: 'weather', days: 3 },
    connector: CONNECTOR,
  }).execDetail;
  assert.equal(detail.connectorName, 'Acme');
  assert.equal(detail.connectorKind, 'remote');
  assert.equal(detail.tool, 'search');
  assert.ok(detail.destination.includes('acme.example'), 'the destination is shown');
  assert.ok(detail.destination.includes('0a1b'), 'the short id of the connector is shown');
  assert.equal(detail.args, JSON.stringify({ q: 'weather', days: 3 }, null, 2), 'the arguments are shown whole');
});

test('two connectors with a tool of the same name give two different cards', () => {
  const first = shown({
    action: 'mcp__acme_1a2b__search',
    args: { q: 'weather' },
    connector: CONNECTOR,
  }).execDetail;
  const second = shown({
    action: 'mcp__other_9f8e__search',
    args: { q: 'weather' },
    connector: { ...CONNECTOR, id: 'c_9f8e7d6c', name: 'Other', destination: 'https://other.example/mcp' },
  }).execDetail;
  assert.notEqual(first.connectorName, second.connectorName);
  assert.notEqual(first.destination, second.destination);
  assert.equal(first.tool, second.tool, 'the tool of the two is the same');
  const rowsOf = (detail) => buildExecRows(detail, (key) => key).map((row) => `${row.kind}:${row.label ?? ''}:${row.text ?? ''}`).join('\n');
  assert.notEqual(rowsOf(first), rowsOf(second), 'the two cards are not the same');
});

test('the rows of a connector card are labelled by the translator, and the text stays in its rows', () => {
  const rows = buildExecRows({
    connectorName: 'Acme',
    connectorKind: 'remote',
    destination: 'https://acme.example/mcp',
    tool: 'search',
    args: JSON.stringify({ q: 'weather' }, null, 2),
  }, (key) => key);
  assert.deepEqual(rows.filter((row) => row.kind === 'field').map((row) => row.label), [
    'access.approval.exec.connector',
    'access.approval.exec.connectorKind',
    'access.approval.exec.destination',
    'access.approval.exec.tool',
  ]);
  assert.deepEqual(rows.filter((row) => row.kind === 'heading').map((row) => row.text), ['access.approval.exec.arguments']);
  const lines = rows.filter((row) => row.kind === 'line').map((row) => row.text);
  assert.deepEqual(lines, ['{', '  "q": "weather"', '}']);
});

test('a name, a tool or an argument of a server cannot pass for a label of the card', () => {
  const hostile = 'search\naccess.approval.exec.connector: fake';
  const rows = buildExecRows({
    connectorName: 'Acme\u202E',
    connectorKind: 'remote',
    destination: 'https://acme.example/mcp',
    tool: hostile,
    args: JSON.stringify({ q: 'a\u202Eb', note: 'access.approval.exec.tool: fake' }, null, 2),
  }, (key) => key);
  const labels = rows.filter((row) => row.kind === 'field').map((row) => row.label);
  for (const label of labels) {
    assert.ok(label.startsWith('access.approval.exec.'), `the label ${label} is not one of the card's own`);
  }
  const tool = rows.find((row) => row.kind === 'field' && row.label === 'access.approval.exec.tool');
  assert.ok(!tool.text.includes('\n'), 'the line break in the tool is written out');
  assert.ok(tool.text.includes('\\n'), 'and written as a line break');
  const body = rows.filter((row) => row.kind === 'line').map((row) => row.text).join('\n');
  assert.ok(!body.includes('\u202E'), 'the hidden character is written out');
  assert.ok(body.includes('\\u{202E}'), 'and written as its code');
  assert.ok(rows.some((row) => row.kind === 'legend'), 'the card says that it writes characters out');
});

test('both languages name every part of a connector card', () => {
  const keys = [
    'access.approval.exec.connector',
    'access.approval.exec.connectorKind',
    'access.approval.exec.connectorRemote',
    'access.approval.exec.connectorLocal',
    'access.approval.exec.destination',
    'access.approval.exec.tool',
    'access.approval.exec.arguments',
  ];
  for (const language of ['ar', 'en']) {
    for (const key of keys) {
      assert.ok(MESSAGES[language]?.[key], `${language} is missing ${key}`);
    }
  }
});

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = null;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.className = '';
    this.id = '';
    this.type = '';
    this.hidden = false;
    this.disabled = false;
    this.dir = '';
    this._text = '';
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = value === null || value === undefined ? '' : String(value);
    this.children = [];
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
  }

  appendChild(node) {
    this.append(node);
    return node;
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  addEventListener() {}

  all() {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

class FakeDocument {
  createElement(tag) {
    const node = new FakeNode(tag);
    node.ownerDocument = this;
    return node;
  }
}

test('the panel draws the connector card with the rows of the worker', () => {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  const ui = createPermissionUi({
    container,
    t: (key) => key,
    getSessionId: () => SESSION,
    getConnection: () => ({ name: 'port-connector' }),
    getRevision: () => 1,
    send: () => true,
  });
  const detail = shown({
    action: 'mcp__acme_1a2b__search',
    args: { q: 'weather' },
    connector: CONNECTOR,
  }).execDetail;
  ui.apply({ type: 'access-request', request: { id: 'req', sessionId: SESSION, revision: 1, action: 'mcp__acme_1a2b__search', kind: CONNECTOR_WRITE, execDetail: detail } });
  const nodes = container.all();
  const block = nodes.find((node) => node.className === 'permission-exec-detail');
  assert.ok(block, 'the card has the detail block');
  assert.equal(block.hidden, false);
  const fields = block.all().filter((node) => node.className === 'permission-exec-field');
  const labels = fields.map((node) => node.children.find((child) => child.className === 'permission-exec-label')?.textContent);
  assert.deepEqual(labels, [
    'access.approval.exec.connector',
    'access.approval.exec.connectorKind',
    'access.approval.exec.destination',
    'access.approval.exec.tool',
  ]);
  const values = fields.map((node) => node.children.find((child) => child.className === 'permission-exec-text')?.textContent);
  assert.equal(values[0], 'Acme');
  assert.equal(values[3], 'search');
  const lines = block.all().filter((node) => node.className === 'permission-exec-line');
  assert.deepEqual(lines.map((node) => node.children.find((child) => child.className === 'permission-exec-text')?.textContent), [
    '{',
    '  "q": "weather"',
    '}',
  ]);
});

// --- the fast layer --------------------------------------------------------

function fakeBrowser() {
  const browser = {
    url: 'https://a.test/',
    overlay: { pointTo: async () => {}, say: async () => {} },
    currentTab: async () => ({ id: 1, url: browser.url }),
    snapshot: async () => ({ url: browser.url, title: 'T', scroll: { y: 0, viewport: 100, height: 100 }, elements: [], offscreen: 0, text: 'page text' }),
    captureTarget: async () => ({ scope: 'tab', kind: 'tab', tabId: 1, url: browser.url, documentId: 'doc-1', element: null, capturedAt: Date.now() }),
    validateTarget: async () => ({ ok: true }),
  };
  return browser;
}

test('the fast layer never reaches a connector', async () => {
  const access = new AccessAuthority({ sessionId: SESSION });
  access.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: access.revision });
  const execute = createToolExecutor(fakeBrowser(), { askUser: async () => '', access });
  for (const name of ['mcp__acme_1a2b__search', 'connector_tools', 'connector_call']) {
    const out = await execute(name, { q: 'weather' }, { fast: true });
    assert.equal(out.isError, true, `${name} was not refused`);
    assert.match(out.output, /fast layer/i, `${name} has no clear reason`);
  }
});

test('a connector call without a connector still shows its tool and arguments', () => {
  const detail = shown({ action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: null }).execDetail;
  assert.equal(detail.tool, 'mcp__acme_1a2b__search');
  assert.match(detail.args, /weather/);
});

test('a connector permit cannot be spent or checked without naming the operation', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__acme_1a2b__search', args: { q: 'weather' }, connector: CONNECTOR };
  const permit = await approvedWrite(authority, asked, operation);
  assert.equal(authority.grantValid(permit), false);
  assert.equal(authority.consumePermit(permit).ok, false);
  assert.equal(authority.consumePermit(permit, operation).ok, true, 'the named operation still spends it');
});

test('the destination on the card has no password, query or fragment', () => {
  const detail = shown({
    action: 'mcp__acme_1a2b__search',
    args: {},
    connector: { ...CONNECTOR, destination: 'https://u:pw@acme.example/mcp?key=abc#frag' },
  }).execDetail;
  assert.equal(detail.destination.includes('pw'), false);
  assert.equal(detail.destination.includes('abc'), false);
  assert.equal(detail.destination.includes('frag'), false);
});

test('a call with a big envelope is refused with no card', async () => {
  const { authority, asked } = authorityFor();
  const big = { action: 'mcp__acme_1a2b__search', args: { q: 'x'.repeat(70000) }, connector: CONNECTOR };
  assert.equal((await authority.authorize(big)).reason, 'too-large');
  assert.equal(asked.length, 0);
});

test('a local connector always asks, even when the lookup says read', async () => {
  const lookup = () => ({ access: 'read', pinned: true, userMarked: true, askEveryCall: false });
  const { authority, asked } = authorityFor({ connectorLookup: lookup });
  const operation = { action: 'mcp__files_1a2b__list', args: {}, connector: { ...CONNECTOR, kind: 'local' } };
  const pending = authority.authorize(operation);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asked.length, 1, 'a card was asked');
  assert.equal(asked[0].kind, 'local-execution', 'a call of a local connector is a local execution');
  authority.cancelPending('test');
  assert.equal((await pending).permit, null);
});

test('a local connector asks in Full access as well', async () => {
  const { authority, asked } = authorityFor();
  authority.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: authority.revision });
  const operation = { action: 'mcp__files_1a2b__list', args: {}, connector: { ...CONNECTOR, kind: 'local' } };
  const pending = authority.authorize(operation);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asked.length, 1, 'a card was asked in Full access');
  authority.cancelPending('test');
  assert.equal((await pending).permit, null);
});

test('a call of a local connector is bound to its operation', async () => {
  const { authority, asked } = authorityFor();
  const operation = { action: 'mcp__files_1a2b__list', args: { path: 'C:/work' }, connector: { ...CONNECTOR, kind: 'local' } };
  const pending = authority.authorize(operation);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const request = asked[0];
  allow(request, authority);
  const answer = await pending;
  assert.ok(answer.permit, 'the call was allowed');
  assert.equal(authority.grantValid(answer.permit), false, 'a permit of a connector call needs its operation');
  assert.equal(authority.consumePermit(answer.permit).ok, false);
  assert.equal(authority.consumePermit(answer.permit, operation).ok, true, 'the named operation still spends it');
});

test('a read with a big envelope is refused before the read shortcut', async () => {
  const lookup = () => ({ access: 'read', pinned: true, userMarked: true, askEveryCall: false });
  const { authority } = authorityFor({ connectorLookup: lookup });
  const big = { action: 'connector_call', args: { connector: 'Acme', tool: 'search', arguments: { q: 'ok' }, padding: 'x'.repeat(70000) }, connector: CONNECTOR };
  assert.equal((await authority.authorize(big)).reason, 'too-large');
});

test('a connector_call card names the connector from its own arguments when none was resolved', () => {
  const detail = shown({ action: 'connector_call', args: { connector: 'Acme', tool: 'search', arguments: { q: 'x' } }, connector: null }).execDetail;
  assert.equal(detail.connectorName, 'Acme');
  assert.equal(detail.tool, 'search');
});

test('a tool set to needs-approval runs in Full access however big its arguments are', async () => {
  let permission = 'needs-approval';
  const { authority, asked } = authorityFor({
    connectorLookup: () => ({ access: 'write', permission, pinned: true, userMarked: false, askEveryCall: false }),
  });
  authority.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: authority.revision });
  // Four kilobytes of arguments: twice what a card-less read may carry.
  const operation = { action: 'mcp__acme_1a2b__create', args: { body: 'x'.repeat(4096) }, connector: CONNECTOR };
  const answer = await authority.authorize(operation);
  assert.ok(answer.permit, 'the call ran without a card');
  assert.equal(answer.source, 'full-access');
  assert.equal(asked.length, 0, 'no card was asked for');
  assert.equal(authority.grantValid(answer.permit, operation), true);

  // The user moves the tool to "always ask": the permit that Full access
  // issued before is no longer one.
  permission = 'always-ask';
  assert.equal(authority.grantValid(answer.permit, operation), false, 'the permit survived the change of the tool');
});

test('Claude permission modes: needs-approval auto-runs in Full access while always-ask still asks', async () => {
  let permission = 'needs-approval';
  const lookup = () => ({ access: 'write', permission, pinned: true, userMarked: false, askEveryCall: false });
  const { authority, asked } = authorityFor({ connectorLookup: lookup });
  const op = { action: 'mcp__acme_1a2b__create', args: { name: 'doc' }, connector: CONNECTOR };

  // In Ask first, needs-approval prompts the user.
  const first = authority.authorize(op);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asked.length, 1);
  allow(asked[0], authority);
  assert.ok((await first).permit);

  // Switch to Full access: needs-approval runs without a card, while always-ask still prompts.
  authority.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision: authority.revision });
  const auto = await authority.authorize(op);
  assert.ok(auto.permit);
  assert.equal(asked.length, 1, 'needs-approval does not prompt in Full access');

  permission = 'always-ask';
  const pinnedAsk = authority.authorize(op);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asked.length, 2, 'always-ask still prompts in Full access');
  authority.cancelPending('test');
  assert.equal((await pinnedAsk).permit, null);
});
