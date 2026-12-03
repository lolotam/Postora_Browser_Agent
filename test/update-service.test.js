// The release check of the extension: what GitHub is asked, what is kept, and
// what the panel is told.
//
// Nothing here reaches the network: the fetches are replaced and the storage
// is a map.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSemver, fetchLatestRelease, isNewerVersion, parseSemver, readReleaseInfo, releasePageUrl } from '../src/lib/update-check.js';
import { createUpdateService, UPDATE_ALARM_MINUTES, UPDATE_CHECKED_KEY, UPDATE_ETAG_KEY, UPDATE_INFO_KEY, UPDATE_INTERVAL_MS } from '../src/background/update-service.js';

function fakeStorage(initial = {}) {
  const records = { ...initial };
  return {
    records,
    get: async (keys) => {
      const wanted = [].concat(keys);
      return Object.fromEntries(wanted.filter((key) => key in records).map((key) => [key, structuredClone(records[key])]));
    },
    set: async (changes) => { Object.assign(records, structuredClone(changes)); },
    remove: async (key) => { delete records[key]; },
  };
}

function answer({ status = 200, headers = {}, body = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

// ---------- the version ----------

test('the versions are compared strictly, and a version that cannot be read is never newer', () => {
  assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3 });
  for (const value of ['1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '01.2.3', '', null, '1.2.x']) {
    assert.equal(parseSemver(value), null, `${value} was read as a version`);
  }
  assert.equal(compareSemver('1.0.1', '1.0.0'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.1'), -1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(compareSemver('1.0.0', 'x'), null);
  assert.equal(isNewerVersion('1.0.1', '1.0.0'), true);
  assert.equal(isNewerVersion('1.0.0', '1.0.0'), false);
  assert.equal(isNewerVersion('0.9.9', '1.0.0'), false);
});

// ---------- the answer of GitHub ----------

test('only a real release that is newer is an update', () => {
  const current = '1.0.0';
  const good = { tag_name: 'v1.1.0', html_url: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0', published_at: '2026-12-01T10:00:00Z' };
  const info = readReleaseInfo(good, { currentVersion: current, now: 1000 });
  assert.equal(info.version, '1.1.0');
  assert.equal(info.htmlUrl, good.html_url);
  assert.equal(info.publishedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(info.checkedAt, 1000);

  const refused = [
    ['a draft', { ...good, draft: true }],
    ['a prerelease', { ...good, prerelease: true }],
    ['the same version', { ...good, tag_name: 'v1.0.0' }],
    ['an older version', { ...good, tag_name: 'v0.9.0' }],
    ['a tag that is not a version', { ...good, tag_name: 'latest' }],
    ['a tag with a prerelease part', { ...good, tag_name: 'v1.1.0-beta.1' }],
    ['a tag with a leading zero', { ...good, tag_name: 'v01.1.0' }],
    ['no tag at all', { html_url: good.html_url }],
    ['nothing at all', null],
    ['a list', []],
  ];
  for (const [label, payload] of refused) {
    assert.equal(readReleaseInfo(payload, { currentVersion: current }), null, `${label} was taken for an update`);
  }
});

test('the address of the release is rebuilt, and a date that cannot be read is dropped', () => {
  const info = readReleaseInfo({
    tag_name: 'v1.1.0',
    html_url: 'https://evil.test/steal',
    published_at: 'not a date',
  }, { currentVersion: '1.0.0' });
  assert.equal(info.htmlUrl, releasePageUrl('1.1.0'));
  assert.equal(info.publishedAt, null);

  const same = readReleaseInfo({
    tag_name: 'v1.1.0',
    html_url: 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0',
    published_at: '2026-12-01T10:00:00Z',
  }, { currentVersion: '1.0.0' });
  assert.equal(same.htmlUrl, 'https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v1.1.0');
});

// ---------- the request ----------

test('GitHub is asked without a token, and the answer of the last time is offered back', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return answer({ status: 200, headers: { etag: 'W/"abc"' }, body: { tag_name: 'v1.1.0' } });
  };
  const result = await fetchLatestRelease({ fetchImpl, etag: 'W/"old"' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/lolotam/Postora_Browser_Agent/releases/latest');
  assert.equal(calls[0].options.headers['if-none-match'], 'W/"old"');
  assert.equal('authorization' in calls[0].options.headers, false, 'no token is sent');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(result.etag, 'W/"abc"');
  assert.equal(result.payload.tag_name, 'v1.1.0');
});

test('an answer of 304 means the release did not change', async () => {
  const fetchImpl = async () => answer({ status: 304, headers: { etag: 'W/"abc"' } });
  const result = await fetchLatestRelease({ fetchImpl, etag: 'W/"abc"' });
  assert.equal(result.notModified, true);
  assert.equal(result.payload, null);
  assert.equal(result.etag, 'W/"abc"');
});

test('the release API may not redirect the request, and its answer may not be big', async () => {
  // The address of the API is pinned: an answer from anywhere else is not the
  // answer of the release.
  const redirected = async () => answer({ status: 302, headers: { location: 'https://evil.test/releases' } });
  await assert.rejects(fetchLatestRelease({ fetchImpl: redirected }), /release-redirect/);

  // The answer is small. A bigger one is not read.
  const big = async () => answer({ status: 200, body: { padding: 'x'.repeat(2 * 1024 * 1024) } });
  await assert.rejects(fetchLatestRelease({ fetchImpl: big, maxBytes: 1024 }), /release-too-big/);

  // And an answer that is not JSON is not an answer.
  const broken = async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => 'not json' });
  await assert.rejects(fetchLatestRelease({ fetchImpl: broken }), /release-not-json/);
});

// ---------- the service of the worker ----------

test('the first check asks GitHub, and the next half hour does not', async () => {
  const storage = fakeStorage();
  let calls = 0;
  let clock = 1000;
  const service = createUpdateService({
    storage,
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    fetchImpl: async () => {
      calls += 1;
      return answer({ status: 200, headers: { etag: 'W/"abc"' }, body: { tag_name: 'v1.1.0' } });
    },
    now: () => clock,
  });

  const first = await service.check();
  assert.equal(calls, 1);
  assert.equal(first.updateInfo.version, '1.1.0');
  assert.equal(storage.records[UPDATE_INFO_KEY].version, '1.1.0');
  assert.equal(storage.records[UPDATE_ETAG_KEY], 'W/"abc"');
  assert.equal(storage.records[UPDATE_CHECKED_KEY], 1000);

  clock += UPDATE_INTERVAL_MS - 1;
  await service.check();
  assert.equal(calls, 1, 'the panel opening again does not ask GitHub');

  clock += 2;
  await service.check();
  assert.equal(calls, 2, 'after half an hour GitHub is asked again');
});

test('a network that fails changes nothing and says nothing', async () => {
  const storage = fakeStorage({ [UPDATE_INFO_KEY]: { version: '1.1.0', htmlUrl: 'x', publishedAt: null, checkedAt: 1 } });
  const seen = [];
  const service = createUpdateService({
    storage,
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    fetchImpl: async () => { throw new Error('the network is down'); },
    now: () => 5000,
    onChange: (info) => seen.push(info),
  });
  const result = await service.check({ force: true });
  assert.equal(result.updateInfo.version, '1.1.0', 'what was known stays known');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].version, '1.1.0');
});

test('a release that is not newer removes the button again', async () => {
  const storage = fakeStorage({ [UPDATE_INFO_KEY]: { version: '1.1.0' } });
  const service = createUpdateService({
    storage,
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    fetchImpl: async () => answer({ status: 200, body: { tag_name: 'v1.0.0' } }),
    now: () => 1000,
  });
  await service.check({ force: true });
  assert.equal(storage.records[UPDATE_INFO_KEY], null, 'there is no update to show');
});

test('a cached release that is already installed is dropped, and its ETag with it', async () => {
  // The release of 1.1.0 was installed: the cache still holds it.
  const storage = fakeStorage({
    [UPDATE_INFO_KEY]: { version: '1.1.0', htmlUrl: 'x', publishedAt: null, checkedAt: 1 },
    [UPDATE_ETAG_KEY]: 'W/"abc"',
    [UPDATE_CHECKED_KEY]: 1000,
  });
  const service = createUpdateService({
    storage,
    runtime: { getManifest: () => ({ version: '1.1.0' }) },
    fetchImpl: async () => { throw new Error('the network is down'); },
    now: () => 2000,
  });

  // The read of the state does not show it, and it writes nothing: a check
  // that is running may have a fresher answer.
  assert.equal(await service.info(), null, 'the installed version is not offered again');
  assert.equal(storage.records[UPDATE_INFO_KEY].version, '1.1.0', 'the read did not touch the cache');
  assert.equal(storage.records[UPDATE_ETAG_KEY], 'W/"abc"', 'the read did not touch the validator');

  // The check drops it, and the validator goes with it.
  const result = await service.check({ force: true });
  assert.equal(result.updateInfo, null);
  assert.equal(storage.records[UPDATE_INFO_KEY], null);
  assert.equal(storage.records[UPDATE_ETAG_KEY], undefined, 'the validator of a dropped release goes with it');
});

test('the throttled check drops a release that is already installed', async () => {
  const storage = fakeStorage({
    [UPDATE_INFO_KEY]: { version: '1.1.0' },
    [UPDATE_ETAG_KEY]: 'W/"abc"',
    [UPDATE_CHECKED_KEY]: 1000,
  });
  const throttled = createUpdateService({
    storage,
    runtime: { getManifest: () => ({ version: '1.1.0' }) },
    fetchImpl: async () => { throw new Error('the network is down'); },
    now: () => 1500,
  });
  const answer = await throttled.check();
  assert.equal(answer.updateInfo, null);
  assert.equal(storage.records[UPDATE_INFO_KEY], null);
  assert.equal(storage.records[UPDATE_ETAG_KEY], undefined);
});

test('a release that is still newer is kept when the answer of GitHub is 304', async () => {
  const storage = fakeStorage({
    [UPDATE_INFO_KEY]: { version: '1.1.0', htmlUrl: 'x', publishedAt: null, checkedAt: 1 },
    [UPDATE_ETAG_KEY]: 'W/"abc"',
  });
  const service = createUpdateService({
    storage,
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    fetchImpl: async () => answer({ status: 304, headers: { etag: 'W/"abc"' } }),
    now: () => 2000,
  });
  const result = await service.check({ force: true });
  assert.equal(result.updateInfo.version, '1.1.0', 'the release that waits is still there');
  assert.equal(storage.records[UPDATE_ETAG_KEY], 'W/"abc"');
});

test('the alarm of the worker is every six hours', () => {
  assert.equal(UPDATE_ALARM_MINUTES, 360);
  assert.equal(UPDATE_INTERVAL_MS, 30 * 60 * 1000);
});

test('the alarm is made once, and a worker that wakes again does not start it over', async () => {
  const { ensureAlarm } = await import('../src/background/update-service.js');
  const made = [];
  const alarms = { get: async () => null, create: (name, options) => made.push({ name, options }) };
  assert.equal(await ensureAlarm({ alarms }), true, 'the alarm is made when there is none');
  assert.deepEqual(made, [{ name: 'postora-update-check', options: { periodInMinutes: 360 } }]);

  // The alarm is there: the worker finds it and leaves the countdown alone.
  const second = { get: async () => ({ name: 'postora-update-check' }), create: (name, options) => made.push({ name, options }) };
  assert.equal(await ensureAlarm({ alarms: second }), false, 'the alarm that is there is not made again');
  assert.equal(made.length, 1);

  // A browser without the API gets no alarm and no crash.
  assert.equal(await ensureAlarm({ alarms: undefined }), false);
  assert.equal(await ensureAlarm({ alarms: { get: async () => null } }), false, 'an API that cannot make an alarm is not a crash');
});
