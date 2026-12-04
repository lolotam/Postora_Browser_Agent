// The sign-in of a connector, in its own storage key.
//
// Every connector has one key, `connectorAuth.<id>`, so two connectors never
// overwrite each other and a token never travels with the list of the
// connectors. The shape of the record is the one of the account sign-ins
// (`src/providers/account-auth.js`): every write for a connector runs in one
// queue, and the record carries a generation, so a result that comes late
// never undoes a sign-out or a newer sign-in.
//
// The record is bound to the connector that made it. It holds the version of
// its own shape, the id of the connector, the resource it was made for, the
// issuer and the client id of the sign-in, and the identity of the endpoint
// the connector points at. A record that does not match the connector of this
// computer is dropped: the list of the connectors and the record of a
// sign-in are written in two steps, and only the binding tells the two apart.

/** The prefix of the storage key a connector sign-in lives under. */
export const CONNECTOR_AUTH_PREFIX = 'connectorAuth.';

/** The version of the shape of a record. A record of another version is not used. */
export const CONNECTOR_AUTH_VERSION = 1;

// One write at a time per connector, so a read-modify-write is never
// interleaved with another one.
const queues = new Map();
// The generation each connector may not store past. A sign-out or a removal
// moves it on, so a refresh that is still running cannot put the sign-in
// back.
const invalidated = new Map();

/** The storage key of the sign-in of a connector. */
export function connectorAuthKey(id) {
  return `${CONNECTOR_AUTH_PREFIX}${id}`;
}

/** Runs `task` after every earlier write for the same connector. */
function enqueue(id, task) {
  const previous = queues.get(id) ?? Promise.resolve();
  const run = previous.then(task);
  queues.set(id, run.catch(() => undefined));
  return run;
}

/** The record of a connector, as it is stored, or null. */
export async function readAuthRecord(id) {
  if (typeof id !== 'string' || !id) return null;
  const key = connectorAuthKey(id);
  const stored = await chrome.storage.local.get(key);
  const record = stored?.[key];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return record;
}

/**
 * Writes the record of a connector. The generation moves on, so a result
 * that was made from an older record cannot be mistaken for the current one.
 *
 * The record also carries the generation of the account: a sign-in and a
 * sign-out move it on, so a client and a review that were made for one
 * account never stand for the next one. A refresh in the background leaves it
 * alone — the account is the same one — when `bumpAccountGeneration` is false.
 */
export async function writeAuthRecord(id, record, { expectedGeneration = null, bumpAccountGeneration = true } = {}) {
  return enqueue(id, async () => {
    const current = await readAuthRecord(id);
    // A result made from an older record is refused: a sign-out, a removal or
    // another sign-in that came first wins.
    if (expectedGeneration !== null) {
      const now = Number.isSafeInteger(current?.generation) ? current.generation : 0;
      if (now !== expectedGeneration) {
        const error = new Error('The sign-in changed while it was being made, so the result was dropped.');
        error.code = 'generation-changed';
        throw error;
      }
    }
    const previousAccountGen = Number.isSafeInteger(current?.accountGeneration) ? current.accountGeneration : (Number.isSafeInteger(current?.generation) ? current.generation : 0);
    const next = {
      ...record,
      version: CONNECTOR_AUTH_VERSION,
      generation: (Number.isSafeInteger(current?.generation) ? current.generation : 0) + 1,
      accountGeneration: bumpAccountGeneration ? previousAccountGen + 1 : previousAccountGen,
    };
    await chrome.storage.local.set({ [connectorAuthKey(id)]: next });
    return next;
  });
}

/**
 * Removes the record of a connector. A refresh that is still running may not
 * store its result afterwards: the connector is gone, or its address changed.
 */
export async function deleteAuthRecord(id) {
  return enqueue(id, async () => {
    invalidated.set(id, (invalidated.get(id) ?? 0) + 1);
    await chrome.storage.local.remove(connectorAuthKey(id));
    return null;
  });
}

/**
 * Signs a connector out. The record stays, without a token and with a higher
 * generation, so a refresh that is still running for it is dropped when it
 * comes back. The generation of the account moves on as well: nothing that
 * was approved for the account that signed out stands for the next one.
 */
export async function signOutAuth(id) {
  return enqueue(id, async () => {
    const current = await readAuthRecord(id);
    invalidated.set(id, (invalidated.get(id) ?? 0) + 1);
    const previousAccountGen = Number.isSafeInteger(current?.accountGeneration) ? current.accountGeneration : (Number.isSafeInteger(current?.generation) ? current.generation : 0);
    const next = {
      ...(current ?? {}),
      version: CONNECTOR_AUTH_VERSION,
      generation: (Number.isSafeInteger(current?.generation) ? current.generation : 0) + 1,
      accountGeneration: previousAccountGen + 1,
      tokens: null,
      signedOutAt: Date.now(),
    };
    await chrome.storage.local.set({ [connectorAuthKey(id)]: next });
    return next;
  });
}

/** The generation a sign-in may not be stored past. */
export function invalidationOf(id) {
  return invalidated.get(id) ?? 0;
}

/**
 * True when a record belongs to the connector it is compared with.
 *
 * The version, the id of the connector and the identity of the endpoint are
 * compared. A mismatch means the record belongs to another destination, or
 * to an older shape, and it is of no use here.
 */
export function authRecordMatches(record, binding = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.version !== CONNECTOR_AUTH_VERSION) return false;
  if (record.connectorId !== binding.connectorId) return false;
  if (record.endpointHash !== binding.endpointHash) return false;
  if (binding.resourceFull && record.resourceFull !== binding.resourceFull) return false;
  return true;
}

/** True when a record holds a token that may be used. */
export function hasTokens(record) {
  const tokens = record?.tokens;
  return Boolean(tokens) && typeof tokens.access === 'string' && tokens.access.length > 0;
}

/** The secrets of a record: the token and the refresh token. */
export function secretsOfRecord(record) {
  const secrets = [];
  if (typeof record?.tokens?.access === 'string' && record.tokens.access) secrets.push(record.tokens.access);
  if (typeof record?.tokens?.refresh === 'string' && record.tokens.refresh) secrets.push(record.tokens.refresh);
  return secrets;
}
