import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  endpointHash,
  findByName,
  nameKey,
  newConnectorId,
  normalizeConnectors,
  normalizeToolPrefs,
  secretIdentityHash,
  slugFor,
  toolAlias,
} from '../src/connectors/model.js';

/** A stored remote connector. */
const remote = (over = {}) => ({
  id: 'c_1a2b3c4d5e6f',
  name: 'GitHub',
  kind: 'remote',
  enabled: false,
  remote: { url: 'https://api.example.com/mcp' },
  ...over,
});

/** A stored local connector. */
const local = (over = {}) => ({
  id: 'c_9f8e7d6c5b4a',
  name: 'Files',
  kind: 'local',
  enabled: false,
  local: { preset: 'filesystem', command: 'npx', args: ['-y', 'server'], cwd: 'C:/work', envNames: ['TOKEN'] },
  ...over,
});

test('a malformed item is dropped and the rest of the list is kept', () => {
  const items = normalizeConnectors([
    remote(),
    { ...remote({ id: 'c_2' }), name: '' },
    { ...remote({ id: 'c_3' }), kind: 'server' },
    { ...remote({ id: 'c_4' }), remote: { url: 'not an address' } },
    { ...remote({ id: 'c_5' }), remote: null },
    { ...remote({ id: 'c_6' }), local: { command: 'npx' } },
    { ...remote({ id: 'c_7' }), remote: { url: 'https://a.test/mcp' }, local: { command: 'npx' } },
    { id: '', name: 'No id', kind: 'remote', remote: { url: 'https://a.test/mcp' } },
    'not an object',
    null,
    remote({ id: 'c_9', name: 'Notion' }),
  ]);

  assert.deepEqual(items.map((item) => item.name), ['GitHub', 'Notion']);
});

test('exactly one body is kept, and it is the one the kind names', () => {
  const [item] = normalizeConnectors([remote()]);
  assert.deepEqual(item.remote, { url: 'https://api.example.com/mcp' });
  assert.equal(item.local, null);

  const [file] = normalizeConnectors([local()]);
  assert.equal(file.remote, null);
  assert.equal(file.local.command, 'npx');
  assert.deepEqual(file.local.args, ['-y', 'server']);
  assert.equal(file.local.cwd, 'C:/work');
  assert.deepEqual(file.local.envNames, ['TOKEN']);
});

test('a field the design does not know is removed', () => {
  const [item] = normalizeConnectors([remote({ secret: 'x', extra: 1 })]);

  assert.deepEqual(Object.keys(item).sort(), [
    'auth', 'createdAt', 'enabled', 'id', 'kind', 'local', 'name', 'pinned', 'remote', 'slug', 'toolPrefs',
  ]);
  assert.equal(item.secret, undefined);
  assert.equal(item.extra, undefined);
  assert.deepEqual(item.auth, { type: 'none', token: '', headers: {}, env: {} });
  assert.deepEqual(item.pinned, { fingerprint: '', approvedAt: 0, tools: {} });
});

test('names are compared without case', () => {
  assert.equal(nameKey('  GitHub '), 'github');
  assert.equal(findByName(normalizeConnectors([remote()]), 'github')?.id, 'c_1a2b3c4d5e6f');
  assert.equal(findByName(normalizeConnectors([remote()]), 'GITHUB')?.id, 'c_1a2b3c4d5e6f');
  assert.equal(findByName(normalizeConnectors([remote()]), 'Notion'), null);
});

test('two connectors with one name keep the first of them', () => {
  const items = normalizeConnectors([remote(), remote({ id: 'c_2', name: 'github' })]);

  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'c_1a2b3c4d5e6f');
});

test('a repeated id or slug keeps the first connector only', () => {
  const items = normalizeConnectors([
    remote(),
    remote({ name: 'Other' }),
    remote({ id: 'c_000000000002', name: 'Third', slug: 'github_1a2b' }),
  ]);
  assert.deepEqual(items.map((i) => i.name), ['GitHub']);
});

test('the slug is the name in lower case and four characters of the id', () => {
  assert.equal(slugFor('My GitHub Server', 'c_1a2b3c4d5e6f'), 'my_github_server_1a2b');
  assert.equal(slugFor('A very long connector name that goes on', 'c_1a2b3c4d5e6f'), 'a_very_long_conn_1a2b');
  assert.equal(slugFor('***', 'c_1a2b3c4d5e6f'), '1a2b');
  assert.equal(slugFor('GitHub', 'c_1a2b3c4d5e6f').length <= 21, true);
});

test('an id is random and never the same twice', () => {
  const ids = new Set(Array.from({ length: 50 }, () => newConnectorId()));

  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^c_[0-9a-f]{12}$/);
});

test('a tool is called by the slug of its connector', () => {
  assert.equal(toolAlias('github_1a2b', 'list_repos'), 'mcp__github_1a2b__list_repos');
});

test('a rename keeps the slug and the names of the tools', () => {
  const stored = remote({
    slug: 'github_1a2b',
    toolPrefs: { list_repos: { enabled: true, access: 'read' } },
  });

  const [item] = normalizeConnectors([{ ...stored, name: 'GitHub Enterprise' }]);

  assert.equal(item.slug, 'github_1a2b');
  assert.equal(item.toolPrefs.list_repos.alias, 'mcp__github_1a2b__list_repos');
  assert.equal(item.toolPrefs.list_repos.enabled, true);
  assert.equal(item.toolPrefs.list_repos.access, 'read');
});

test('the alias of a stored tool preference is derived again', () => {
  const prefs = normalizeToolPrefs({ list_repos: { enabled: true, access: 'read', alias: 'mcp__other__list_repos' } }, 'github_1a2b');

  assert.equal(prefs.list_repos.alias, 'mcp__github_1a2b__list_repos');
});

test('a tool that is not marked as reading is a writing one', () => {
  const prefs = normalizeToolPrefs({ list_repos: {}, other: { access: 'read' } }, 'github_1a2b');

  assert.equal(prefs.list_repos.access, 'write');
  assert.equal(prefs.list_repos.enabled, false);
  assert.equal(prefs.other.access, 'read');
});

test('the identity of a remote connector is its origin and its path', async () => {
  const base = await endpointHash(normalizeConnectors([remote()])[0]);

  assert.match(base, /^sha256:[0-9a-f]{64}$/);
  assert.equal(await endpointHash(normalizeConnectors([remote({ remote: { url: 'https://api.example.com/mcp?token=abc' } })])[0]), base);
  assert.equal(await endpointHash(normalizeConnectors([remote({ remote: { url: 'https://api.example.com/mcp#part' } })])[0]), base);
  assert.notEqual(await endpointHash(normalizeConnectors([remote({ remote: { url: 'https://api.example.com/other' } })])[0]), base);
  assert.notEqual(await endpointHash(normalizeConnectors([remote({ remote: { url: 'https://other.example.com/mcp' } })])[0]), base);
});

test('the identity of a local connector covers the command, the arguments, the directory and the variable names', async () => {
  const base = await endpointHash(normalizeConnectors([local()])[0]);
  const hashOf = (over) => endpointHash(normalizeConnectors([local(over)])[0]);

  assert.match(base, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(await hashOf({ local: { ...local().local, command: 'node' } }), base);
  assert.notEqual(await hashOf({ local: { ...local().local, args: ['-y', 'other'] } }), base);
  assert.notEqual(await hashOf({ local: { ...local().local, args: ['server'] } }), base);
  assert.notEqual(await hashOf({ local: { ...local().local, cwd: 'C:/other' } }), base);
  assert.notEqual(await hashOf({ local: { ...local().local, envNames: ['OTHER'] } }), base);
  assert.notEqual(await hashOf({ local: { ...local().local, envNames: ['TOKEN', 'MORE'] } }), base);
});

test('the value of a variable is not part of the identity', async () => {
  const base = await endpointHash(normalizeConnectors([local()])[0]);
  const withValue = await endpointHash(normalizeConnectors([local({ auth: { type: 'none', env: { TOKEN: 'value-one' } } })])[0]);

  assert.equal(withValue, base);
});

test('a tool named __proto__ stays an own entry and never changes the prototype', () => {
  const prefs = normalizeToolPrefs(JSON.parse('{"__proto__":{"enabled":true},"ok":{"enabled":true}}'), 'git_1a2b');
  assert.deepEqual(Object.keys(prefs), ['ok']);
  assert.equal(Object.getPrototypeOf(prefs), Object.prototype);
});

test('an item with an unusable slug is malformed', () => {
  assert.deepEqual(normalizeConnectors([remote({ slug: 'Bad Slug!' })]), []);
});

test('an id with spaces is malformed', () => {
  assert.deepEqual(normalizeConnectors([remote({ id: ' c_1a2b3c4d5e6f ' })]), []);
});

test('a remote connector whose address was left out is kept and asks for it again', () => {
  const items = normalizeConnectors([
    remote({ remote: { url: '', secretAddress: true, addressOmitted: true } }),
  ]);

  assert.equal(items.length, 1, 'the connector is not dropped');
  assert.equal(items[0].remote.url, '');
  assert.equal(items[0].remote.addressOmitted, true, 'it says that the address has to be given again');
  assert.equal(items[0].remote.secretAddress, true, 'it keeps the mark of the user');
});

test('a remote connector without an address and without the mark is malformed', () => {
  assert.deepEqual(normalizeConnectors([remote({ remote: { url: '' } })]), []);
});

test('a remote connector that is marked as a secret keeps the mark', () => {
  const [item] = normalizeConnectors([remote({ remote: { url: 'https://api.example.com/mcp', secretAddress: true } })]);

  assert.equal(item.remote.secretAddress, true);
  assert.equal(item.remote.addressOmitted, undefined, 'an address that is there is not missing');
});

test('a local connector whose arguments were left out keeps the mark', () => {
  const [item] = normalizeConnectors([local({ local: { ...local().local, args: [], argsOmitted: true } })]);

  assert.equal(item.local.argsOmitted, true);
  assert.deepEqual(item.local.args, []);
});

test('the identity of a secret covers the query of the address', async () => {
  const base = await secretIdentityHash(normalizeConnectors([remote()])[0]);
  const hashOf = (over) => secretIdentityHash(normalizeConnectors([remote(over)])[0]);

  assert.equal(await hashOf({ remote: { url: 'https://api.example.com/mcp' } }), base);
  assert.notEqual(await hashOf({ remote: { url: 'https://api.example.com/mcp?resource=other' } }), base);
  assert.notEqual(await hashOf({ remote: { url: 'https://api.example.com/other' } }), base);
  assert.notEqual(await hashOf({ remote: { url: 'https://other.example.com/mcp' } }), base);
});

test('a tool preference keeps the list it came from', () => {
  const prefs = normalizeToolPrefs({ list_repos: { enabled: true, access: 'read', reference: 'sha256:list' } }, 'git_1a2b');

  assert.equal(prefs.list_repos.reference, 'sha256:list');
  const kept = normalizeToolPrefs({ list_repos: { enabled: true } }, 'git_1a2b', prefs);
  assert.equal(kept.list_repos.reference, 'sha256:list', 'a change that names no list keeps the one it had');
});
