import { beforeEach, test } from 'node:test';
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
      get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in local).map((k) => [k, structuredClone(local[k])])),
      set: async (obj) => Object.assign(local, structuredClone(obj)),
      remove: async (key) => { delete local[key]; },
    },
  },
};

const {
  CONNECTORS_KEY,
  addConnector,
  readConnectors,
  removeConnector,
  setConnectorEnabled,
  updateConnector,
} = await import('../src/connectors/store.js');
const { DEFAULT_SETTINGS, loadSettings, saveSettings } = await import('../src/lib/settings.js');

// A second copy of the store, the way a second panel has its own copy: the
// two of them share the storage but not the queue in the module.
const otherPanel = await import('../src/connectors/store.js?panel=other');

/** A connector to add. */
const draft = (over = {}) => ({
  name: 'GitHub',
  kind: 'remote',
  remote: { url: 'https://api.example.com/mcp' },
  ...over,
});

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});

test('the list lives in its own key and every write moves the revision on', async () => {
  const first = await addConnector(draft());
  const second = await addConnector(draft({ name: 'Notion', remote: { url: 'https://api.notion.test/mcp' } }));

  assert.equal(local[CONNECTORS_KEY].version, 1);
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 2);
  const read = await readConnectors();
  assert.equal(read.revision, 2);
  assert.deepEqual(read.items.map((item) => item.name), ['GitHub', 'Notion']);
});

test('a name another connector has is refused', async () => {
  await addConnector(draft());

  await assert.rejects(
    addConnector(draft({ name: 'github' })),
    (error) => error.code === 'duplicate-name',
  );
  await assert.rejects(
    addConnector(draft({ name: '  GITHUB  ' })),
    (error) => error.code === 'duplicate-name',
  );
  assert.equal((await readConnectors()).items.length, 1);
});

test('a rename to a name another connector has is refused', async () => {
  await addConnector(draft());
  const second = await addConnector(draft({ name: 'Notion', remote: { url: 'https://api.notion.test/mcp' } }));

  await assert.rejects(
    updateConnector(second.item.id, { name: 'github' }, { revision: second.revision }),
    (error) => error.code === 'duplicate-name',
  );
  // Its own name in another case is still its own name.
  const renamed = await updateConnector(second.item.id, { name: 'notion' }, { revision: second.revision });
  assert.equal(renamed.item.name, 'notion');
  const read = await readConnectors();
  assert.deepEqual(read.items.map((item) => item.name), ['GitHub', 'notion']);
});

test('the id and the slug of a removed connector are never used again', async () => {
  const added = await addConnector(draft());
  const removed = await removeConnector(added.item.id, { revision: added.revision });

  assert.equal(removed.revision, 2);
  await assert.rejects(
    addConnector(draft({ name: 'Other', id: added.item.id })),
    (error) => error.code === 'id-used',
  );
  await assert.rejects(
    addConnector(draft({ name: 'Other', slug: added.item.slug })),
    (error) => error.code === 'slug-used',
  );
  const again = await addConnector(draft());
  assert.notEqual(again.item.id, added.item.id);
  assert.notEqual(again.item.slug, added.item.slug);
});

test('a rename keeps the slug and the names of the tools', async () => {
  const added = await addConnector(draft());
  const withTools = await updateConnector(added.item.id, {
    toolPrefs: { list_repos: { enabled: true, access: 'read' } },
  }, { revision: added.revision });
  const renamed = await updateConnector(added.item.id, { name: 'GitHub Enterprise' }, { revision: withTools.revision });

  assert.equal(renamed.item.slug, added.item.slug);
  assert.equal(renamed.item.toolPrefs.list_repos.alias, `mcp__${added.item.slug}__list_repos`);
  assert.equal(renamed.item.toolPrefs.list_repos.enabled, true);
  const read = await readConnectors();
  assert.equal(read.items[0].slug, added.item.slug);
  assert.equal(read.items[0].toolPrefs.list_repos.alias, `mcp__${added.item.slug}__list_repos`);
});

test('an old revision cannot undo a removal', async () => {
  const added = await addConnector(draft());
  const read = await readConnectors();
  // Another panel removes the connector.
  await otherPanel.removeConnector(added.item.id, { revision: read.revision });

  await assert.rejects(
    setConnectorEnabled(added.item.id, true, { revision: read.revision }),
    (error) => error.code === 'conflict',
  );
  await assert.rejects(
    updateConnector(added.item.id, { name: 'Back again' }, { revision: read.revision }),
    (error) => error.code === 'conflict',
  );
  const after = await readConnectors();
  assert.equal(after.items.length, 0);
  assert.equal(after.revision, read.revision + 1);
});

test('an old revision cannot undo a switch', async () => {
  const added = await addConnector(draft());
  const read = await readConnectors();
  // Another panel switches the connector on.
  await otherPanel.setConnectorEnabled(added.item.id, true, { revision: read.revision });

  await assert.rejects(
    setConnectorEnabled(added.item.id, false, { revision: read.revision }),
    (error) => error.code === 'conflict',
  );
  const after = await readConnectors();
  assert.equal(after.items[0].enabled, true);
  assert.equal(after.revision, read.revision + 1);
});

test('a change without a revision is refused', async () => {
  const added = await addConnector(draft());

  await assert.rejects(
    setConnectorEnabled(added.item.id, true),
    (error) => error.code === 'conflict',
  );
  await assert.rejects(
    removeConnector(added.item.id),
    (error) => error.code === 'conflict',
  );
  assert.equal((await readConnectors()).items[0].enabled, false);
});

test('a connector that is gone cannot be changed', async () => {
  const added = await addConnector(draft());
  const removed = await removeConnector(added.item.id, { revision: added.revision });

  await assert.rejects(
    updateConnector(added.item.id, { name: 'Back again' }, { revision: removed.revision }),
    (error) => error.code === 'not-found',
  );
});

test('a change that leaves the connector incomplete is refused', async () => {
  const added = await addConnector(draft());

  await assert.rejects(
    updateConnector(added.item.id, { remote: { url: 'not an address' } }, { revision: added.revision }),
    (error) => error.code === 'invalid',
  );
  await assert.rejects(
    updateConnector(added.item.id, { local: { command: 'npx' } }, { revision: added.revision }),
    (error) => error.code === 'invalid',
  );
  await assert.rejects(
    updateConnector(added.item.id, { kind: 'local' }, { revision: added.revision }),
    (error) => error.code === 'invalid',
  );
  const read = await readConnectors();
  assert.equal(read.items[0].remote.url, 'https://api.example.com/mcp');
  assert.equal(read.items[0].kind, 'remote');
});

test('a settings save leaves the connector key alone', async () => {
  const added = await addConnector(draft());
  const before = structuredClone(local[CONNECTORS_KEY]);

  await saveSettings({ ...DEFAULT_SETTINGS, provider: 'chatgpt' });

  assert.deepEqual(local[CONNECTORS_KEY], before);
  assert.equal(local[CONNECTORS_KEY].revision, added.revision);
  assert.equal(local.settings.provider, 'chatgpt');
});

test('settings of an older version load unchanged', async () => {
  local.settings = { provider: 'claude', chatgpt: { model: 'gpt-5' }, keys: { openrouter: 'or-key' } };

  const loaded = await loadSettings();

  assert.equal(loaded.provider, 'claude');
  assert.equal(loaded.chatgpt.model, 'gpt-5');
  assert.equal(loaded.keys.openrouter, 'or-key');
  assert.equal(local[CONNECTORS_KEY], undefined, 'the connector key was not created');
});

test('the store build reads a local connector as inert', async () => {
  const { packageEntries } = await import('../scripts/package.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-connectors-'));
  try {
    for (const { name, data } of packageEntries()) {
      fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), data);
    }
    local[CONNECTORS_KEY] = {
      revision: 1,
      version: 1,
      items: [{
        id: 'c_1a2b3c4d5e6f',
        name: 'Files',
        kind: 'local',
        enabled: true,
        local: { preset: 'filesystem', command: 'npx', args: ['-y', 'server'], cwd: '', envNames: ['TOKEN'] },
      }],
    };

    const store = await import(pathToFileURL(path.join(dir, 'src/connectors/store.js')).href);
    const read = await store.readConnectors();

    assert.equal(read.items.length, 1);
    assert.equal(read.items[0].name, 'Files');
    assert.equal(read.items[0].kind, 'local');
    assert.equal(read.items[0].enabled, false, 'a local connector is not on in the store build');
    assert.equal(read.items[0].local.command, '', 'the store build keeps no command');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the private build keeps a local connector whole', async () => {
  const added = await addConnector({
    name: 'Files',
    kind: 'local',
    local: { preset: 'filesystem', command: 'npx', args: ['-y', 'server'], cwd: 'C:/work', envNames: ['TOKEN'] },
  });

  assert.equal(added.item.local.command, 'npx');
  const read = await readConnectors();
  assert.equal(read.items[0].local.command, 'npx');
  assert.equal(read.items[0].enabled, false);
});
