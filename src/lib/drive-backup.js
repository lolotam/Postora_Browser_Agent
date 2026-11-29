// The settings backup kept in the user's own Google Drive, in the hidden
// appDataFolder that only this OAuth client can see. Chrome deletes an extension's
// storage when it is removed; this copy is what comes back after a reinstall and
// a Google sign-in. It is a backup, not sync: each change uploads this computer's
// settings, and a restore is automatic only on a fresh install.

import {
  accountsIn,
  exportBackup,
  importBackup,
  normaliseAccounts,
  normaliseConnectorAuth,
  stripConnectorCredentials,
  stripSettingsCredentials,
} from './backup.js';
import { ACCOUNT_STORAGE_KEYS } from '../providers/account-auth.js';
import { CONNECTOR_AUTH_PREFIX, CONNECTORS_KEY } from '../connectors/store.js';
import { googleAccessToken } from './google-account.js';
import { mergeSettings } from './settings.js';

const FILE_NAME = 'browser-agent-backup.json';
const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const STATE_KEY = 'driveBackup'; // { fileId, at, hash, error }
export const DRIVE_CREDENTIALS_CONSENT_KEY = 'driveBackupIncludeCredentials';

export async function getDriveCredentialsConsent() {
  const stored = await chrome.storage.local.get(DRIVE_CREDENTIALS_CONSENT_KEY);
  return stored?.[DRIVE_CREDENTIALS_CONSENT_KEY] === true;
}

export async function setDriveCredentialsConsent(include, { getToken = null } = {}) {
  const next = include === true;
  await chrome.storage.local.set({ [DRIVE_CREDENTIALS_CONSENT_KEY]: next });
  if (!next && typeof getToken === 'function') {
    await backUpToDrive({ getToken, force: true });
  }
  return next;
}

async function drive(token, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  const error = new Error(`Google Drive: ${body.error?.message ?? `HTTP ${res.status}`}`);
  error.status = res.status;
  throw error;
}

export async function findBackupFile(token) {
  const query = new URLSearchParams({ spaces: 'appDataFolder', q: `name='${FILE_NAME}'`, fields: 'files(id,modifiedTime)' });
  const { files = [] } = await (await drive(token, `${FILES}?${query}`)).json();
  return files[0] ?? null;
}

async function readBackupFile(token, id) {
  return (await drive(token, `${FILES}/${id}?alt=media`)).json();
}

/** Writes the backup into the file `id`, creating the file when there is none (or it was removed); returns its id. */
async function writeBackupFile(token, data, id) {
  const fileId = id ?? (await (await drive(token, FILES, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: FILE_NAME, parents: ['appDataFolder'] }),
  })).json()).id;
  try {
    await drive(token, `${UPLOAD}/${fileId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  } catch (err) {
    if (err.status === 404 && id) return writeBackupFile(token, data, null);
    // Metadata creation already succeeded. Retain that ID if its first media
    // upload fails, so retry updates it instead of leaving empty duplicates.
    if (!id) err.backupFileId = fileId;
    throw err;
  }
  return fileId;
}

/**
 * Settings, the signed-in accounts, the connectors and the conversations,
 * without the export time, so unchanged settings hash the same. The local generation is left out: it moves on every
 * sign-in, while the credential itself is what a refresh changes. A session's
 * `updatedAt` is left out too: opening a panel or moving a tab group touches it
 * with nothing in the conversation changed, and that must not upload the backup again.
 *
 * The sessions are sorted by their id before they are hashed. Their order on its own
 * comes from `updatedAt`, which every save moves, so two backups of the same
 * conversations in a different order would hash differently and upload again for
 * nothing. The id is the one thing about a session that does not move.
 *
 * The connectors and their sign-ins are part of the hash, so a new connector, a
 * turned off one, a rotated token or a sign-out reach the file.
 */
async function backupHash(data) {
  const sessions = (data.sessions ?? [])
    .map(({ meta, body }) => ({ meta: { ...meta, updatedAt: 0 }, body }))
    .sort((a, b) => (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
  const bytes = new TextEncoder().encode(JSON.stringify([
    data.settings,
    normaliseAccounts(data.accounts),
    sessions,
    data.connectors ?? {},
    normaliseConnectorAuth(data.connectorAuth),
  ]));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function driveBackupState() {
  return (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] ?? {};
}

/**
 * True when a storage change means that the backup in Drive is out of date:
 * the settings, the conversations, the connectors, a sign-in of a connector, a
 * sign-in of an account, or the consent itself.
 *
 * A sign-in of a connector lives in a key of its own, so those keys are
 * watched one at a time: a rotated token and a sign-out have to reach the
 * file as well.
 */
export function backupWatches(changes = {}) {
  return Boolean(
    changes.settings
    || changes.sessions
    || changes[DRIVE_CREDENTIALS_CONSENT_KEY]
    || changes[CONNECTORS_KEY]
    || ACCOUNT_STORAGE_KEYS.some((key) => changes[key])
    || Object.keys(changes).some((key) => key.startsWith(CONNECTOR_AUTH_PREFIX))
  );
}

async function saveState(state) {
  await chrome.storage.local.set({ [STATE_KEY]: state });
  return state;
}

// A manual backup, a change-triggered one and a restore must not overlap: an older
// upload finishing last would overwrite newer settings in Drive, and two first
// uploads would create two files.
let queue = Promise.resolve();
function serial(operation) {
  const run = queue.then(operation);
  queue = run.catch(() => {});
  return run;
}

/**
 * Uploads the current settings unless Drive already has them. Manual backups
 * force a real write even when unchanged. A failure is kept
 * in the state (shown in the account menu) rather than thrown, since this runs
 * on its own after every settings change.
 *
 * The conversations are in the backup only when the user asked for them: this
 * backup leaves the computer on its own, and a task history is the user's own
 * work. The file the user downloads is theirs to keep, so it holds them.
 */
export function backUpToDrive({ getToken = googleAccessToken, force = false } = {}) {
  return serial(() => upload(getToken, force));
}

async function upload(getToken, force = false) {
  const stored = await chrome.storage.local.get(['settings', DRIVE_CREDENTIALS_CONSENT_KEY]);
  const includeSessions = mergeSettings(stored.settings).backupChats === true;
  const includeCredentials = stored[DRIVE_CREDENTIALS_CONSENT_KEY] === true;
  const data = await exportBackup({ includeSessions, includeCredentials });
  const hash = await backupHash(data);
  const state = await driveBackupState();
  if (!force && state.hash === hash && !state.error) return state;
  try {
    const token = await getToken();
    const fileId = await writeBackupFile(token, data, state.fileId ?? (await findBackupFile(token))?.id);
    return saveState({ fileId, at: Date.now(), hash, error: null });
  } catch (err) {
    return saveState({ ...state, ...(err.backupFileId ? { fileId: err.backupFileId } : {}), error: err.message });
  }
}

/**
 * True when this install has nothing a restore would overwrite: no account
 * sign-in, no stored key of any provider, no model chosen in any slot, no
 * connector and no connector sign-in.
 */
export function isFreshSetup({ settings, accounts, connectors, connectorAuth }) {
  const signedIn = Object.values(accounts ?? {}).some(Boolean);
  // Any key of any provider is existing state, the Anthropic one included.
  const storedKeys = Object.values(settings.keys ?? {}).some(Boolean);
  const slotKeys = [
    settings.compatible, settings.fallback?.compatible, settings.fast, settings.fast?.fallback,
    settings.claude, settings.fallback?.claude,
    settings.gemini, settings.fallback?.gemini, settings.kimi, settings.fallback?.kimi,
  ].map((slot) => slot?.apiKey);
  const models = [
    settings.chatgpt?.model, settings.claude?.model, settings.grok?.model,
    settings.fallback?.chatgpt?.model, settings.fallback?.claude?.model, settings.fallback?.grok?.model,
    settings.gemini?.model, settings.kimi?.model,
    settings.fallback?.gemini?.model, settings.fallback?.kimi?.model,
  ];
  // A connector, and a sign-in of one, are existing state as well: signing in
  // to Google must not replace them with an older copy of the file.
  const hasConnectors = Object.keys(connectors ?? {}).length > 0;
  const hasConnectorCredentials = Object.values(connectorAuth ?? {}).some(Boolean);
  return !signedIn && !storedKeys && !slotKeys.some(Boolean) && !models.some(Boolean)
    && !hasConnectors && !hasConnectorCredentials;
}

/** Restores the Drive backup; returns the restored settings. */
export function restoreFromDrive({ getToken = googleAccessToken } = {}) {
  return serial(() => restore(getToken));
}

/**
 * Restores the backup in Drive. `beforeCommit` is asked once more right
 * before the restore writes: the profile may have been set up while the file
 * was coming down, and a restore must not replace it. It returns null when
 * there is nothing to restore.
 */
async function restore(getToken, { beforeCommit = null } = {}) {
  const token = await getToken();
  const file = await findBackupFile(token);
  if (!file) throw new Error('There is no backup in Google Drive yet.');
  const data = await readBackupFile(token, file.id);
  if (beforeCommit && !(await beforeCommit())) return null;
  const settings = await importBackup(data, { preserveLocalCredentials: true });
  const includeCredentials = await getDriveCredentialsConsent();
  // Records what Drive holds under this profile's credential-inclusion rule, so
  // restoring does not upload it straight back; a local sign-in or key the file
  // lacks (and the import keeps) still gets uploaded when credential consent is on.
  const mergedRemote = mergeSettings(data.settings ?? {});
  const held = {
    settings: includeCredentials ? mergedRemote : stripSettingsCredentials(mergedRemote),
    accounts: includeCredentials ? accountsIn(data) : {},
    sessions: data.sessions ?? [],
    connectors: includeCredentials ? (data.connectors ?? {}) : stripConnectorCredentials(data.connectors ?? {}),
    connectorAuth: includeCredentials ? (data.connectorAuth ?? {}) : {},
  };
  await saveState({ fileId: file.id, at: Date.parse(file.modifiedTime) || Date.now(), hash: await backupHash(held), error: null });
  return settings;
}

/**
 * Right after sign-in: a fresh install gets its settings back; an install that is
 * already set up keeps them and is told a backup exists; with no backup yet, the
 * first one is made.
 */
export function afterGoogleSignIn({ getToken = googleAccessToken } = {}) {
  return serial(async () => {
    await saveState({}); // the state names a file in the previous account's Drive
    const file = await findBackupFile(await getToken());
    if (!file) return { backup: await upload(getToken) };
    if (!(await freshSetup())) return { available: file.modifiedTime };
    // The profile is asked once more before the restore writes: a connector
    // that was set up while the file was coming down is not overwritten.
    const restored = await restore(getToken, { beforeCommit: freshSetup });
    if (!restored) return { available: file.modifiedTime };
    return { restored };
  });
}

/** True when this install has nothing a restore would overwrite. */
async function freshSetup() {
  return isFreshSetup(await exportBackup({ includeSessions: false }));
}
