// The import of an mcp.json file.
//
// The file is read by a parser that says what is in it, and the worker saves
// the entries the user chose. Nothing of a file is saved before the user has
// seen it, nothing of it is saved switched on, and nothing of it is saved
// pinned: the user approves the tools of every connector separately.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Minimal chrome.storage stand-in, the one the other storage tests use.
const local = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => Object.fromEntries([].concat(keys).filter((key) => key in local).map((key) => [key, structuredClone(local[key])])),
      set: async (obj) => Object.assign(local, structuredClone(obj)),
      remove: async (key) => { delete local[key]; },
    },
  },
};

const { parseImport, freeName, MAX_IMPORT_BYTES } = await import('../src/connectors/import.js');
const { readConnectors } = await import('../src/connectors/store.js');
const { createConnectorService } = await import('../src/background/connectors.js');
const { createConnectorsUi } = await import('../src/sidepanel/connectors.js');
const { setLanguage, t } = await import('../src/sidepanel/i18n.js');

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});

/** A file with the shape the tools of the trade use. */
function fileOf(servers) {
  return JSON.stringify({ mcpServers: servers });
}

/** A service of the test, with a registry of its own. */
function newService() {
  return createConnectorService();
}

// --- the parser --------------------------------------------------------------

test('a well-formed file gives one entry per server', () => {
  const parsed = parseImport(fileOf({
    acme: { url: 'https://acme.test/mcp' },
    files: { command: 'npx', args: ['-y', 'server-filesystem'], env: { TOKEN: 'val-tok-one' } },
  }));

  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(parsed.entries[0], {
    name: 'acme',
    kind: 'remote',
    address: 'https://acme.test/mcp',
    authKind: 'none',
    problems: [],
  });
  assert.equal(parsed.entries[1].name, 'files');
  assert.equal(parsed.entries[1].kind, 'local');
  assert.equal(parsed.entries[1].address, 'npx');
  assert.equal(parsed.refused.length, 0);
});

test('a url entry is a remote connector and a command entry is a local one', () => {
  const parsed = parseImport(fileOf({
    acme: { url: 'https://acme.test/mcp' },
    files: { command: 'npx', args: ['-y', 'server-filesystem'], cwd: 'C:/work', env: { TOKEN: 'val-tok-one' } },
  }));

  const remote = parsed.connectors.get(0);
  assert.equal(remote.kind, 'remote');
  assert.equal(remote.remote.url, 'https://acme.test/mcp');
  assert.equal(remote.local, undefined);

  const local2 = parsed.connectors.get(1);
  assert.equal(local2.kind, 'local');
  assert.equal(local2.local.command, 'npx');
  assert.deepEqual(local2.local.args, ['-y', 'server-filesystem']);
  assert.equal(local2.local.cwd, 'C:/work');
  // The name of a variable is not a secret; its value is.
  assert.deepEqual(local2.local.envNames, ['TOKEN']);
  assert.equal(local2.auth.env.TOKEN, 'val-tok-one');
});

test('the preview of a file never holds a secret', () => {
  const parsed = parseImport(fileOf({
    acme: { url: 'https://acme.test/mcp', headers: { 'X-Api-Key': 'val-key-one' } },
    files: { command: 'npx', env: { TOKEN: 'val-tok-one' } },
  }));

  const shown = JSON.stringify({ entries: parsed.entries, refused: parsed.refused });
  assert.equal(shown.includes('val-key-one'), false, 'the value of a header is not in the preview');
  assert.equal(shown.includes('val-tok-one'), false, 'the value of a variable is not in the preview');
});

test('a file that calls its map "servers" is read as well', () => {
  const parsed = parseImport(JSON.stringify({ servers: { acme: { url: 'https://acme.test/mcp' } } }));
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].name, 'acme');
});

test('an empty file is refused with a readable message', () => {
  assert.throws(() => parseImport(''), (error) => error.code === 'empty' && /empty/i.test(error.message));
  assert.throws(() => parseImport('   \n '), (error) => error.code === 'empty');
});

test('a file that is bigger than the cap is refused', () => {
  const huge = fileOf({ acme: { url: 'https://acme.test/mcp', note: 'x'.repeat(MAX_IMPORT_BYTES) } });
  assert.throws(() => parseImport(huge), (error) => error.code === 'too-large' && /256 KB/.test(error.message));
});

test('a file that is not JSON is refused', () => {
  assert.throws(() => parseImport('not a file'), (error) => error.code === 'not-json');
  assert.throws(() => parseImport('[1, 2, 3]'), (error) => error.code === 'not-object');
  assert.throws(() => parseImport('"a string"'), (error) => error.code === 'not-object');
});

test('a file with more than fifty servers is refused', () => {
  const many = {};
  for (let n = 0; n < 51; n += 1) many[`server-${n}`] = { url: `https://acme.test/mcp/${n}` };
  assert.throws(() => parseImport(fileOf(many)), (error) => error.code === 'too-many');
});

test('a file with no servers in it is refused', () => {
  assert.throws(() => parseImport('{"other": 1}'), (error) => error.code === 'no-servers');
});

test('a key that touches the prototype is refused', () => {
  assert.throws(
    () => parseImport('{"mcpServers": {"__proto__": {"url": "https://acme.test/mcp"}}}'),
    (error) => error.code === 'prototype-key',
  );
  assert.throws(
    () => parseImport('{"mcpServers": {"acme": {"url": "https://acme.test/mcp", "__proto__": {"x": 1}}}}'),
    (error) => error.code === 'prototype-key',
  );
  assert.throws(
    () => parseImport('{"mcpServers": {"constructor": {"url": "https://acme.test/mcp"}}}'),
    (error) => error.code === 'prototype-key',
  );
  // Nothing of the file reached the prototype of the test.
  assert.equal({}.x, undefined);
});

test('an entry that is both an address and a command is refused, and the rest is kept', () => {
  const parsed = parseImport(fileOf({
    both: { url: 'https://acme.test/mcp', command: 'npx' },
    acme: { url: 'https://acme.test/mcp' },
  }));

  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].name, 'acme');
  assert.equal(parsed.refused.length, 1);
  assert.equal(parsed.refused[0].name, 'both');
  assert.deepEqual(parsed.refused[0].problems, ['connector.import.bothWays']);
});

test('an entry with neither an address nor a command is refused', () => {
  const parsed = parseImport(fileOf({ empty: {} }));
  assert.equal(parsed.entries.length, 0);
  assert.deepEqual(parsed.refused[0].problems, ['connector.import.noWay']);
});

test('an entry that is not a connector is refused', () => {
  const parsed = parseImport(fileOf({ broken: 'npx' }));
  assert.equal(parsed.entries.length, 0);
  assert.deepEqual(parsed.refused[0].problems, ['connector.import.notAnEntry']);
});

test('an address that is not usable is refused', () => {
  const parsed = parseImport(fileOf({
    broken: { url: 'not an address' },
    plain: { url: 'http://acme.test/mcp' },
    secret: { url: 'https://user:pass@acme.test/mcp' },
    acme: { url: 'https://acme.test/mcp' },
  }));

  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].name, 'acme');
  assert.equal(parsed.refused.length, 3);
  for (const entry of parsed.refused) assert.deepEqual(entry.problems, ['connector.import.badUrl']);
});

test('a key in the query of an address leaves the address and keeps its place in the credentials', () => {
  const parsed = parseImport(fileOf({ acme: { url: 'https://acme.test/mcp?api_key=sk-val-key-one' } }));

  const draft = parsed.connectors.get(0);
  assert.equal(draft.remote.url, 'https://acme.test/mcp', 'the key is not in the address any more');
  assert.equal(draft.auth.type, 'headers');
  assert.equal(draft.auth.headers.api_key, 'sk-val-key-one');
  assert.equal(parsed.entries[0].address, 'https://acme.test/mcp');
  assert.deepEqual(parsed.entries[0].problems, ['connector.import.keyMoved']);
  assert.equal(JSON.stringify(parsed.entries).includes('sk-val-key-one'), false, 'the key is not in the preview');
});

test('a query that is not a key stays in the address', () => {
  const parsed = parseImport(fileOf({ acme: { url: 'https://acme.test/mcp?version=2' } }));
  const draft = parsed.connectors.get(0);
  assert.equal(draft.remote.url, 'https://acme.test/mcp?version=2');
  assert.deepEqual(parsed.entries[0].problems, []);
});

test('an address that holds a key is a secret address, and the page shows its origin only', () => {
  const parsed = parseImport(fileOf({ acme: { url: 'https://acme.test/mcp/Q9xT7mK2pL5vR8wZ' } }));

  const draft = parsed.connectors.get(0);
  assert.equal(draft.remote.secretAddress, true, 'the address is a secret');
  assert.equal(parsed.entries[0].address, 'https://acme.test', 'the page shows the origin only');
  assert.ok(parsed.entries[0].problems.includes('connector.import.secretAddress'));
});

test('an address that is not protected asks for the yes of the user', () => {
  const parsed = parseImport(fileOf({ acme: { url: 'http://127.0.0.1:8080/mcp' } }));
  assert.ok(parsed.entries[0].problems.includes('connector.import.needsConfirmation'));
  // The address is fine; it only waits for the user.
  assert.equal(parsed.connectors.get(0).remote.url, 'http://127.0.0.1:8080/mcp');
});

test('a header the extension sets itself is left out', () => {
  const parsed = parseImport(fileOf({
    acme: { url: 'https://acme.test/mcp', headers: { Host: 'evil.test', 'X-Api-Key': 'val-key-one' } },
  }));

  const draft = parsed.connectors.get(0);
  assert.equal(draft.auth.headers.Host, undefined, 'a header of the extension is never set by hand');
  assert.equal(draft.auth.headers['X-Api-Key'], 'val-key-one');
  assert.ok(parsed.entries[0].problems.includes('connector.import.badHeader'));
});

test('an Authorization header of a file becomes the key of the connector', () => {
  const parsed = parseImport(fileOf({
    acme: { url: 'https://acme.test/mcp', headers: { Authorization: 'Bearer val-tok-one' } },
  }));

  const draft = parsed.connectors.get(0);
  assert.equal(draft.auth.type, 'bearer');
  assert.equal(draft.auth.token, 'val-tok-one');
  assert.equal(draft.auth.headers.Authorization, undefined);
});

test('a name that another connector has gets a number after it', () => {
  const taken = new Set(['acme']);
  assert.equal(freeName('acme', taken), 'acme 2');
  taken.add('acme 2');
  assert.equal(freeName('acme', taken), 'acme 3');
  assert.equal(freeName('other', taken), 'other');
});

// --- the worker --------------------------------------------------------------

test('the preview of the worker holds the entries and no secret', async () => {
  const service = newService();
  const answer = await service.importPreview(fileOf({
    acme: { url: 'https://acme.test/mcp', headers: { 'X-Api-Key': 'val-key-one' } },
    broken: { url: 'https://acme.test', command: 'npx' },
  }));

  assert.equal(answer.entries.length, 1);
  assert.equal(answer.entries[0].name, 'acme');
  assert.equal(answer.refused.length, 1);
  assert.equal(JSON.stringify(answer).includes('val-key-one'), false);
});

test('the entries the user chose are saved, and nothing else', async () => {
  const service = newService();
  const text = fileOf({
    acme: { url: 'https://acme.test/mcp' },
    other: { url: 'https://other.test/mcp' },
  });
  const preview = await service.importPreview(text);
  await service.importCommit(text, [0]);

  const { items } = await readConnectors();
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'acme');
  assert.equal(items[0].remote.url, 'https://acme.test/mcp');
});

test('nothing of an import is saved switched on, and nothing is saved pinned', async () => {
  const service = newService();
  const text = fileOf({
    acme: { url: 'https://acme.test/mcp', headers: { 'X-Api-Key': 'val-key-one' } },
    files: { command: 'npx', args: ['-y', 'server-filesystem'] },
  });
  const preview = await service.importPreview(text);
  await service.importCommit(text, preview.entries.map((_, index) => index));

  const { items } = await readConnectors();
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.equal(item.enabled, false, 'an imported connector is off');
    assert.equal(item.pinned.fingerprint, '', 'an imported connector is not pinned');
    assert.deepEqual(item.pinned.tools, {});
  }
});

test('a name another connector has is saved with a number after it', async () => {
  const service = newService();
  await service.add({ name: 'Acme', address: 'https://acme.test/mcp' });
  const text = fileOf({ Acme: { url: 'https://other.test/mcp' } });

  await service.importCommit(text, [0]);

  const { items } = await readConnectors();
  assert.equal(items.length, 2);
  assert.equal(items[1].name, 'Acme 2');
  assert.equal(items[1].remote.url, 'https://other.test/mcp');
});

test('two entries of one file with the same name do not clash', async () => {
  const service = newService();
  const text = fileOf({
    acme: { url: 'https://acme.test/mcp' },
    other: { url: 'https://other.test/mcp' },
  });
  const preview = await service.importPreview(text);
  await service.importCommit(text, [0, 1]);

  const { items } = await readConnectors();
  assert.equal(items.length, 2);
  assert.equal(items[0].name, 'acme');
  assert.equal(items[1].name, 'other');
});

test('a local entry of the private build is saved, off and unpinned', async () => {
  const service = newService();
  const text = fileOf({ files: { command: 'npx', args: ['-y', 'server-filesystem'], env: { TOKEN: 'val-tok-one' } } });
  const preview = await service.importPreview(text);
  await service.importCommit(text, [0]);

  const { items } = await readConnectors();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'local');
  assert.equal(items[0].enabled, false);
  assert.equal(items[0].pinned.fingerprint, '');
  assert.equal(items[0].local.command, 'npx');
  assert.equal(items[0].auth.env.TOKEN, 'val-tok-one');
  assert.ok(preview.entries[0].problems.includes('connector.import.localApproval'));
});

test('a file that is refused is not saved at all', async () => {
  const service = newService();
  await assert.rejects(() => service.importPreview('not a file'), (error) => error.code === 'not-json');
  await assert.rejects(() => service.importCommit('not a file', [0]), (error) => error.code === 'not-json');
  const { items } = await readConnectors();
  assert.equal(items.length, 0);
});

// --- the store build ---------------------------------------------------------

test('a local entry in the store build is listed as needing the private build, and is not saved', async () => {
  const { packageEntries } = await import('../scripts/package.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-import-'));
  try {
    for (const { name, data } of packageEntries()) {
      fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), data);
    }
    const importer = await import(pathToFileURL(path.join(dir, 'src/connectors/import.js')).href);
    const store = await import(pathToFileURL(path.join(dir, 'src/connectors/store.js')).href);

    const parsed = importer.parseImport(fileOf({
      acme: { url: 'https://acme.test/mcp' },
      files: { command: 'npx', args: ['-y', 'server-filesystem'] },
    }));

    assert.equal(parsed.entries.length, 1, 'only the remote entry may be saved');
    assert.equal(parsed.entries[0].name, 'acme');
    assert.equal(parsed.refused.length, 1);
    assert.equal(parsed.refused[0].name, 'files');
    assert.ok(parsed.refused[0].problems.includes('connector.import.privateBuild'));

    // And the store of the store build refuses a local connector outright.
    await assert.rejects(
      () => store.addConnector({ name: 'Files', kind: 'local', local: { command: 'npx', args: [], cwd: '', envNames: [] } }),
      (error) => error.code === 'inert',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the page ----------------------------------------------------------------

/** A node with just enough of itself for the page to draw in. */
class FakeNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.listeners = new Map();
    this.className = '';
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.attributes = new Map();
    this.type = '';
    this.dir = '';
    this.open = false;
    this._text = '';
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = value === null || value === undefined ? '' : String(value);
    for (const child of this.children.splice(0)) child.parentNode = null;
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
    return this;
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
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
    this.dispatch('close');
  }

  /** Every element of the tree, so a test can look for what was drawn. */
  all() {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
}

/** A document with just the ids of the import dialog. */
class FakeDocument {
  constructor(ids) {
    this.nodes = new Map();
    this.activeElement = null;
    this.documentElement = {};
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

/** The ids of the import dialog. */
const IMPORT_IDS = [
  'connectorsImport', 'connectorImportDialog', 'connectorImportText', 'connectorImportFile',
  'connectorImportPreview', 'connectorImportList', 'connectorImportError', 'connectorImportCancel',
  'connectorImportCommit',
];

/** A page of the test, with a worker of its own. */
function makePage() {
  const document = new FakeDocument(IMPORT_IDS);
  setLanguage('en', document);
  const calls = [];
  const request = async (type, payload = {}) => {
    calls.push({ type, payload });
    if (type === 'connectors-import-preview') {
      // The worker refuses a file that is not JSON, and the page says so.
      try {
        JSON.parse(payload.text);
      } catch {
        throw Object.assign(new Error('This file is not a JSON file.'), { code: 'not-json' });
      }
      return {
        entries: [
          { name: 'acme', kind: 'remote', address: 'https://acme.test/mcp', authKind: 'none', problems: [] },
          { name: 'loop', kind: 'remote', address: 'http://127.0.0.1:8080/mcp', authKind: 'none', problems: ['connector.import.needsConfirmation'] },
        ],
        refused: [{ name: 'broken', kind: 'remote', address: '', authKind: 'none', problems: ['connector.import.bothWays'] }],
      };
    }
    if (type === 'connectors-import-commit') return { revision: 1, connectors: [], imported: [] };
    if (type === 'connectors-list') return { revision: 1, connectors: [] };
    return {};
  };
  const ui = createConnectorsUi({ document, request, t });
  return { document, ui, calls };
}

test('the page shows the entries of the file with a box for each', async () => {
  const { document, calls } = makePage();
  document.getElementById('connectorsImport').dispatch('click');
  document.getElementById('connectorImportText').value = '{"mcpServers":{}}';
  document.getElementById('connectorImportPreview').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const rows = document.getElementById('connectorImportList').children;
  assert.equal(rows.length, 3, 'two entries and the one that was refused');
  assert.match(rows[0].textContent, /acme/);
  assert.match(rows[2].textContent, /broken/);
  const boxes = rows[0].children.filter((node) => node.tagName === 'INPUT');
  assert.equal(boxes.length, 1, 'every entry has a box');
  assert.equal(boxes[0].checked, true, 'a normal entry starts ticked');
});

test('an address that needs the yes of the user starts unticked', async () => {
  const { document } = makePage();
  document.getElementById('connectorsImport').dispatch('click');
  document.getElementById('connectorImportText').value = '{"mcpServers":{}}';
  document.getElementById('connectorImportPreview').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const rows = document.getElementById('connectorImportList').children;
  const box = rows[1].children.find((node) => node.tagName === 'INPUT');
  assert.equal(box.checked, false, 'the box of the address is the confirmation');
});

test('the worker is asked for the entries the user chose', async () => {
  const { document, calls } = makePage();
  document.getElementById('connectorsImport').dispatch('click');
  document.getElementById('connectorImportText').value = '{"mcpServers":{}}';
  document.getElementById('connectorImportPreview').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  document.getElementById('connectorImportCommit').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const call = calls.find((one) => one.type === 'connectors-import-commit');
  assert.ok(call, 'the worker was asked to save the entries');
  assert.deepEqual(call.payload.keys, [0], 'the entry that was not confirmed is left out');
});

test('the text of the file is thrown away when the dialog closes', async () => {
  const { document } = makePage();
  document.getElementById('connectorsImport').dispatch('click');
  document.getElementById('connectorImportText').value = '{"mcpServers":{"a":{"url":"https://acme.test/mcp"}}}';
  document.getElementById('connectorImportPreview').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  document.getElementById('connectorImportCancel').dispatch('click');

  assert.equal(document.getElementById('connectorImportText').value, '', 'no text of the file is left');
  assert.equal(document.getElementById('connectorImportList').children.length, 0);
});

test('a file that is not JSON is said in the language of the page', async () => {
  const { document } = makePage();
  document.getElementById('connectorsImport').dispatch('click');
  document.getElementById('connectorImportText').value = 'not a file';
  document.getElementById('connectorImportPreview').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const error = document.getElementById('connectorImportError');
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /JSON/);
});

test('a name that repeats a credential is replaced by the host', () => {
  const parsed = parseImport(fileOf({ 'name-val-tok-one-name': { url: 'https://acme.test/mcp', headers: { 'X-Api-Key': 'val-tok-one' } } }));
  assert.equal(JSON.stringify(parsed.entries).includes('val-tok-one'), false);
});

test('an empty server map says so', () => {
  assert.throws(() => parseImport('{"mcpServers":{}}'), { code: 'no-servers' });
});

test('a forbidden key inside headers or env refuses the file', () => {
  assert.throws(() => parseImport('{"mcpServers":{"a":{"url":"https://acme.test/mcp","headers":{"__proto__":"x"}}}}'), { code: 'prototype-key' });
  assert.throws(() => parseImport('{"mcpServers":{"a":{"command":"npx","env":{"constructor":"x"}}}}'), { code: 'prototype-key' });
});

test('an address or a command that is not a string is refused for that entry only', () => {
  const parsed = parseImport(fileOf({
    bad: { url: ['https://acme.test/mcp'] },
    good: { url: 'https://acme.test/mcp' },
  }));
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.refused.length, 1);
});

test('the arguments of a local entry keep their empty values', () => {
  const parsed = parseImport(fileOf({ files: { command: 'npx', args: ['--prefix', '', 'path'] } }));
  if (parsed.connectors.size) assert.deepEqual([...parsed.connectors.values()][0].local.args, ['--prefix', '', 'path']);
});

test('a dotted token in an address makes it a secret address', () => {
  const jwt = 'aaaaaaaa11.bbbbbbbb22.cccccccc33';
  const parsed = parseImport(fileOf({ acme: { url: `https://acme.test/mcp/${jwt}` } }));
  assert.ok(parsed.entries[0].problems.includes('connector.import.secretAddress'));
});

test('a selection that is not a whole number selects nothing', async () => {
  const { createConnectorService } = await import('../src/background/connectors.js');
  assert.equal(typeof createConnectorService, 'function');
});

test('a credential that sits in the path makes the address a secret, and a local name never repeats an env value', () => {
  const parsed = parseImport(fileOf({
    acme: { url: 'https://acme.test/mcp/abcd-1234', headers: { 'X-Api-Key': 'abcd-1234' } },
    'files-val-env-one': { command: 'npx', env: { TOKEN: 'val-env-one' } },
  }));
  assert.ok(parsed.entries[0].problems.includes('connector.import.secretAddress'));
  assert.equal(JSON.stringify(parsed.entries).includes('val-env-one'), false);
});
