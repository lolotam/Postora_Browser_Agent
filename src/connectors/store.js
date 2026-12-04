// The list of connectors, in its own storage key.
//
// The key holds { revision, version, items } and the short list of the ids and
// slugs of the connectors that were removed. Every write moves the revision
// on, and a change to one connector is written with a compare-and-set on it:
// a panel that read the list before another panel changed it is refused, so an
// old draft can never bring back a connector that was removed or switch one
// that another panel switched off.
//
// The Settings save never writes this key. The ordinary settings object is
// replaced as a whole, so a panel holding an old draft would bring back what
// another panel had just changed.
//
// The stored items are kept as they are, and the list a caller reads is the
// clean one (see connectors/model.js). A file that carries a field the design
// does not know therefore never puts it into the model, and a change of one
// connector never rewrites the others.
//
// The rows a read does not show are dropped by the next write, and the user
// is not told about them: a row the page cannot read has no name to show,
// and a count of rows nobody can see is noise. The list the user sees is
// therefore always the list that is stored.

import {
  cleanAccountEmail,
  cleanName,
  endpointHash,
  secretIdentityHash,
  findByName,
  keepFirst,
  validId,
  newConnectorId,
  normalizeConnectors,
  normalizeConnector,
  normalizePinned,
  normalizeToolModes,
  normalizeToolPrefs,
  slugFor,
  blankValues,
} from './model.js';
import { CONNECTOR_AUTH_PREFIX, deleteAuthRecord } from './auth-store.js';

/** The storage key the list of connectors lives under. */
export const CONNECTORS_KEY = 'connectors';

/** The prefix of the storage key a connector sign-in lives under. */
export { CONNECTOR_AUTH_PREFIX };

/** The shape of the record in that key. */
export const CONNECTORS_VERSION = 1;

/** How many removed connectors are remembered, so their ids stay unused. */
const TOMBSTONE_LIMIT = 500;

/** How many times a new id is drawn before the store gives up. */
const ID_TRIES = 10;

/**
 * Whether this build can run a local connector. The store build has no native
 * host, so a local connector stays inert there. The first entry is the private
 * build: the packaging step removes it, so the store build reads the second.
 */
const LOCAL_CAN_RUN = [
  // @store-strip-start
  true,
  // @store-strip-end
  false,
][0];

/** A change the store refused. The code says why, so the panel can show it. */
export class ConnectorStoreError extends Error {
  constructor(message, { code = 'invalid' } = {}) {
    super(message);
    this.name = 'ConnectorStoreError';
    this.code = code;
  }
}

// One write at a time in this panel, and one at a time across panels: the Web
// Locks API is shared by every page and the service worker of the extension,
// where a queue in one module is not.
const LOCK_NAME = 'postora-connectors';
let queue = Promise.resolve();

/** Runs `task` after every earlier write, here and in any other panel. */
function serial(task) {
  const locked = () => (globalThis.navigator?.locks?.request
    ? globalThis.navigator.locks.request(LOCK_NAME, task)
    : task());
  const run = queue.then(locked);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * The list of connectors as it is now, with the revision a later change has
 * to name.
 */
export async function readConnectors() {
  const record = await readRaw();
  return { revision: record.revision, version: record.version, items: normalizeConnectors(record.items) };
}

/**
 * Adds a connector. The id and the slug are ones no other connector has and
 * that no removed connector had, the name has to be free, and the write moves
 * the revision on.
 */
export async function addConnector(draft) {
  return serial(async () => {
    const record = await readRaw();
    const item = buildItem(draft, record);
    // The email of the account is written with the connector itself, so a
    // connector never exists for a moment without the one the user typed.
    const accountEmail = cleanAccountEmail(draft?.accountEmail);
    const raw = accountEmail !== undefined && accountEmail !== '' ? { ...item, accountEmail } : item;
    record.items = [...record.items, raw];
    const saved = await writeRaw(record);
    return { revision: saved.revision, item };
  });
}

/**
 * Changes one connector. The revision the caller read has to be the one that
 * is stored now, or the change is refused.
 *
 * `guard` is an optional check that runs while the write lock is held, right
 * before the record is written. The caller uses it to be sure that what it
 * showed the user is still what it is about to save: a guard that throws
 * leaves the list exactly as it was.
 */
export async function updateConnector(id, patch, { revision, guard } = {}) {
  return serial(() => updateItem(id, patch, revision, guard));
}

/** Switches one connector on or off, with the same compare-and-set. */
export async function setConnectorEnabled(id, enabled, { revision } = {}) {
  const patch = enabled === true ? { enabled: true, onboardingDraft: false } : { enabled: false };
  return serial(() => updateItem(id, patch, revision));
}

/**
 * Removes one connector and keeps its id and its slug, so neither is ever
 * given out again. Its sign-in goes with it: the record of a connector that
 * is gone is a secret of nothing.
 */
export async function removeConnector(id, { revision, guard } = {}) {
  return serial(async () => {
    const record = await readRaw();
    assertRevision(record, revision);
    const index = record.items.findIndex((item) => item?.id === id);
    if (index === -1) throw new ConnectorStoreError('This connector is gone.', { code: 'not-found' });
    const removed = record.items[index];
    if (guard) await guard(removed);
    record.items = record.items.filter((item) => item?.id !== id);
    record.tombstones = addTombstone(record.tombstones, removed);
    const saved = await writeRaw(record);
    await deleteAuthRecord(id);
    return { revision: saved.revision };
  });
}

/**
 * Replaces the whole list, as a restore of a backup does. It goes through the
 * same writer as every other change and moves the revision on, so the list
 * has one revision contract. The revision the caller read has to be the one
 * that is stored now: a change made while a file was coming down is not
 * overwritten.
 */
export async function replaceConnectors(items, { revision } = {}) {
  return serial(async () => {
    const record = await readRaw();
    assertRevision(record, revision);
    // Only the rows a read shows are kept, so a malformed one never reaches
    // the list and a hidden duplicate cannot come back.
    const kept = keepFirst(items).map((entry) => entry.raw);
    // A connector the restore drops is removed like any other: its id and its
    // slug are never given out again.
    const dropped = [];
    for (const old of record.items) {
      if (old && !kept.some((entry) => entry?.id === old.id)) {
        record.tombstones = addTombstone(record.tombstones, old);
        dropped.push(old.id);
      }
    }
    record.items = kept;
    const saved = await writeRaw(record);
    // The sign-ins of the connectors that are gone go with them: a record of
    // a connector that is not in the list is a secret of nothing.
    for (const id of dropped) await deleteAuthRecord(id);
    return { revision: saved.revision, items: normalizeConnectors(record.items) };
  });
}

/** The stored record, as it is, without cleaning it. */
async function readRaw() {
  const stored = await chrome.storage.local.get(CONNECTORS_KEY);
  const record = stored?.[CONNECTORS_KEY];
  return {
    revision: Number.isSafeInteger(record?.revision) && record.revision >= 0 ? record.revision : 0,
    version: Number.isFinite(record?.version) ? record.version : CONNECTORS_VERSION,
    // Only the rows a read shows are kept, so a row that is hidden today
    // cannot appear tomorrow after the row beside it is changed.
    items: keepFirst(record?.items).map((entry) => entry.raw),
    tombstones: normalizeTombstones(record?.tombstones),
  };
}

/** Writes the record and moves the revision on. */
async function writeRaw(record) {
  const next = {
    revision: record.revision + 1,
    version: CONNECTORS_VERSION,
    items: record.items,
    tombstones: record.tombstones,
  };
  await chrome.storage.local.set({ [CONNECTORS_KEY]: next });
  return next;
}

/** The change of one connector, with the compare-and-set on the revision. */
async function updateItem(id, patch, revision, guard) {
  const record = await readRaw();
  assertRevision(record, revision);
  const index = record.items.findIndex((item) => item?.id === id);
  if (index === -1) throw new ConnectorStoreError('This connector is gone.', { code: 'not-found' });
  const current = record.items[index];
  // The caller checks what it showed while the lock is held, so a list that
  // changed in the meantime is refused before anything is written.
  if (guard) await guard(current);
  // The id, the slug and the kind of a connector are fixed: a change never
  // turns a remote connector into a local one.
  const shown = normalizeConnector(current);
  const next = { ...current, ...patch, id: current.id, kind: current.kind, slug: shown.slug };
  // The email of the account is kept as it is: an empty one says that the
  // user cleared it, and a change that names none leaves the stored one
  // alone. A value that is not a string takes the email away.
  if (Object.hasOwn(patch, 'accountEmail')) {
    const email = cleanAccountEmail(patch.accountEmail);
    if (email === undefined) delete next.accountEmail;
    else next.accountEmail = email;
  }
  if (Object.hasOwn(patch, 'onboardingDraft')) {
    if (patch.onboardingDraft === true) next.onboardingDraft = true;
    else delete next.onboardingDraft;
  }
  // The modes of the tools are written as they come, with anything that is
  // not one of the four modes taken out.
  if (Object.hasOwn(patch, 'toolModes')) next.toolModes = normalizeToolModes(patch.toolModes);
  // A pin that comes with a change is written in the shape the model reads.
  if (Object.hasOwn(patch, 'pinned')) next.pinned = normalizePinned(patch.pinned);
  if (patch.remote !== undefined && current.kind !== 'remote') {
    throw new ConnectorStoreError('This connector is not remote.', { code: 'invalid' });
  }
  if (patch.local !== undefined && current.kind !== 'local') {
    throw new ConnectorStoreError('This connector is not local.', { code: 'invalid' });
  }
  if (patch.kind !== undefined && patch.kind !== current.kind) {
    throw new ConnectorStoreError('The kind of a connector never changes.', { code: 'invalid' });
  }
  if (patch.name !== undefined) {
    const name = cleanName(patch.name);
    if (!name) throw new ConnectorStoreError('A connector needs a name.', { code: 'invalid' });
    if (findByName(normalizeConnectors(record.items), name, current.id)) {
      throw new ConnectorStoreError('Another connector has this name.', { code: 'duplicate-name' });
    }
    next.name = name;
  }
  // A new address, command or sign-in method is a new destination: the
  // approval of the old tool list does not carry over, the key of the old
  // one is of no use here, and the sign-in of the old one goes with it.
  const after = normalizeConnector(next);
  const destinationChanged = Boolean(after)
    && ((await endpointHash(shown)) !== (await endpointHash(after))
      // The query is part of what a key is bound to.
      || (await secretIdentityHash(shown)) !== (await secretIdentityHash(after))
      || shown.auth.type !== after.auth.type);
  if (destinationChanged) {
    next.pinned = {};
    // The modes of the tools belonged to the tools of the old destination:
    // a tool of the new one is not the tool the user chose a mode for.
    delete next.toolModes;
    // And so do the preferences: a choice that was made for the tools of
    // the old destination is no choice for the tools of the new one.
    next.toolPrefs = {};
    // New credentials in the same change are the user's own and stay; only
    // the old ones are blanked.
  }
  if (destinationChanged && patch.auth === undefined) {
    next.auth = {
      ...(next.auth ?? {}),
      token: '',
      headers: blankValues(next.auth?.headers),
      env: blankValues(next.auth?.env),
    };
  }
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  // A connector restored without its arguments or its address is not ready:
  // it cannot be switched on until the user gives them again.
  if (next.enabled && (next.local?.argsOmitted || next.remote?.addressOmitted)) {
    throw new ConnectorStoreError('This connector needs its address or arguments again before it is switched on.', { code: 'incomplete' });
  }
  if (next.enabled && current.kind === 'local' && !LOCAL_CAN_RUN) {
    throw new ConnectorStoreError('A local connector needs the private build.', { code: 'inert' });
  }
  // The alias of a tool is derived again, so one that came from a file is
  // never trusted. The list a preference came from is kept, so a change of
  // one tool does not drop the mark of the others. A new destination is no
  // change of one tool: nothing of the old destination is kept.
  if (patch.toolPrefs !== undefined) next.toolPrefs = normalizeToolPrefs(patch.toolPrefs, current.slug, destinationChanged ? {} : current.toolPrefs);
  // A change that leaves the connector incomplete is refused, so a broken
  // item never reaches the list.
  const clean = normalizeConnector(next);
  if (!clean) throw new ConnectorStoreError('This connector is not complete.', { code: 'invalid' });
  record.items = [...record.items.slice(0, index), next, ...record.items.slice(index + 1)];
  const saved = await writeRaw(record);
  // The sign-in of the old destination is dropped once the change is written,
  // so a sign-out that comes late cannot keep a record of another server.
  if (destinationChanged) await deleteAuthRecord(current.id);
  return { revision: saved.revision, item: clean };
}

/** The item of a new connector, with an id and a slug of its own. */
function buildItem(draft, record) {
  const name = cleanName(draft?.name);
  if (!name) throw new ConnectorStoreError('A connector needs a name.', { code: 'invalid' });
  if (findByName(normalizeConnectors(record.items), name)) {
    throw new ConnectorStoreError('Another connector has this name.', { code: 'duplicate-name' });
  }
  const kind = draft?.kind === 'local' ? 'local' : 'remote';
  if (kind === 'local' && !LOCAL_CAN_RUN) {
    throw new ConnectorStoreError('A local connector needs the private build.', { code: 'inert' });
  }
  const wanted = typeof draft?.slug === 'string' ? draft.slug.trim() : '';
  let id = freshId(draft?.id, record);
  let slug = wanted ? freshSlug(wanted, record) : slugFor(name, id);
  // A generated slug ends with four characters of the id: the id is drawn
  // again while the slug clashes, unless the caller chose the id.
  for (let tries = 0; !wanted && usedSlug(slug, record) && !draft?.id && tries < ID_TRIES; tries += 1) {
    id = freshId('', record);
    slug = slugFor(name, id);
  }
  if (usedSlug(slug, record)) throw new ConnectorStoreError('This connector slug is already used.', { code: 'slug-used' });
  const item = normalizeConnector({
    id,
    name,
    kind,
    enabled: false,
    remote: kind === 'remote' ? remoteBody(draft?.remote) : null,
    local: kind === 'local' ? { ...draft?.local } : null,
    auth: draft?.auth ?? {},
    // A new connector is never approved: the user approves its tools.
    pinned: {},
    toolPrefs: draft?.toolPrefs ?? {},
    ...(draft?.onboardingDraft === true ? { onboardingDraft: true } : {}),
    slug,
    createdAt: Number.isFinite(draft?.createdAt) ? draft.createdAt : Date.now(),
  });
  if (!item) throw new ConnectorStoreError('This connector is not complete.', { code: 'invalid' });
  return item;
}

/**
 * The address of a new connector, with the mark of the user that the whole
 * address is a secret.
 */
function remoteBody(remote) {
  const body = { url: remote?.url };
  if (remote?.secretAddress === true) body.secretAddress = true;
  return body;
}

/** The id of a new connector: one that is free, and one that was never used. */
function freshId(candidate, record) {
  const wanted = typeof candidate === 'string' ? candidate.trim() : '';
  if (wanted) {
    if (!validId(wanted)) throw new ConnectorStoreError('This connector id is not usable.', { code: 'invalid' });
    if (usedId(wanted, record)) throw new ConnectorStoreError('This connector id is already used.', { code: 'id-used' });
    return wanted;
  }
  for (let tries = 0; tries < ID_TRIES; tries += 1) {
    const id = newConnectorId();
    if (!usedId(id, record)) return id;
  }
  throw new ConnectorStoreError('No free connector id was found.', { code: 'id-used' });
}

/** The slug of a new connector: one that is free, and one that was never used. */
function freshSlug(candidate, record) {
  if (!/^[a-z0-9_]{1,40}$/.test(candidate)) throw new ConnectorStoreError('This connector slug is not usable.', { code: 'invalid' });
  if (usedSlug(candidate, record)) throw new ConnectorStoreError('This connector slug is already used.', { code: 'slug-used' });
  return candidate;
}

/** True when the id is taken by a connector or belonged to a removed one. */
function usedId(id, record) {
  return record.items.some((item) => item?.id === id) || record.tombstones.ids.includes(id);
}

/** True when the slug is taken by a connector or belonged to a removed one. */
function usedSlug(slug, record) {
  return record.items.some((item) => item?.slug === slug) || record.tombstones.slugs.includes(slug);
}

/** The write is refused when the list moved on since the caller read it. */
function assertRevision(record, revision) {
  if (!Number.isFinite(revision) || record.revision !== revision) {
    throw new ConnectorStoreError('The connector list changed; read it again.', { code: 'conflict' });
  }
}

/** The ids and the slugs of the removed connectors, and the newest ones. */
function addTombstone(tombstones, removed) {
  const ids = [...new Set([...tombstones.ids, removed?.id].filter(Boolean))].slice(-TOMBSTONE_LIMIT);
  const slugs = [...new Set([...tombstones.slugs, removed?.slug].filter(Boolean))].slice(-TOMBSTONE_LIMIT);
  return { ids, slugs };
}

/** The stored list of removed ids and slugs. */
function normalizeTombstones(raw) {
  const ids = Array.isArray(raw?.ids) ? raw.ids.filter((id) => typeof id === 'string') : [];
  const slugs = Array.isArray(raw?.slugs) ? raw.slugs.filter((slug) => typeof slug === 'string') : [];
  return { ids: ids.slice(-TOMBSTONE_LIMIT), slugs: slugs.slice(-TOMBSTONE_LIMIT) };
}
