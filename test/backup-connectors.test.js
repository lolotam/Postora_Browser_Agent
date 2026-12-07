// The connectors in the two places the user keeps a copy of their setup: the
// file they download and the backup in their own Google Drive. What a
// credential-free backup leaves out, and what a restore is allowed to turn on.

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

const { exportBackup, importBackup } = await import('../src/lib/backup.js');
const {
  DRIVE_CREDENTIALS_CONSENT_KEY,
  backUpToDrive,
  backupWatches,
  isFreshSetup,
  restoreFromDrive,
} = await import('../src/lib/drive-backup.js');
const { mergeSettings } = await import('../src/lib/settings.js');
const { addConnector, readConnectors, updateConnector } = await import('../src/connectors/store.js');
const { endpointHash, prefsForTools } = await import('../src/connectors/model.js');

// A second copy of the store, the way a second panel has its own copy.
const otherPanel = await import('../src/connectors/store.js?panel=other');

const getToken = async () => 'ya29.token';
let drive; // the fake appDataFolder: { id, content } or null
let calls;

function stubDrive() {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    if (!init.method) {
      if (u.pathname === '/drive/v3/files') return Response.json({ files: drive ? [{ id: drive.id, modifiedTime: '2026-11-29T10:00:00Z' }] : [] });
      if (u.pathname === `/drive/v3/files/${drive?.id}` && u.searchParams.get('alt') === 'media') return Response.json(drive.content);
      return new Response('{}', { status: 404 });
    }
    if (u.pathname === '/drive/v3/files' && init.method === 'POST') {
      drive = { id: 'file1', content: null };
      return Response.json({ id: 'file1' });
    }
    if (u.pathname === `/upload/drive/v3/files/${drive?.id}` && init.method === 'PATCH') {
      drive.content = JSON.parse(init.body);
      return Response.json({ id: drive.id });
    }
    return new Response('{}', { status: 404 });
  };
}

/** A connector to add. */
const draft = (over = {}) => ({
  name: 'GitHub',
  kind: 'remote',
  remote: { url: 'https://api.example.com/mcp' },
  auth: { type: 'bearer', token: 'tok-abc123' },
  ...over,
});

/** A backup file of version 4, with the given connectors in it. */
const file = (connectors = {}, extra = {}) => ({
  format: 'browser-agent-backup',
  version: 4,
  settings: {},
  accounts: {},
  sessions: [],
  connectors,
  connectorAuth: {},
  ...extra,
});

beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
  drive = null;
  calls = [];
  stubDrive();
});

test('the file the user downloads carries the connectors, with their keys and without them', async () => {
  const added = await addConnector(draft());
  const id = added.item.id;

  const withKeys = await exportBackup();
  assert.equal(withKeys.version, 4, 'the format of the file moved to version 4');
  assert.ok(withKeys.connectors[id], 'the file holds the connector');
  assert.equal(withKeys.connectors[id].auth.token, 'tok-abc123', 'the file of the user keeps the key');

  const withoutKeys = await exportBackup({ includeCredentials: false });
  assert.equal(withoutKeys.connectors[id].auth.token, '', 'a backup without credentials holds no key');

  // The round trip: the file comes back, and the connector comes back off.
  for (const key of Object.keys(local)) delete local[key];
  await importBackup(withKeys);
  const read = await readConnectors();
  assert.equal(read.items.length, 1);
  assert.equal(read.items[0].name, 'GitHub');
  assert.equal(read.items[0].enabled, false, 'a restored connector is never on');
  assert.equal(read.items[0].auth.token, 'tok-abc123', 'the key of the file comes back with its connector');
});

test('a Drive backup without the consent holds no connector secret, no secret in the address and no arguments', async () => {
  const remote = await addConnector(draft({
    remote: { url: 'https://api.example.com/mcp?token=in-the-url' },
    auth: { type: 'headers', token: '', headers: { 'X-Api-Key': 'hdr-val-1' } },
  }));
  const files = await addConnector({
    name: 'Files',
    kind: 'local',
    local: { preset: 'filesystem', command: 'npx', args: ['-y', 'server', '--key=arg-val-1'], cwd: '', envNames: ['TOKEN'] },
    auth: { type: 'none', env: { TOKEN: 'env-val-1' } },
  });
  local[`connectorAuth.${remote.item.id}`] = { generation: 1, credential: { access: 'oauth-token' } };

  await backUpToDrive({ getToken });

  const written = drive.content;
  assert.equal(written.connectors[remote.item.id].auth.token, '', 'no key of a connector is in the file');
  assert.equal(written.connectors[remote.item.id].auth.headers['X-Api-Key'], '', 'no header value is in the file');
  assert.equal(written.connectors[remote.item.id].remote.url, 'https://api.example.com/mcp', 'the query of the address is gone');
  assert.deepEqual(written.connectors[files.item.id].local.args, [], 'the arguments of a local connector are gone');
  assert.equal(written.connectors[files.item.id].local.argsOmitted, true, 'the file says the arguments were left out');
  assert.equal(written.connectors[files.item.id].auth.env.TOKEN, '', 'no value of a variable is in the file');
  assert.equal(written.connectors[files.item.id].local.envNames[0], 'TOKEN', 'the name of the variable stays');
  assert.deepEqual(written.connectorAuth, {}, 'no sign-in of a connector is in the file');
  const text = JSON.stringify(written);
  for (const secret of ['hdr-val-1', 'arg-val-1', 'env-val-1', 'oauth-token', 'in-the-url']) {
    assert.ok(!text.includes(secret), `${secret} is not in the file`);
  }
});

test('a rotated token and a sign-out reach the file in Drive', async () => {
  local[DRIVE_CREDENTIALS_CONSENT_KEY] = true;
  const added = await addConnector(draft());
  const key = `connectorAuth.${added.item.id}`;
  local[key] = { generation: 1, credential: { access: 'first-token' } };

  await backUpToDrive({ getToken });
  assert.equal(drive.content.connectorAuth[added.item.id].credential.access, 'first-token');

  // A refresh rotates the token: the file has to follow.
  calls = [];
  local[key] = { generation: 1, credential: { access: 'second-token' } };
  await backUpToDrive({ getToken });
  assert.deepEqual(calls, ['PATCH /upload/drive/v3/files/file1'], 'a rotated token is uploaded');
  assert.equal(drive.content.connectorAuth[added.item.id].credential.access, 'second-token');

  // A sign-out is a change of the record as well.
  calls = [];
  local[key] = { generation: 2, credential: null };
  await backUpToDrive({ getToken });
  assert.deepEqual(calls, ['PATCH /upload/drive/v3/files/file1'], 'a sign-out is uploaded');
  assert.equal(drive.content.connectorAuth[added.item.id].credential, null);

  // The generation alone is not a change: it moves on every sign-in.
  calls = [];
  local[key] = { generation: 9, credential: null };
  await backUpToDrive({ getToken });
  assert.deepEqual(calls, [], 'the generation alone changes nothing');
});

test('a profile with only a connector is not a fresh one', () => {
  assert.equal(isFreshSetup({ settings: mergeSettings({}), accounts: {} }), true);
  assert.equal(isFreshSetup({ settings: mergeSettings({}), accounts: {}, connectors: { c_1: { id: 'c_1' } } }), false, 'a connector is existing state');
  assert.equal(isFreshSetup({ settings: mergeSettings({}), accounts: {}, connectorAuth: { c_1: { credential: { access: 'at' } } } }), false, 'a sign-in of a connector is existing state');
});

test('a file that says a connector is on and approved comes back off and un-approved', async () => {
  await importBackup(file({
    c_local: {
      id: 'c_local',
      name: 'Files',
      kind: 'local',
      enabled: true,
      pinned: { fingerprint: 'sha256:approved', approvedAt: 1, tools: { run: { enabled: true, access: 'write' } } },
      local: { preset: 'filesystem', command: 'npx', args: ['-y', 'server'], cwd: '', envNames: [] },
    },
  }));

  const [item] = (await readConnectors()).items;
  assert.equal(item.enabled, false, 'a restored connector is never on');
  assert.equal(item.pinned.fingerprint, '', 'the approval of the file is not carried over');
  assert.deepEqual(item.pinned.tools, {}, 'no tool of the file is approved');
});

test('the tool preferences of a file survive and apply only to the list they came from', async () => {
  await importBackup(file({
    c_x: {
      id: 'c_x',
      name: 'GitHub',
      kind: 'remote',
      enabled: false,
      remote: { url: 'https://api.example.com/mcp' },
      pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { list_repos: { enabled: true, access: 'read' } } },
      toolPrefs: { list_repos: { enabled: true, access: 'read' } },
    },
  }));

  const [item] = (await readConnectors()).items;
  assert.equal(item.toolPrefs.list_repos.enabled, true, 'the choice of the user survives');
  assert.equal(item.toolPrefs.list_repos.access, 'read');
  assert.deepEqual(Object.keys(prefsForTools(item.toolPrefs, ['list_repos'], 'sha256:list')), ['list_repos'], 'it applies to the list it came from');
  assert.deepEqual(prefsForTools(item.toolPrefs, ['list_repos'], 'sha256:another'), {}, 'it applies to no other list');
  assert.deepEqual(prefsForTools(item.toolPrefs, ['other_tool'], 'sha256:list'), {}, 'it applies to no other tool');
});

test('a connector whose whole address is a secret keeps no address in the file', async () => {
  const added = await addConnector(draft({
    name: 'Internal',
    remote: { url: 'https://internal.example.com/mcp/private-path', secretAddress: true },
  }));
  const id = added.item.id;

  const produced = await exportBackup({ includeCredentials: false });
  const text = JSON.stringify(produced);
  assert.ok(!text.includes('private-path'), 'the address is not in the file');
  assert.deepEqual(produced.connectors[id].remote, { secretAddress: true, addressOmitted: true }, 'the file says the address was left out');

  // The connector is not dropped on the way back; it comes back asking for its
  // address.
  for (const key of Object.keys(local)) delete local[key];
  await importBackup(produced);
  const [item] = (await readConnectors()).items;
  assert.equal(item.name, 'Internal', 'the connector is kept');
  assert.equal(item.remote.addressOmitted, true, 'the connector comes back asking for its address');
  assert.equal(item.remote.url, '');
});

test('the alias of a restored tool is derived again', async () => {
  await importBackup(file({
    c_x: {
      id: 'c_x',
      name: 'GitHub',
      kind: 'remote',
      enabled: false,
      remote: { url: 'https://api.example.com/mcp' },
      slug: 'github_1a2b',
      toolPrefs: { list_repos: { enabled: true, access: 'read', alias: 'mcp__other_connector__list_repos' } },
    },
  }));

  const [item] = (await readConnectors()).items;
  assert.equal(item.toolPrefs.list_repos.alias, 'mcp__github_1a2b__list_repos', 'the alias of the file is not trusted');
});

test('the store build reads a local connector of a file as inert', async () => {
  const { packageEntries } = await import('../scripts/package.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-backup-connectors-'));
  try {
    for (const { name, data } of packageEntries()) {
      fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), data);
    }
    const model = await import(pathToFileURL(path.join(dir, 'src/connectors/model.js')).href);
    const items = model.normalizeConnectors([
      { id: 'c_1a2b3c4d5e6f', name: 'Files', kind: 'local', enabled: true, local: { preset: 'filesystem', command: 'npx', args: ['-y', 'server'], cwd: '', envNames: [] } },
    ]);

    assert.equal(items.length, 1, 'the store build keeps the connector');
    assert.equal(items[0].enabled, false, 'a local connector is not on in the store build');
    assert.equal(items[0].local.command, '', 'the store build keeps no command');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a version 3 file loads and leaves the connectors of this computer alone', async () => {
  await addConnector(draft());

  await importBackup({ format: 'browser-agent-backup', version: 3, settings: { maxSteps: 12 }, accounts: {}, sessions: [] });

  assert.equal(local.settings.maxSteps, 12, 'the file of the older version still loads');
  assert.equal((await readConnectors()).items.length, 1, 'a file without connectors leaves the list alone');
});

test('the backup in Drive watches the connectors and the sign-ins of a connector', () => {
  assert.equal(backupWatches({ connectors: { newValue: {} } }), true, 'the list of connectors is watched');
  assert.equal(backupWatches({ 'connectorAuth.c_1': { newValue: {} } }), true, 'a sign-in of a connector is watched');
  assert.equal(backupWatches({ settings: { newValue: {} } }), true, 'the settings are watched');
  assert.equal(backupWatches({ 'accountAuth.chatgpt': { newValue: {} } }), true, 'a sign-in of an account is watched');
  assert.equal(backupWatches({ somethingElse: { newValue: 1 } }), false, 'another key is not watched');
});

test('a key of this computer is kept only for the connector it was made for', async () => {
  const added = await addConnector(draft());
  const id = added.item.id;
  const connector = (url) => ({
    [id]: { id, name: 'GitHub', kind: 'remote', enabled: true, remote: { url }, auth: { type: 'bearer', token: '' } },
  });

  // The same address: the key of this computer stays.
  drive = { id: 'file1', content: file(connector('https://api.example.com/mcp')) };
  await restoreFromDrive({ getToken });
  const [kept] = (await readConnectors()).items;
  assert.equal(kept.auth.token, 'tok-abc123', 'the key stays for the same address');
  assert.equal(kept.enabled, false, 'a restored connector is never on');

  // Another address: the key of this computer does not follow.
  drive = { id: 'file1', content: file(connector('https://api.example.com/other')) };
  await restoreFromDrive({ getToken });
  const [dropped] = (await readConnectors()).items;
  assert.equal(dropped.auth.token, '', 'the key of this computer is not carried to another address');
});

test('a restore goes through the store, so the list gets a new revision', async () => {
  await addConnector(draft());
  const before = (await readConnectors()).revision;

  await importBackup(file({}));

  assert.ok((await readConnectors()).revision > before, 'the list has a new revision');
});

test('a restore that meets a list that moved on leaves the list of this computer alone', async () => {
  await addConnector(draft());
  // Another panel changes the list while the file is coming down.
  let changed = false;
  const realGet = chrome.storage.local.get;
  chrome.storage.local.get = async (keys) => {
    const result = await realGet(keys);
    if (!changed && [].concat(keys).includes('connectors')) {
      changed = true;
      await otherPanel.addConnector({ name: 'Notion', kind: 'remote', remote: { url: 'https://api.notion.test/mcp' } });
    }
    return result;
  };
  try {
    await importBackup(file({
      c_x: { id: 'c_x', name: 'From the file', kind: 'remote', enabled: true, remote: { url: 'https://api.example.com/mcp' } },
    }));
  } finally {
    chrome.storage.local.get = realGet;
  }

  const after = await readConnectors();
  assert.deepEqual(after.items.map((item) => item.name), ['GitHub', 'Notion'], 'the list of this computer is kept');
});

test('a file that left the address out keeps the address this computer has', async () => {
  const added = await addConnector(draft({
    name: 'Internal',
    remote: { url: 'https://internal.example.com/mcp/private-path', secretAddress: true },
  }));
  const produced = await exportBackup({ includeCredentials: false });

  await importBackup(produced, { preserveLocalCredentials: true });

  const [item] = (await readConnectors()).items;
  assert.equal(item.id, added.item.id);
  assert.equal(item.remote.url, 'https://internal.example.com/mcp/private-path');
  assert.equal(item.enabled, false, 'a restore still turns nothing on');
});

test('a file whose connectors are all unreadable leaves the local list alone', async () => {
  await addConnector(draft());
  await importBackup(file({ junk: null, other: { name: 'x' } }));
  assert.equal((await readConnectors()).items.length, 1);
});

test('a row whose id differs from its key in the file is skipped', async () => {
  const added = await addConnector(draft());
  const row = { ...added.item, id: 'c_other0000001', name: 'Moved' };
  await importBackup(file({ [added.item.id]: row }));
  // The only row of the file is damaged, so the local list stays.
  assert.equal((await readConnectors()).items[0].name, 'GitHub');
});

test('an address the file left out keeps its secret mark and the local address, and takes no credential from the file', async () => {
  const added = await addConnector(draft({
    name: 'Internal',
    remote: { url: 'https://internal.example.com/mcp/private-path' },
    auth: { type: 'bearer', token: 'tok-local1' },
  }));
  const id = added.item.id;
  const incoming = file(
    { [id]: { ...added.item, remote: { addressOmitted: true, secretAddress: true }, auth: { type: 'bearer', token: 'tok-file9', headers: {}, env: {} } } },
    { connectorAuth: { [id]: { access: 'tok-file9' } } },
  );
  await importBackup(incoming);
  const [item] = (await readConnectors()).items;
  assert.equal(item.remote.url, 'https://internal.example.com/mcp/private-path');
  assert.equal(item.remote.secretAddress, true);
  assert.equal(item.auth.token, 'tok-local1', 'the file credential is not paired with a reconstructed address');
  assert.equal(local[`connectorAuth.${id}`], undefined, 'the file sign-in record is not written');
});

test('a backup carries the account email and the modes of the tools, an email the user cleared included', async () => {
  const typed = await addConnector({ ...draft({ name: 'Typed' }), accountEmail: 'ops@postora.cloud' });
  const cleared = await addConnector(draft({ name: 'Cleared' }));
  // The user approved a list and gave a mode to one of its tools, and
  // cleared the email of the other connector.
  await updateConnector(typed.item.id, {
    pinned: { fingerprint: 'sha256:list', approvedAt: 1, tools: { list_repos: { enabled: true, access: 'write' } } },
    toolPrefs: { list_repos: { enabled: true, access: 'write', reference: 'sha256:list', mode: 'needs-approval' } },
    toolModes: { list_repos: 'needs-approval' },
  }, { revision: cleared.revision });
  await updateConnector(cleared.item.id, { accountEmail: '' }, { revision: cleared.revision + 1 });

  const produced = await exportBackup();
  assert.equal(produced.connectors[typed.item.id].accountEmail, 'ops@postora.cloud', 'the email the user typed is in the file');
  assert.equal(produced.connectors[cleared.item.id].accountEmail, '', 'an email the user cleared is in the file as empty');
  assert.deepEqual(produced.connectors[typed.item.id].toolModes, { list_repos: 'needs-approval' }, 'the modes of the tools are in the file');
  assert.equal(produced.connectors[typed.item.id].toolPrefs.list_repos.mode, 'needs-approval', 'the mode of the preference is in the file');

  for (const key of Object.keys(local)) delete local[key];
  await importBackup(produced);

  const read = await readConnectors();
  const back = read.items.find((one) => one.name === 'Typed');
  const empty = read.items.find((one) => one.name === 'Cleared');
  assert.equal(back.accountEmail, 'ops@postora.cloud', 'the email comes back with its connector');
  assert.equal(empty.accountEmail, '', 'an email the user cleared stays cleared');
  assert.deepEqual(back.toolModes, { list_repos: 'needs-approval' }, 'the modes of the tools come back');
  assert.equal(back.toolPrefs.list_repos.mode, 'needs-approval', 'the mode of the preference comes back');
  assert.equal(back.pinned.fingerprint, '', 'and the connector still comes back un-approved');
});

test('a kept key never changes the sign-in method of the file', async () => {
  const added = await addConnector(draft());
  const id = added.item.id;
  await importBackup(file({ [id]: { ...added.item, auth: { type: 'none' } } }), { preserveLocalCredentials: true });
  const [item] = (await readConnectors()).items;
  assert.equal(item.auth.type, 'none');
  assert.equal(item.auth.token, '');
});

test('a restored connector without its address cannot be switched on', async () => {
  const { setConnectorEnabled } = await import('../src/connectors/store.js');
  await importBackup(file({ c_omit00000001: { id: 'c_omit00000001', name: 'Hidden', kind: 'remote', remote: { addressOmitted: true, secretAddress: true } } }));
  const read = await readConnectors();
  await assert.rejects(setConnectorEnabled(read.items[0].id, true, { revision: read.revision }), { code: 'incomplete' });
});

test('a connector the restore drops is never given its id again', async () => {
  const first = await addConnector(draft());
  await importBackup(file({}));
  assert.equal((await readConnectors()).items.length, 0);
  await assert.rejects(addConnector(draft({ id: first.item.id })), { code: 'id-used' });
});

// --- the sign-ins of the connectors in the file -------------------------------

/** The record of a sign-in, as the extension writes it. */
async function signInRecord(item, over = {}) {
  return {
    version: 1,
    generation: 1,
    connectorId: item.id,
    resource: item.remote.url,
    resourceFull: item.remote.url,
    issuer: 'https://auth.example.com',
    clientId: 'client_of_the_file',
    endpointHash: await endpointHash(item),
    tokenEndpoint: 'https://auth.example.com/token',
    tokens: { access: 'token_of_the_file', refresh: 'refresh_of_the_file', tokenType: 'Bearer', expiresAt: 0, scope: '' },
    ...over,
  };
}

test('the file holds the sign-in of a connector', async () => {
  const added = await addConnector(draft());
  const record = await signInRecord(added.item);
  local[`connectorAuth.${added.item.id}`] = record;

  const exported = await exportBackup();
  assert.equal(exported.connectorAuth[added.item.id].tokens.access, 'token_of_the_file');
});

test('a sign-in of the file comes back with its connector when it belongs to it', async () => {
  const added = await addConnector(draft());
  const record = await signInRecord(added.item);

  await importBackup(file({ [added.item.id]: added.item }, { connectorAuth: { [added.item.id]: record } }));

  const stored = local[`connectorAuth.${added.item.id}`];
  assert.ok(stored, 'the sign-in of the file is written');
  assert.equal(stored.tokens.access, 'token_of_the_file');
  assert.equal(stored.version, 1, 'the record has the version of its own shape');
});

test('a sign-in of the file that belongs to another connector is dropped', async () => {
  const added = await addConnector(draft());
  const record = await signInRecord(added.item, { endpointHash: 'sha256:another-endpoint' });

  await importBackup(file({ [added.item.id]: added.item }, { connectorAuth: { [added.item.id]: record } }));

  assert.equal(local[`connectorAuth.${added.item.id}`], undefined, 'the sign-in of another connector is not written');
});

test('a sign-in of the file of an older shape is dropped', async () => {
  const added = await addConnector(draft());
  const record = await signInRecord(added.item, { version: 0 });

  await importBackup(file({ [added.item.id]: added.item }, { connectorAuth: { [added.item.id]: record } }));

  assert.equal(local[`connectorAuth.${added.item.id}`], undefined, 'a sign-in of another shape is not written');
});

// --- an onboarding draft whose promotion was interrupted ----------------------

/** An onboarding draft: a connector that is being set up and is not one yet. */
const staged = () => addConnector({
  name: 'Postora',
  kind: 'remote',
  remote: { url: 'https://api.example.com/mcp' },
  auth: { type: 'oauth' },
  onboardingDraft: true,
});

test('a draft whose promotion was interrupted keeps its sign-in in the file', async () => {
  // The sign-in is stored before the flag of the draft is cleared. A browser
  // that closed in between leaves a connector that is signed in and is still
  // marked as a draft.
  const added = await staged();
  const id = added.item.id;
  local[`connectorAuth.${id}`] = await signInRecord(added.item);

  const exported = await exportBackup();
  assert.ok(exported.connectors[id], 'the signed-in draft is in the file');
  assert.equal(exported.connectorAuth[id].tokens.access, 'token_of_the_file', 'its sign-in is in the file');

  // The round trip: the sign-in comes back with the connector.
  for (const key of Object.keys(local)) delete local[key];
  await importBackup(exported);
  const [item] = (await readConnectors()).items;
  assert.equal(item.id, id);
  assert.notEqual(item.onboardingDraft, true, 'a restored connector is never a draft');
  assert.equal(local[`connectorAuth.${id}`].tokens.access, 'token_of_the_file', 'the sign-in came back');
});

test('a draft that is not signed in stays out of the file', async () => {
  const added = await staged();

  const exported = await exportBackup();
  assert.equal(exported.connectors[added.item.id], undefined, 'an unfinished draft is not in the file');
  assert.deepEqual(exported.connectorAuth, {}, 'and no sign-in of it is in the file');
});

test('a sign-in that belongs to another connector does not make a draft part of the file', async () => {
  const added = await staged();
  local[`connectorAuth.${added.item.id}`] = await signInRecord(added.item, { endpointHash: 'sha256:another-endpoint' });

  const exported = await exportBackup();
  assert.equal(exported.connectors[added.item.id], undefined, 'a record that belongs elsewhere is not the sign-in of this connector');
  assert.deepEqual(exported.connectorAuth, {}, 'and it is not in the file');
});
