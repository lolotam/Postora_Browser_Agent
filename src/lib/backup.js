// Settings, API keys, account sign-ins and sessions as one JSON document. Chrome
// deletes an extension's storage when it is removed, so this document is what
// survives a remove-and-reinstall: as a file the user keeps, or in their Google
// Drive (drive-backup.js).

import { mergeSettings, ACCOUNT_PROVIDERS, COMPATIBLE_PRESETS, FAST_PRESETS } from './settings.js';
import { keyGroup, shareKeys } from './keys.js';
import { credentialOf } from './credentials.js';
import { ACCOUNT_STORAGE_KEYS, migrateLegacyAccounts, storeCredential } from '../providers/account-auth.js';
import { CONNECTOR_AUTH_PREFIX, readConnectors, replaceConnectors } from '../connectors/store.js';
import { normalizeConnector, secretIdentityHash, endpointHash, blankValues } from '../connectors/model.js';
import { CONNECTOR_AUTH_VERSION, writeAuthRecord, hasTokens } from '../connectors/auth-store.js';
import { exportSessions, importSessions, validateSessions } from '../sessions/store.js';
import { sanitizeSessionBody } from '../agent/redaction.js';

const FORMAT = 'browser-agent-backup';
const VERSION = 4;

const trimSlash = (url = '') => String(url).trim().replace(/\/+$/, '');

/**
 * Strips every API key from a merged settings object for a credential-free
 * cloud backup.
 */
export function stripSettingsCredentials(settings) {
  const clean = structuredClone(settings);
  clean.keys = {};
  for (const slot of [
    clean.compatible,
    clean.claude,
    clean.gemini,
    clean.kimi,
    clean.fast,
    clean.fast?.fallback,
    clean.fallback?.compatible,
    clean.fallback?.claude,
    clean.fallback?.gemini,
    clean.fallback?.kimi,
  ]) {
    if (slot && typeof slot === 'object' && 'apiKey' in slot) slot.apiKey = '';
  }
  if (clean.transcription && typeof clean.transcription === 'object') {
    clean.transcription.apiKey = '';
    if (clean.transcription.services && typeof clean.transcription.services === 'object') {
      for (const svc of Object.values(clean.transcription.services)) {
        if (svc && typeof svc === 'object' && 'apiKey' in svc) svc.apiKey = '';
      }
    }
  }
  return clean;
}

function compatibleEndpoint(slot) {
  if (!slot || typeof slot !== 'object') return '';
  if (slot.baseUrl) return trimSlash(slot.baseUrl);
  const presetUrl = COMPATIBLE_PRESETS[slot.preset]?.baseUrl;
  return presetUrl ? trimSlash(presetUrl) : '';
}

function fastEndpoint(slot) {
  if (!slot || typeof slot !== 'object') return '';
  if (slot.baseUrl) return trimSlash(slot.baseUrl);
  const presetUrl = FAST_PRESETS[slot.provider]?.baseUrl;
  return presetUrl ? trimSlash(presetUrl) : '';
}

/**
 * Preserves local API keys when restoring a backup that omitted credentials,
 * pairing a kept local key only when the restored slot points at the same
 * provider and base URL endpoint.
 */
export function preserveLocalKeysOnRestore(restoredRaw, localRaw) {
  const local = mergeSettings(localRaw ?? {});
  const raw = structuredClone(restoredRaw ?? {});
  const merged = mergeSettings(raw);

  // If the incoming backup explicitly carried any key, merge it on top of
  // endpoint-matched local keys so omitted keys are kept while provided keys win.
  const keepCompatibleSlot = (restoredSlot, localSlot, rawSlot) => {
    if (!restoredSlot || !localSlot) return;
    if (rawSlot?.apiKey) return;
    const samePreset = (restoredSlot.preset || 'custom') === (localSlot.preset || 'custom');
    const sameUrl = compatibleEndpoint(restoredSlot) === compatibleEndpoint(localSlot);
    if (samePreset && sameUrl && localSlot.apiKey) {
      restoredSlot.apiKey = localSlot.apiKey;
    } else {
      restoredSlot.apiKey = '';
    }
  };

  const keepFixedEndpointSlot = (restoredSlot, localSlot, rawSlot) => {
    if (!restoredSlot || !localSlot) return;
    if (rawSlot?.apiKey) return;
    if (localSlot.apiKey) restoredSlot.apiKey = localSlot.apiKey;
  };

  const keepFastSlot = (restoredSlot, localSlot, rawSlot) => {
    if (!restoredSlot || !localSlot) return;
    if (rawSlot?.apiKey) return;
    const sameProvider = (restoredSlot.provider || '') === (localSlot.provider || '');
    const sameUrl = fastEndpoint(restoredSlot) === fastEndpoint(localSlot);
    if (sameProvider && sameUrl && localSlot.apiKey) {
      restoredSlot.apiKey = localSlot.apiKey;
    } else {
      restoredSlot.apiKey = '';
    }
  };

  // Start with raw keys from the backup only (do not blindly copy local.keys
  // before checking whether a slot changed its baseUrl).
  merged.keys = { ...(raw.keys ?? {}) };
  for (const slot of [
    merged.compatible,
    merged.fallback?.compatible,
    merged.fast,
    merged.fast?.fallback,
  ]) {
    if (slot) slot.apiKey = '';
  }
  if (raw.compatible?.apiKey) merged.compatible.apiKey = raw.compatible.apiKey;
  if (raw.fallback?.compatible?.apiKey) merged.fallback.compatible.apiKey = raw.fallback.compatible.apiKey;
  if (raw.fast?.apiKey) merged.fast.apiKey = raw.fast.apiKey;
  if (raw.fast?.fallback?.apiKey) merged.fast.fallback.apiKey = raw.fast.fallback.apiKey;

  const mismatchedGroups = new Set();
  for (const [rSlot, lSlot, kind] of [
    [merged.compatible, local.compatible, 'compat'],
    [merged.fallback?.compatible, local.fallback?.compatible, 'compat'],
    [merged.fast, local.fast, 'fast'],
    [merged.fast?.fallback, local.fast?.fallback, 'fast'],
  ]) {
    if (!rSlot || !lSlot) continue;
    const group = keyGroup(kind === 'compat' ? rSlot.preset : rSlot.provider);
    const sameEnd = kind === 'compat'
      ? compatibleEndpoint(rSlot) === compatibleEndpoint(lSlot)
      : fastEndpoint(rSlot) === fastEndpoint(lSlot);
    if (group && !sameEnd) mismatchedGroups.add(group);
  }

  keepCompatibleSlot(merged.compatible, local.compatible, raw.compatible);
  keepCompatibleSlot(merged.fallback?.compatible, local.fallback?.compatible, raw.fallback?.compatible);
  keepFastSlot(merged.fast, local.fast, raw.fast);
  keepFastSlot(merged.fast?.fallback, local.fast?.fallback, raw.fast?.fallback);
  keepFixedEndpointSlot(merged.claude, local.claude, raw.claude);
  keepFixedEndpointSlot(merged.fallback?.claude, local.fallback?.claude, raw.fallback?.claude);
  keepFixedEndpointSlot(merged.gemini, local.gemini, raw.gemini);
  keepFixedEndpointSlot(merged.fallback?.gemini, local.fallback?.gemini, raw.fallback?.gemini);
  keepFixedEndpointSlot(merged.kimi, local.kimi, raw.kimi);
  keepFixedEndpointSlot(merged.fallback?.kimi, local.fallback?.kimi, raw.fallback?.kimi);

  if (!raw.transcription?.apiKey && local.transcription?.apiKey) {
    const sameProvider = (merged.transcription?.provider || '') === (local.transcription?.provider || '');
    const sameEndpoint = trimSlash(merged.transcription?.endpoint) === trimSlash(local.transcription?.endpoint);
    if (sameProvider && sameEndpoint) {
      merged.transcription.apiKey = local.transcription.apiKey;
    }
  }

  if (mismatchedGroups.size) {
    for (const [rSlot, kind] of [
      [merged.compatible, 'compat'],
      [merged.fallback?.compatible, 'compat'],
      [merged.fast, 'fast'],
      [merged.fast?.fallback, 'fast'],
    ]) {
      if (!rSlot) continue;
      const group = keyGroup(kind === 'compat' ? rSlot.preset : rSlot.provider);
      if (group && mismatchedGroups.has(group)) {
        rSlot.apiKey = '';
      }
    }
  }

  // Also preserve unreferenced shared provider keys from `local.keys` only for
  // groups whose active slot did not mismatch its endpoint.
  for (const [group, key] of Object.entries(local.keys ?? {})) {
    if (key && !merged.keys[group] && !mismatchedGroups.has(group)) {
      merged.keys[group] = key;
    }
  }

  return shareKeys(merged);
}

/**
 * The backup document: settings, keys, account sign-ins, connectors and, when
 * the user wants them there, the conversations.
 *
 * `includeSessions` is off where the backup leaves this computer on its own:
 * a conversation is the user's own work, and it is not uploaded unless the user
 * said so. A file the user downloads is theirs to keep, so it holds them.
 * `includeCredentials` controls whether API keys, account sign-in tokens and
 * connector keys are included (true for manual local downloads; opt-in for
 * Google Drive backups).
 */
export async function exportBackup({ includeSessions = true, includeCredentials = true } = {}) {
  // A ChatGPT sign-in from before the update is still under its old key until
  // something asks for it; the backup must not leave it out.
  await migrateLegacyAccounts();
  const stored = await chrome.storage.local.get(['settings', ...ACCOUNT_STORAGE_KEYS]);
  const merged = mergeSettings(stored.settings);
  // The list of the connectors and their sign-ins are read as one snapshot.
  const { items, auth } = await connectorSnapshot();
  const connectors = connectorMap(items);
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    settings: includeCredentials ? merged : stripSettingsCredentials(merged),
    accounts: includeCredentials ? signedInAccounts(stored) : {},
    sessions: includeSessions ? (await exportSessions()).map(({ meta, body }) => ({ meta, body: sanitizeSessionBody(body) })) : [],
    connectors: includeCredentials ? connectors : stripConnectorCredentials(connectors),
    connectorAuth: includeCredentials ? auth : {},
  };
}

/**
 * The list of the connectors and their sign-ins, read as one snapshot.
 *
 * The list is read, then the sign-ins, and then the list again: a list that
 * moved in between is read once more, so the file never holds a new list
 * with the sign-ins of the old one.
 */
async function connectorSnapshot() {
  let items = [];
  let auth = {};
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await readConnectors();
    const exported = await exportableItems(before.items);
    const records = await connectorAuthMap(exported);
    const after = await readConnectors();
    items = exported;
    auth = records;
    if (after.revision === before.revision) break;
  }
  return { items, auth };
}

/**
 * The connectors a backup holds.
 *
 * An onboarding draft is not a connector yet and stays out of the file. One
 * draft is kept: the promotion that was interrupted. The sign-in is stored
 * before the flag of the draft is cleared, so a browser that closed in
 * between leaves a connector that is signed in and is still marked as a
 * draft. Its record is read, and it is kept only when the record belongs to
 * that connector and holds a token: a record of another destination, or one
 * without a token, is not the sign-in of this connector.
 */
async function exportableItems(items) {
  const drafts = items.filter((item) => item.onboardingDraft === true);
  if (!drafts.length) return items;
  const stored = await chrome.storage.local.get(drafts.map((item) => `${CONNECTOR_AUTH_PREFIX}${item.id}`));
  const signedIn = new Set();
  for (const item of drafts) {
    const record = stored?.[`${CONNECTOR_AUTH_PREFIX}${item.id}`];
    if (!hasTokens(record)) continue;
    if (await recordBelongsTo(record, item)) signedIn.add(item.id);
  }
  return items.filter((item) => item.onboardingDraft !== true || signedIn.has(item.id));
}

/** The connectors of a backup, as a map of connector id to connector. */
function connectorMap(items) {
  const out = {};
  for (const item of items) Object.defineProperty(out, item.id, { value: item, enumerable: true, writable: true, configurable: true });
  return out;
}

/** The sign-ins of the connectors, as a map of connector id to record. */
async function connectorAuthMap(items) {
  if (!items.length) return {};
  const keys = items.map((item) => `${CONNECTOR_AUTH_PREFIX}${item.id}`);
  const stored = await chrome.storage.local.get(keys);
  const out = {};
  for (const key of keys) {
    const record = stored?.[key];
    if (record) out[key.slice(CONNECTOR_AUTH_PREFIX.length)] = record;
  }
  return out;
}

/**
 * The connectors of a backup without their secrets: the key, the header
 * values, the values of the environment variables, the query and the fragment
 * of the address, and the arguments of a local connector. The whole address of
 * a connector the user marked as secret is left out, and the file says that
 * the address has to be given again.
 */
export function stripConnectorCredentials(connectors = {}) {
  const out = {};
  for (const [id, item] of Object.entries(connectors ?? {})) {
    if (!item || typeof item !== 'object') continue;
    out[id] = stripConnector(item);
  }
  return out;
}

/** One connector without its secrets. */
function stripConnector(item) {
  const clean = structuredClone(item);
  clean.auth = {
    type: clean.auth?.type ?? 'none',
    token: '',
    headers: blankValues(clean.auth?.headers),
    env: blankValues(clean.auth?.env),
  };
  if (clean.remote) {
    if (clean.remote.secretAddress) {
      // The whole address is a secret: the file keeps none of it.
      clean.remote = { secretAddress: true, addressOmitted: true };
    } else {
      clean.remote.url = addressWithoutSecrets(clean.remote.url);
    }
  }
  if (clean.local?.args?.length) {
    // The arguments can hold a key: the file keeps none of them.
    clean.local.args = [];
    clean.local.argsOmitted = true;
  }
  return clean;
}

/** An address without its query and its fragment, where a secret can hide. */
function addressWithoutSecrets(url) {
  try {
    const parsed = new URL(String(url ?? ''));
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/** The credentials of the providers that are signed in. */
function signedInAccounts(stored) {
  const accounts = {};
  for (const provider of ACCOUNT_PROVIDERS) {
    const credential = stored[`accountAuth.${provider}`]?.credential ?? null;
    if (!credential) continue;
    accounts[provider] = credential;
  }
  return accounts;
}

/**
 * The accounts a backup file carries, whichever version it is. A version 1 file
 * held only the ChatGPT sign-in, and only when there was one: a null or missing
 * record means the provider was not signed in, and the local one is kept.
 */
export function accountsIn(data) {
  if (Number(data?.version) >= 2) {
    const { accounts } = data;
    // Every version-2 file has an accounts object, empty when nobody signed in.
    if (accounts !== undefined && (accounts === null || typeof accounts !== 'object' || Array.isArray(accounts))) {
      throw new Error('This backup is damaged: its sign-ins cannot be read.');
    }
    return normaliseAccounts(accounts);
  }
  const credential = credentialOf(data?.chatgptAuth);
  return credential ? { chatgpt: credential } : {};
}

/**
 * The connectors of a file, whichever version it is. A file of version 3 has
 * no connectors and leaves the list of this computer alone.
 */
export function connectorsIn(data) {
  if (Number(data?.version) < 4) return null;
  const connectors = data.connectors;
  if (connectors === undefined || connectors === null) return null;
  if (typeof connectors !== 'object' || Array.isArray(connectors)) {
    throw new Error('This backup is damaged: its connectors cannot be read.');
  }
  return connectors;
}

/** The accounts of a file, in a fixed order and without the local generation. */
export function normaliseAccounts(accounts = {}) {
  const out = {};
  for (const provider of ACCOUNT_PROVIDERS) {
    const credential = credentialOf(accounts[provider]);
    if (credential) out[provider] = credential;
  }
  return out;
}

/**
 * The connector sign-ins of a file, without the local generation. The
 * generation moves on every sign-in, while the sign-in itself is what a
 * refresh changes.
 */
export function normaliseConnectorAuth(auth = {}) {
  const out = {};
  for (const [id, record] of Object.entries(auth ?? {})) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const { generation, ...rest } = record;
    out[id] = rest;
  }
  return out;
}

/** Restores a file from exportBackup; returns the restored settings. */
export async function importBackup(data, { preserveLocalCredentials = false } = {}) {
  if (data?.format !== FORMAT) throw new Error('This file is not a Postora Browser Agent backup.');
  if (!(data.version <= VERSION)) throw new Error(`This backup was made by a newer version of Postora Browser Agent (format ${data.version}).`);
  // Read everything first: a damaged file must leave the local settings alone.
  const accounts = accountsIn(data);
  const sessions = Number(data.version) >= 3 ? validateSessions(data.sessions) : [];
  const connectors = connectorsIn(data);
  // The revision of the list of this computer, taken before anything is written.
  const revision = (await readConnectors()).revision;
  let nextSettings;
  if (preserveLocalCredentials) {
    const { settings: localSettings } = await chrome.storage.local.get('settings');
    nextSettings = preserveLocalKeysOnRestore(data.settings ?? {}, localSettings);
  } else {
    nextSettings = mergeSettings(data.settings ?? {});
  }
  const values = { settings: nextSettings };
  await chrome.storage.local.set(values);
  await restoreAccounts(accounts);
  await importSessions(sessions);
  await restoreConnectors(connectors, { preserveLocalCredentials, auth: data.connectorAuth ?? {}, revision });
  return values.settings;
}

/**
 * Restores the connectors of a file. Every connector comes back off and
 * un-approved; the tool preferences are kept and their aliases are derived
 * again. A secret of this computer is kept only for the connector it was made
 * for: the same destination, down to the last part of the address.
 *
 * The revision of the local list is read before anything else is written, so
 * a connector changed while the restore runs is not overwritten.
 */
async function restoreConnectors(connectors, { preserveLocalCredentials, auth, revision }) {
  if (!connectors) return;
  const local = await readConnectors();
  const expected = Number.isSafeInteger(revision) ? revision : local.revision;
  const pairs = [];
  for (const [key, entry] of Object.entries(connectors)) {
    // The key of the map and the id of the row are one: a file where they
    // differ is damaged, and no credential decision is taken on it.
    if (!entry || typeof entry !== 'object' || entry.id !== key) continue;
    const localItem = local.items.find((other) => other.id === key) ?? null;
    const restored = await restoredConnector(entry, localItem, { preserveLocalCredentials });
    if (restored) pairs.push({ ...restored, localItem });
  }
  // A file whose connectors are all unreadable must not wipe the list of this
  // computer: only a file that really holds none may empty it.
  if (Object.keys(connectors).length > 0 && pairs.length === 0) {
    console.warn('The connectors of the backup could not be read; the local list was kept.');
    return;
  }
  try {
    // The list is written through the store, so the revision moves on like any
    // other change and a list that moved meanwhile is not overwritten.
    await replaceConnectors(pairs.map((pair) => pair.item), { revision: expected });
  } catch (error) {
    if (error?.code !== 'conflict') throw error;
    // The list changed while the file was coming down: the list of this
    // computer stays as the user left it.
    console.warn('The connector list changed while the backup was restoring; the local list was kept.');
    return;
  }
  await restoreConnectorAuth(auth, pairs, { preserveLocalCredentials });
}

/**
 * One connector of a file, as it comes back: off, un-approved, with the tool
 * preferences of the file and their aliases derived again.
 *
 * `fromLocal` says that the address came from this computer, or that there is
 * none: a credential of the file is then not paired with a destination the
 * file did not name.
 */
async function restoredConnector(raw, localItem, { preserveLocalCredentials }) {
  const item = normalizeConnector({ ...raw, enabled: false, pinned: {}, onboardingDraft: false });
  if (!item) return null;
  // The list every preference came from is kept, so a tool that changed its
  // meaning does not inherit the mark.
  const reference = typeof raw?.pinned?.fingerprint === 'string' ? raw.pinned.fingerprint : '';
  for (const pref of Object.values(item.toolPrefs)) {
    if (!pref.reference) pref.reference = reference;
  }
  let fromLocal = false;
  // A file that left the address out must not wipe the address this computer
  // already has for the same connector. The address is not a credential, so
  // this holds for every restore. The mark that the address is a secret stays
  // the file's, and the credentials of the file are not paired with an
  // address the file did not name.
  if (item.kind === 'remote' && item.remote?.addressOmitted && localItem?.remote?.url) {
    item.remote = { ...structuredClone(localItem.remote), ...(item.remote.secretAddress ? { secretAddress: true } : {}) };
    item.auth = structuredClone(localItem.auth);
    fromLocal = true;
  } else if (item.kind === 'remote' && item.remote?.addressOmitted) {
    // Nothing names the destination, so no credential is kept for it.
    item.auth = { type: item.auth.type, token: '', headers: {}, env: {} };
    fromLocal = true;
  }
  // The key of the file is the user's own and travels with its connector. A
  // key of this computer is kept only for the same destination and the same
  // sign-in method.
  if (!fromLocal && preserveLocalCredentials && localItem && !hasSecret(item.auth) && hasSecret(localItem.auth)
    && item.auth.type === localItem.auth.type) {
    if (await sameDestination(item, localItem)) item.auth = structuredClone(localItem.auth);
  }
  return { item, fromLocal };
}

/**
 * The sign-ins of the connectors.
 *
 * A record in the file is the user's own and is written as it is, when the
 * connector it belongs to is really in the list, the address is the file's
 * own, and the record belongs to that connector: the list and the record are
 * written in two steps, and the binding of the record is what tells them
 * apart. A record that does not match is dropped.
 *
 * A record of this computer is kept only for the connector it was made for,
 * and is dropped when the destination changed.
 */
async function restoreConnectorAuth(auth, pairs, { preserveLocalCredentials }) {
  const records = auth && typeof auth === 'object' && !Array.isArray(auth) ? auth : {};
  for (const { item, localItem, fromLocal } of pairs) {
    const key = `${CONNECTOR_AUTH_PREFIX}${item.id}`;
    const record = Object.hasOwn(records, item.id) ? records[item.id] : null;
    if (!fromLocal && record && typeof record === 'object' && !Array.isArray(record)) {
      if (await recordBelongsTo(record, item)) {
        await writeAuthRecord(item.id, record);
      } else {
        await chrome.storage.local.remove(key);
      }
      continue;
    }
    const stored = await chrome.storage.local.get(key);
    const local = stored?.[key];
    if (!local) continue;
    if (preserveLocalCredentials && localItem && await sameDestination(item, localItem)) continue;
    await chrome.storage.local.remove(key);
  }
}

/**
 * True when a sign-in record belongs to the connector it is restored with.
 *
 * The record carries the version of its own shape, the id of the connector
 * and the identity of the endpoint it was made for. A record that does not
 * match is of another connector, or of an older shape, and it is of no use
 * here.
 */
async function recordBelongsTo(record, item) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (record.version !== CONNECTOR_AUTH_VERSION) return false;
  if (record.connectorId !== item.id) return false;
  return record.endpointHash === await endpointHash(item);
}

/** True when two connectors point at the same place, down to the last part of the address. */
async function sameDestination(a, b) {
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  // A destination the file left out is not a destination: two of them are
  // not the same place.
  if (a.remote?.addressOmitted || b.remote?.addressOmitted) return false;
  if (a.local?.argsOmitted || b.local?.argsOmitted) return false;
  return await secretIdentityHash(a) === await secretIdentityHash(b);
}

/** True when a sign-in holds something secret. */
function hasSecret(auth) {
  if (!auth) return false;
  if (auth.token) return true;
  if (Object.values(auth.headers ?? {}).some(Boolean)) return true;
  if (Object.values(auth.env ?? {}).some(Boolean)) return true;
  return false;
}

/**
 * The sign-ins of the file, per provider. A provider in the file replaces the
 * local record (through its queue, so the generation moves on); a provider that
 * is not in it keeps the local one. There are no tombstones: a backup never
 * signs a provider out.
 */
async function restoreAccounts(accounts) {
  for (const provider of ACCOUNT_PROVIDERS) {
    const credential = accounts[provider];
    if (!credential) continue;
    await storeCredential(provider, credential);
  }
}
