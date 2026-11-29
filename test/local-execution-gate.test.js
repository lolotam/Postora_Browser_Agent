// A2: local execution must never ride the Full-access shortcut, and the card
// must say exactly what would run locally.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { ASK_FIRST, FULL_ACCESS, DENY, LOCAL_EXECUTION, AccessAuthority, classifyAction, requiresApproval } = await import('../src/permissions/policy.js');
const { SessionRunner } = await import('../src/background/session-runner.js');
const { createPermissionUi } = await import('../src/sidepanel/permissions.js');
const { buildExecRows } = await import('../src/sidepanel/exec-rows.js');
const { MESSAGES } = await import('../src/sidepanel/messages.js');

const workspaceCss = fs.readFileSync(new URL('../src/sidepanel/workspace.css', import.meta.url), 'utf8');

const LOCAL_ACTIONS = ['run_terminal', 'project_run', 'run_javascript', 'project_write'];
const SESSION = 'session-local';
const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeAuthority({ mode = ASK_FIRST, extra = {} } = {}) {
  const asked = [];
  const authority = new AccessAuthority({
    sessionId: SESSION,
    onRequest: (request) => asked.push(request),
    ...extra,
  });
  if (mode === FULL_ACCESS) {
    const result = authority.setMode(FULL_ACCESS, {
      trusted: true,
      acknowledged: true,
      expectedRevision: authority.revision,
    });
    assert.equal(result.ok, true);
  }
  return { authority, asked };
}

async function refuse(request, pending, authority) {
  const settled = authority.respondApproval({
    id: request.id,
    sessionId: SESSION,
    revision: request.revision,
    decision: DENY,
  });
  assert.equal(settled.ok, true);
  const answer = await pending;
  assert.equal(answer.permit, null);
  assert.equal(answer.reason, 'denied');
  return answer;
}

test('the result kinds used for trimming are unchanged for the four tools', async () => {
  const { kindOf } = await import('../src/agent/tool-kinds.js');
  // The access kind lives in the policy; the trimming kinds stay as they were.
  for (const action of LOCAL_ACTIONS) assert.notEqual(kindOf(action), LOCAL_EXECUTION, action);
});

test('local execution is classified and requires approval in Ask first while Full access grants without asking', () => {
  assert.equal(LOCAL_EXECUTION, 'local-execution');
  for (const action of LOCAL_ACTIONS) {
    assert.equal(classifyAction(action), LOCAL_EXECUTION, `${action} is not classified as local execution`);
  }
  assert.equal(requiresApproval(ASK_FIRST, LOCAL_EXECUTION), true);
  assert.equal(requiresApproval(FULL_ACCESS, LOCAL_EXECUTION), false);
});

test('local execution asks and stays blocked when denied in Ask first', async () => {
  for (const action of LOCAL_ACTIONS) {
    const { authority, asked } = makeAuthority();
    const pending = authority.authorize({ action, args: {} });
    await tick();
    assert.equal(asked.length, 1, `${action} did not ask in Ask first`);
    assert.equal(asked[0].kind, 'local-execution', `${action} lost its kind`);
    await refuse(asked[0], pending, authority);
  }
});

test('local execution gets a permit in Full access without popping an approval card on every step', async () => {
  for (const action of LOCAL_ACTIONS) {
    const { authority, asked } = makeAuthority({ mode: FULL_ACCESS });
    const answer = await authority.authorize({ action, args: {} });
    assert.ok(answer.permit, `${action} did not receive a permit in Full access`);
    assert.equal(answer.source, 'full-access');
    assert.equal(asked.length, 0, `${action} should not ask when Full access is active`);
  }
});

test('a click still gets a permit in Full access without a card', async () => {
  const { authority, asked } = makeAuthority({ mode: FULL_ACCESS });
  const answer = await authority.authorize({ action: 'click', args: { index: 1 } });
  assert.ok(answer.permit);
  assert.equal(answer.source, 'full-access');
  assert.equal(asked.length, 0);
});

test('the local tools keep the Full access shortcut, and only a connector write asks', async () => {
  // The owner decided on 2026-11-29: the tools that were already there keep
  // their behaviour. Only the calls of a connector ask in Full access.
  const connector = {
    id: 'c_0a1b2c3',
    endpointHash: 'sha256:1111111111111111',
    pinRevision: 1,
    tool: 'search',
    name: 'Acme',
    kind: 'remote',
    destination: 'https://acme.example/mcp',
  };
  const { authority, asked } = makeAuthority({ mode: FULL_ACCESS });
  for (const action of LOCAL_ACTIONS) {
    const answer = await authority.authorize({ action, args: {} });
    assert.ok(answer.permit, `${action} did not receive a permit in Full access`);
    assert.equal(answer.source, 'full-access', `${action} did not use the Full access shortcut`);
  }
  assert.equal(asked.length, 0, 'a local tool asked for a card');

  const pending = authority.authorize({ action: 'mcp__acme_1a2b__search', args: { q: 'x' }, connector });
  await tick();
  assert.equal(asked.length, 1, 'a connector write asks in Full access');
  assert.equal(asked[0].kind, 'connector-write');
  authority.respondApproval({
    id: asked[0].id,
    sessionId: SESSION,
    revision: asked[0].revision,
    decision: DENY,
  });
  assert.equal((await pending).permit, null, 'a denied connector write got a permit');
});

test('a stored localExecution flag cannot grant local execution in Ask first', async () => {
  const { authority, asked } = makeAuthority({
    mode: ASK_FIRST,
    extra: { settings: { localExecution: true }, localExecution: true },
  });
  const pending = authority.authorize({ action: 'run_terminal', args: { command: 'echo fixture' } });
  await tick();
  assert.equal(asked.length, 1);
  await refuse(asked[0], pending, authority);
});

test('the worker publishes the full command and working directory', () => {
  const call = SessionRunner.prototype.publicRequest;
  const command = 'echo ' + 'x'.repeat(17000);
  const request = {
    id: 'req-command',
    sessionId: SESSION,
    revision: 1,
    action: 'run_terminal',
    kind: 'local-execution',
    args: { command, cwd: 'C:\\fixture' },
  };
  const shown = call.call({ project: { name: 'fixture' } }, request);
  assert.equal(shown.execDetail.command, command);
  assert.equal(shown.execDetail.cwd, 'C:\\fixture');
  const project = call.call({}, { ...request, action: 'project_run' });
  assert.equal(project.execDetail.command, command);
});

test('the worker publishes the exact JavaScript expression', () => {
  const expression = 'document.title + "' + 'y'.repeat(17000) + '"';
  const shown = SessionRunner.prototype.publicRequest.call({}, {
    id: 'req-js',
    sessionId: SESSION,
    revision: 1,
    action: 'run_javascript',
    kind: 'local-execution',
    args: { expression },
  });
  assert.equal(shown.execDetail.expression, expression);
});

test('the worker publishes the write target and content size, but not the content', () => {
  const shown = SessionRunner.prototype.publicRequest.call({}, {
    id: 'req-write',
    sessionId: SESSION,
    revision: 1,
    action: 'project_write',
    kind: 'local-execution',
    args: { path: 'notes/secret.md', text: 'a'.repeat(4321), expected_hash: 'hash-fixture' },
  });
  assert.equal(shown.execDetail.path, 'notes/secret.md');
  assert.equal(shown.execDetail.size, 4321);
  assert.equal('text' in shown, false);
  assert.equal('expected_hash' in shown, false);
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

function cardFor(request) {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  const t = (key, vars) => (vars ? `${key}:${Object.values(vars).join('|')}` : key);
  const ui = createPermissionUi({
    container,
    t,
    getSessionId: () => SESSION,
    getConnection: () => ({ name: 'port-local' }),
    getRevision: () => 1,
    send: () => true,
  });
  assert.equal(ui.apply({ type: 'access-request', request: { id: 'req', sessionId: SESSION, revision: 1, ...request } }), true);
  return container.all();
}

/** The rows of the detail block of a card. */
function detailRows(nodes) {
  const detail = nodes.find((node) => node.className === 'permission-exec-detail');
  assert.ok(detail, 'the card has a local-execution detail block');
  const rows = detail.all().filter((node) => node !== detail);
  return {
    detail,
    legend: rows.find((node) => node.className === 'permission-exec-legend'),
    fields: rows.filter((node) => node.className === 'permission-exec-field'),
    headings: rows.filter((node) => node.className === 'permission-exec-heading'),
    body: rows.find((node) => node.className === 'permission-exec-body'),
    lines: rows.filter((node) => node.className === 'permission-exec-line'),
  };
}

/** The text of a row, without its gutter. */
function rowText(row) {
  const text = row.children.find((child) => child.className === 'permission-exec-text');
  return text ? text.textContent : '';
}

/** The label of a field row. */
function labelText(row) {
  const label = row.children.find((child) => child.className === 'permission-exec-label');
  return label ? label.textContent : '';
}

/** Whether the node is inside the other one. */
function inside(node, ancestor) {
  for (let current = node?.parentNode; current; current = current.parentNode) {
    if (current === ancestor) return true;
  }
  return false;
}

/** The rules of the stylesheet that name one of the exec classes. */
function execRules(css) {
  const rules = [];
  for (const match of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    if (!selector.includes('.permission-exec-')) continue;
    rules.push({ selector: selector.split('\n').pop().trim(), body: match[2] });
  }
  return rules;
}

test('the card shows a long command in full, without cutting it off', () => {
  const command = 'Write-Output "' + 'z'.repeat(17000) + '"';
  const rows = detailRows(cardFor({
    action: 'run_terminal',
    kind: 'local-execution',
    execDetail: { command, cwd: 'C:\\fixture' },
  }));
  assert.equal(rows.lines.length, 1, 'the command is one row');
  assert.equal(rowText(rows.lines[0]), command, 'the whole command is shown');
  assert.equal(rows.fields.length, 1, 'the working directory is a field of its own');
  assert.equal(rowText(rows.fields[0]), 'C:\\fixture', 'the working directory is shown');
});

test('the card names the expression, write target and content size', () => {
  const expression = detailRows(cardFor({
    action: 'run_javascript',
    kind: 'local-execution',
    execDetail: { expression: 'document.title' },
  }));
  assert.deepEqual(expression.headings.map((node) => node.textContent), ['access.approval.exec.expression']);
  assert.deepEqual(expression.lines.map(rowText), ['document.title']);

  const write = detailRows(cardFor({
    action: 'project_write',
    kind: 'local-execution',
    execDetail: { path: 'notes/secret.md', size: 4321 },
  }));
  assert.deepEqual(write.fields.map(labelText), ['access.approval.exec.target', 'access.approval.exec.size']);
  assert.deepEqual(write.fields.map(rowText), ['notes/secret.md', '4321']);
});

test('the label of a field holds no word of the worker', () => {
  const rows = detailRows(cardFor({
    action: 'project_write',
    kind: 'local-execution',
    execDetail: { path: 'notes/secret.md', size: 4321 },
  }));
  for (const field of rows.fields) {
    assert.ok(!labelText(field).includes('notes/secret.md'), 'the label of a field holds no path of the worker');
    assert.ok(!labelText(field).includes('4321'), 'nor the size of the text');
  }
  assert.equal(labelText(rows.fields[0]), 'access.approval.exec.target');
  assert.equal(rowText(rows.fields[0]), 'notes/secret.md');
});

test('both languages name every local-execution detail', () => {
  const keys = [
    'access.approval.exec.escaped',
    'access.approval.exec.command',
    'access.approval.exec.workingDirectory',
    'access.approval.exec.expression',
    'access.approval.exec.target',
    'access.approval.exec.size',
  ];
  for (const language of ['ar', 'en']) {
    for (const key of keys) {
      assert.ok(MESSAGES[language]?.[key], `${language} is missing ${key}`);
    }
  }
});

test('the card writes out characters that hide or reorder text, and names a default folder', () => {
  // U+202E reverses what follows on screen; U+200B does not show at all.
  const command = 'Write-Output safe\u202E\u200Bevil';
  const rows = detailRows(cardFor({ action: 'run_terminal', kind: 'local-execution', execDetail: { command } }));
  const text = rowText(rows.lines[0]);
  assert.ok(!text.includes('\u202E') && !text.includes('\u200B'));
  assert.ok(text.includes('safe\\u{202E}\\u{200B}evil'), 'each hidden character is written as its code');
  assert.equal(labelText(rows.fields[0]), 'access.approval.exec.defaultDirectory', 'a missing folder is named as the default');
});

test('a command that types an escape does not look like one that holds the character', () => {
  const shown = (command) => {
    const rows = detailRows(cardFor({ action: 'run_terminal', kind: 'local-execution', execDetail: { command, cwd: 'C:\\work' } }));
    return { text: rowText(rows.lines[0]), legend: Boolean(rows.legend), folder: rowText(rows.fields[0]) };
  };
  const typed = shown('echo \\u{202E}');
  const hidden = shown('echo \u202E');
  const slashThenHidden = shown('echo \\\u202E');
  assert.notEqual(typed.text, hidden.text);
  assert.notEqual(typed.text, slashThenHidden.text);
  assert.ok(hidden.text.includes('echo \\u{202E}'));
  assert.ok(typed.text.includes('echo \\\\u{202E}'));
  assert.ok(shown('dir C:\\Users').text.includes('dir C:\\Users'), 'an ordinary path keeps single backslashes');
  assert.equal(typed.legend, true, 'the card says when backslashes are doubled');
  assert.equal(shown('dir C:\\Users').legend, false, 'and only then');
});

test('the escape decision covers the whole card, and a line break in a path cannot pass for typed text', () => {
  const shown = (execDetail) => {
    const rows = detailRows(cardFor({ action: 'run_terminal', kind: 'local-execution', execDetail }));
    return { legend: Boolean(rows.legend), folder: rowText(rows.fields[0]) };
  };
  // Only the command holds a hidden character; the folder's backslash is doubled too.
  const mixed = shown({ command: 'echo \u200B', cwd: 'C:\\work' });
  assert.equal(mixed.legend, true);
  assert.equal(mixed.folder, 'C:\\\\work', 'every field follows the note at the top');
  // A real line break and a typed backslash-n in a folder must not look the same.
  const broken = shown({ command: 'dir', cwd: 'C:\\a\nb' });
  const typed = shown({ command: 'dir', cwd: 'C:\\a\\nb' });
  assert.notEqual(broken.folder, typed.folder);
  assert.equal(broken.folder, 'C:\\\\a\\nb');
  assert.equal(typed.folder, 'C:\\a\\nb');
  assert.equal(typed.legend, false);
});

test('a line inside a command cannot pass for the card\'s working-directory label', () => {
  const command = 'del *\naccess.approval.exec.workingDirectory:C:\\safe';
  const rows = detailRows(cardFor({
    action: 'run_terminal',
    kind: 'local-execution',
    execDetail: { command, cwd: 'C:\\real\nTarget file: x' },
  }));
  // The command's own line is a line of the body, never a field of the card.
  assert.equal(rows.fields.length, 1, 'the card has one field: the working directory');
  assert.deepEqual(rows.lines.map(rowText), ['del *', 'access.approval.exec.workingDirectory:C:\\\\safe']);
  // The real folder is the value of that field, with the line break written out.
  assert.equal(labelText(rows.fields[0]), 'access.approval.exec.workingDirectory');
  assert.equal(rowText(rows.fields[0]), 'C:\\\\real\\nTarget file: x');
});

test('a line separator that no split sees is written out, and the card says so', () => {
  // U+2028 and U+2029 break the line on screen, but no split on "\n" sees them.
  const rows = detailRows(cardFor({
    action: 'run_terminal',
    kind: 'local-execution',
    execDetail: { command: 'echo a\u2028b\u2029c' },
  }));
  assert.equal(rows.lines.length, 1, 'the separators are not lines of the card');
  assert.ok(rowText(rows.lines[0]).includes('\\u{2028}'), 'the line separator is written as its code');
  assert.ok(rowText(rows.lines[0]).includes('\\u{2029}'), 'the paragraph separator is written as its code');
  assert.ok(rows.legend, 'the card says that it writes characters out');
});

test('the note and the fields sit outside the box that scrolls', () => {
  const rows = detailRows(cardFor({
    action: 'run_terminal',
    kind: 'local-execution',
    execDetail: { command: 'echo \u200B', cwd: 'C:\\work' },
  }));
  assert.ok(rows.legend, 'the card has a note');
  assert.ok(rows.body, 'the body of the command is a box of its own');
  assert.equal(inside(rows.legend, rows.body), false, 'the note is not inside the scrolling box');
  assert.equal(inside(rows.fields[0], rows.body), false, 'the fields are not inside the scrolling box');
  assert.equal(inside(rows.lines[0], rows.body), true, 'the lines of the command are inside it');
});

test('the detail block scrolls down only, and never sideways', () => {
  const rules = execRules(workspaceCss);
  assert.ok(rules.length > 0, 'the detail block has styles of its own');
  for (const rule of rules) {
    assert.doesNotMatch(rule.body, /overflow-x\s*:\s*(auto|scroll)/, `no sideways scrolling in ${rule.selector}`);
  }
  const scrollers = rules.filter((rule) => /overflow-y\s*:\s*auto/.test(rule.body)).map((rule) => rule.selector);
  assert.deepEqual(scrollers, ['.permission-exec-body'], 'only the body of the command scrolls');
});

test('a very long line is one row, and it is shown in full', () => {
  const command = 'x'.repeat(17000);
  const rows = detailRows(cardFor({ action: 'run_terminal', kind: 'local-execution', execDetail: { command } }));
  assert.equal(rows.lines.length, 1, 'the long line is one row: it wraps, it is not cut');
  assert.equal(rowText(rows.lines[0]).length, 17000, 'the whole line is there');
});

test('a card without a local action shows no detail block', () => {
  const nodes = cardFor({ action: 'click', kind: 'interact' });
  const detail = nodes.find((node) => node.className === 'permission-exec-detail');
  assert.ok(detail, 'the card still has the block');
  assert.equal(detail.hidden, true, 'and it is hidden');
  assert.equal(detail.children.length, 0, 'and it holds nothing');
  // The block is a grid, and a grid does not take the hidden attribute on its own.
  assert.match(workspaceCss, /\.permission-exec-detail\[hidden\]\s*\{\s*display:\s*none/);
});

test('the rows of the card are built without a DOM', () => {
  const t = (key) => key;
  assert.deepEqual(buildExecRows(null, t), [], 'no detail, no rows');
  assert.deepEqual(buildExecRows({}, t), [], 'an empty detail, no rows');

  const plain = buildExecRows({ command: 'dir C:\\Users' }, t);
  assert.equal(plain.some((row) => row.kind === 'legend'), false, 'an ordinary command needs no note');
  assert.equal(plain.find((row) => row.kind === 'line').text, 'dir C:\\Users', 'an ordinary path keeps single backslashes');

  const escaped = buildExecRows({ command: 'echo \u202E' }, t);
  assert.equal(escaped[0].kind, 'legend', 'the note comes first');
  assert.equal(escaped[0].text, 'access.approval.exec.escaped');
  assert.equal(escaped.find((row) => row.kind === 'line').text, 'echo \\u{202E}');

  const broken = buildExecRows({ command: 'dir', cwd: 'C:\\a\nb' }, t);
  assert.equal(broken[0].kind, 'legend', 'a line break in the folder turns the note on');
  assert.equal(broken.find((row) => row.kind === 'field').text, 'C:\\\\a\\nb', 'the line break is written out');
});

test('the note and the labels come from the translator, in both languages', () => {
  const asked = [];
  const t = (key) => { asked.push(key); return key; };
  buildExecRows({ command: 'echo \u200B', cwd: 'C:\\work', path: 'notes/a.md', size: 12 }, t);
  for (const key of [
    'access.approval.exec.escaped',
    'access.approval.exec.workingDirectory',
    'access.approval.exec.target',
    'access.approval.exec.size',
    'access.approval.exec.command',
  ]) {
    assert.ok(asked.includes(key), `the translator was not asked for ${key}`);
  }
  // The note says how a line break inside a path is shown, in both languages.
  for (const language of ['ar', 'en']) {
    const note = MESSAGES[language]['access.approval.exec.escaped'];
    assert.ok(note.includes('\\n'), `${language} does not say how a line break is shown`);
    assert.ok(note.includes('\\u{'), `${language} does not say how a hidden character is shown`);
  }
});

test('approval cards show origin and path, mask credentials, query values and token segments, and never fall back to current origin on navigation', async () => {
  const call = SessionRunner.prototype.publicRequest;

  // Navigation shows origin + path, masks credentials, query values and high-entropy token segments.
  const navShown = call.call({}, {
    id: 'req-nav-token',
    sessionId: SESSION,
    revision: 1,
    action: 'navigate',
    kind: 'interact',
    args: {
      url: 'https://alice:hunter2@app.example.com/reset/550e8400-e29b-41d4-a716-446655440000/a9f4c2e8b1d073654120fedcba987654/confirm?token=secret-jwt&next=/home#frag',
    },
    target: { url: 'https://current-origin.example.org/dashboard' },
  });
  assert.equal(navShown.origin, 'https://•••@app.example.com/reset/•••/•••/confirm?token=•••&next=•••');
  assert.ok(!navShown.origin.includes('alice'));
  assert.ok(!navShown.origin.includes('hunter2'));
  assert.ok(!navShown.origin.includes('secret-jwt'));
  assert.ok(!navShown.origin.includes('550e8400'));
  assert.ok(!navShown.origin.includes('a9f4c2e8b1d073654120fedcba987654'));

  // Never fall back to current tab origin when a navigation destination is invalid or non-http(s).
  const invalidNavShown = call.call({}, {
    id: 'req-nav-bad',
    sessionId: SESSION,
    revision: 1,
    action: 'navigate',
    kind: 'interact',
    args: { url: 'javascript:alert(1)' },
    target: { url: 'https://current-origin.example.org/dashboard' },
  });
  assert.equal(invalidNavShown.origin, null);

  const openTabBadShown = call.call({}, {
    id: 'req-open-bad',
    sessionId: SESSION,
    revision: 1,
    action: 'open_tab',
    kind: 'interact',
    args: { url: 'not a valid url' },
    target: { url: 'https://current-origin.example.org/dashboard' },
  });
  assert.equal(openTabBadShown.origin, null);

  // Underlying approval in AccessAuthority stays bound to the exact unmasked destination URL.
  const { authority, asked } = makeAuthority();
  const unmaskedUrl = 'https://app.example.com/reset/550e8400-e29b-41d4-a716-446655440000?token=secret-1';
  const pending = authority.authorize({
    action: 'navigate',
    args: { url: unmaskedUrl },
    tabId: 1,
  });
  await tick();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].args.url, unmaskedUrl);
  authority.respondApproval({
    id: asked[0].id,
    sessionId: SESSION,
    revision: asked[0].revision,
    decision: 'allow',
  });
  const { permit } = await pending;
  assert.ok(permit);
  assert.equal(authority.grantValid(permit, { action: 'navigate', args: { url: unmaskedUrl }, tabId: 1 }), true);
  assert.equal(authority.grantValid(permit, { action: 'navigate', args: { url: 'https://app.example.com/reset/•••?token=•••' }, tabId: 1 }), false);
});

test('approval cards show typed text for ordinary fields and mask secret fields', () => {
  const call = SessionRunner.prototype.publicRequest;

  const plainType = call.call({}, {
    id: 'req-type-plain',
    sessionId: SESSION,
    revision: 1,
    action: 'type_text',
    kind: 'interact',
    args: { index: 1, text: 'hello world' },
    target: { url: 'https://example.com/search', element: { label: 'Search', secret: false } },
  });
  assert.equal(plainType.origin, 'https://example.com/search');
  assert.deepEqual(plainType.execDetail, { text: 'hello world' });
  const plainRows = detailRows(cardFor(plainType));
  assert.deepEqual(plainRows.headings.map((node) => node.textContent), ['access.approval.exec.text']);
  assert.deepEqual(plainRows.lines.map(rowText), ['hello world']);
  const gutter = plainRows.lines[0].children.find((child) => child.className === 'permission-exec-gutter');
  assert.equal(gutter.textContent, '│', 'the line is marked as a line of the body');
  assert.equal(gutter.getAttribute('aria-hidden'), 'true', 'and the mark is not read out');

  const secretType = call.call({}, {
    id: 'req-type-secret',
    sessionId: SESSION,
    revision: 1,
    action: 'type_text',
    kind: 'interact',
    args: { index: 2, text: 'super-secret-password-123' },
    target: { url: 'https://example.com/login', element: { label: 'Password', secret: true } },
  });
  assert.deepEqual(secretType.execDetail, { text: '••••••••', secret: true });
  assert.ok(!JSON.stringify(secretType).includes('super-secret-password-123'));
  const secretRows = detailRows(cardFor(secretType));
  assert.deepEqual(secretRows.headings.map((node) => node.textContent), ['access.approval.exec.secretText']);
  assert.equal(secretRows.lines.length, 0, 'a secret field shows no text of its own');
  assert.ok(!secretRows.detail.textContent.includes('super-secret-password-123'));
});

test('a body of a very large number of lines is built without passing every line as an argument', () => {
  const lines = 400000;
  const rows = buildExecRows({ command: 'x\n'.repeat(lines - 1) + 'x' }, (key) => key);
  assert.equal(rows.filter((row) => row.kind === 'line').length, lines);
});

test('a repaint keeps the place the user scrolled to in a long command', () => {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  const t = (key) => key;
  const ui = createPermissionUi({
    container, t, getSessionId: () => SESSION, getConnection: () => ({ name: 'port-local' }), getRevision: () => 1, send: () => true,
  });
  ui.apply({ type: 'access-request', request: { id: 'req', sessionId: SESSION, revision: 1, action: 'run_terminal', kind: 'local-execution', execDetail: { command: 'a\nb\nc' } } });
  const bodyOf = () => container.all().find((node) => node.className === 'permission-exec-body');
  bodyOf().scrollTop = 123;
  ui.updateLanguage((key) => key);
  assert.equal(bodyOf().scrollTop, 123, 'the scroll position survives the repaint');
});
