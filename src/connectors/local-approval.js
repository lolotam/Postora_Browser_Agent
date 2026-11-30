// The approval of a local connector, in its own storage key.
//
// Every local connector has one key of its own, so two connectors never
// overwrite each other's approval. The record holds the program the user
// approved, the hash of its file, the hash of the command and the time of
// the approval.
//
// The record is not part of a backup: a file that comes back carries no
// approval, so a program never starts because a file said so. The user
// approves it again, in Settings, and the card is shown again.
//
// The store build has no native host: this file is empty there.
// @store-strip-start
/** The prefix of the storage key the approval of a local connector lives under. */
export const CONNECTOR_LOCAL_PREFIX = 'connectorLocal.';

/** The version of the shape of a record. A record of another version is not used. */
export const CONNECTOR_LOCAL_VERSION = 1;

// One write at a time per connector, so a read-modify-write is never
// interleaved with another one.
const queues = new Map();

/** The storage key of the approval of a connector. */
export function connectorLocalKey(id) {
  return `${CONNECTOR_LOCAL_PREFIX}${id}`;
}

/** Runs `task` after every earlier write for the same connector. */
function enqueue(id, task) {
  const previous = queues.get(id) ?? Promise.resolve();
  const run = previous.then(task);
  queues.set(id, run.catch(() => undefined));
  return run;
}

/** The approval of a connector, as it is stored, or null. */
export async function readLocalApproval(id) {
  if (typeof id !== 'string' || !id) return null;
  const key = connectorLocalKey(id);
  const stored = await chrome.storage.local.get(key);
  const record = stored?.[key];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (record.version !== CONNECTOR_LOCAL_VERSION) return null;
  if (record.connectorId !== id) return null;
  return record;
}

/**
 * Writes the approval of a connector.
 *
 * The record holds the program the user approved, the hash of its file and
 * the hash of the command. The host checks the two hashes again before every
 * start, so a program that was replaced in the same path, or a command that
 * changed, needs a new approval.
 */
export async function writeLocalApproval(id, record) {
  return enqueue(id, async () => {
    const next = {
      ...record,
      version: CONNECTOR_LOCAL_VERSION,
      connectorId: id,
      approvedAt: Number.isFinite(record?.approvedAt) ? record.approvedAt : Date.now(),
    };
    await chrome.storage.local.set({ [connectorLocalKey(id)]: next });
    return next;
  });
}

/** Removes the approval of a connector: a connector that is gone has none. */
export async function deleteLocalApproval(id) {
  return enqueue(id, async () => {
    await chrome.storage.local.remove(connectorLocalKey(id));
    return null;
  });
}

/**
 * The hash of the command, as the host writes it.
 *
 * The host hashes the command it was given, and the approval of the user is
 * bound to that hash. The page has to know whether the command changed since
 * the approval, so the same hash is written here as well: a test holds the
 * two to the same answer.
 */
export async function commandFingerprint({ command, args = [], cwd = '', envNames = [] } = {}) {
  const text = JSON.stringify([
    'local',
    // The host trims the command and the directory before it hashes them.
    String(command ?? '').trim(),
    strings(args),
    String(cwd ?? '').trim(),
    strings(envNames),
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Whether the approval of the user still covers the command of a connector.
 *
 * A command that changed, a directory that changed or a variable that was
 * added needs a new approval: the program that would run is not the one the
 * user agreed to.
 */
export async function approvalCovers(record, connector = {}) {
  if (!record || typeof record !== 'object') return false;
  const hash = await commandFingerprint({
    command: connector.command ?? '',
    args: connector.args ?? [],
    cwd: connector.cwd ?? '',
    envNames: connector.envNames ?? [],
  });
  return typeof record.commandHash === 'string' && record.commandHash === hash;
}

/** The strings of a list, and nothing else. */
function strings(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === 'string');
}

/**
 * Whether an approval covers what the host found.
 *
 * The program has to be the same one, with the same bytes, and the command
 * has to be the same command, with the same arguments, the same working
 * directory and the same variable names.
 */
export function approvalMatches(record, plan) {
  if (!record || typeof record !== 'object') return false;
  if (!plan || typeof plan !== 'object') return false;
  if (typeof record.programHash !== 'string' || record.programHash !== plan.programHash) return false;
  if (typeof record.commandHash !== 'string' || record.commandHash !== plan.commandHash) return false;
  if (typeof record.program === 'string' && record.program && plan.program
    && record.program.toLowerCase() !== String(plan.program).toLowerCase()) return false;
  return true;
}
// @store-strip-end
