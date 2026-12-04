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
// The generations a connector may not go back to. A record that was removed
// leaves nothing behind in the storage, so this is what keeps the next
// sign-in from being given a generation an earlier account already had.
const generationFloors = new Map();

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
 * The generation of a record and the generation of its account, as a write
 * for this connector starts from them.
 *
 * A record of an older shape carries no generation of the account: it stays
 * 0 until a sign-in, a sign-out or a removal moves the account on, so the
 * approvals and the choices of the tools that were made before the upgrade
 * are not thrown away by a refresh in the background. The floors keep both
 * numbers from going back to a value an earlier account already had, whatever
 * was removed in between.
 */
function generationPair(current, id) {
  const floor = generationFloors.get(id) ?? { generation: 0, accountGeneration: 0 };
  const storedGen = Number.isSafeInteger(current?.generation) ? current.generation : 0;
  const storedAccountGen = Number.isSafeInteger(current?.accountGeneration) && current.accountGeneration > 0
    ? current.accountGeneration
    : 0;
  return {
    previousGen: Math.max(storedGen, floor.generation),
    previousAccountGen: Math.max(storedAccountGen, floor.accountGeneration),
    storedAccountGen,
  };
}

/**
 * The generation the next account of a connector gets.
 *
 * A record of the current shape knows its account, and a refresh in the
 * background leaves it alone: the account is the same one, whatever the
 * record itself moved to. A record of an older shape carries none: the
 * generation of the record itself stands for the accounts it went through, so
 * the next account is numbered past it.
 */
function nextAccountGeneration({ previousGen, previousAccountGen, storedAccountGen }) {
  return Math.max(previousAccountGen, storedAccountGen === 0 ? previousGen : 0) + 1;
}

/**
 * The generations a write for a connector would start from, as they are now.
 *
 * A caller that decides something for an account reads them here, so what it
 * expects is what the write compares against: a removal that came first moved
 * them on, and the record alone does not say so any more.
 */
export async function currentGenerations(id) {
  return enqueue(id, async () => generationPair(await readAuthRecord(id), id));
}

/** The failure of a write that lost to a newer record, or to another account. */
function generationChanged() {
  const error = new Error('The sign-in changed while it was being made, so the result was dropped.');
  error.code = 'generation-changed';
  return error;
}

/**
 * Writes the record of a connector. The generation moves on, so a result
 * that was made from an older record cannot be mistaken for the current one.
 *
 * The record also carries the generation of the account: a sign-in and a
 * sign-out move it on, so a client and a review that were made for one
 * account never stand for the next one. A refresh in the background leaves it
 * alone — the account is the same one — when `bumpAccountGeneration` is false.
 *
 * `expectedAccountGeneration` refuses a result that was made for another
 * account, `expectedInvalidation` one whose sign-in was dropped in the
 * meantime, and `onCommit` runs once the record is stored, never before: a
 * caller clears there what belonged to the account that was signed in
 * before, so a result that is refused leaves that account exactly as it was.
 */
export async function writeAuthRecord(id, record, { expectedGeneration = null, expectedAccountGeneration = null, expectedInvalidation = null, bumpAccountGeneration = true, onCommit = null } = {}) {
  const next = await enqueue(id, async () => {
    const current = await readAuthRecord(id);
    const { previousGen, previousAccountGen, storedAccountGen } = generationPair(current, id);
    // A result made from an older record, for another account, or for a
    // sign-in that was dropped in the meantime, is refused: a sign-out, a
    // removal or another sign-in that came first wins.
    if (expectedInvalidation !== null && invalidationOf(id) !== expectedInvalidation) throw generationChanged();
    if (expectedGeneration !== null && previousGen !== expectedGeneration) throw generationChanged();
    if (expectedAccountGeneration !== null && previousAccountGen !== expectedAccountGeneration) throw generationChanged();
    const generation = previousGen + 1;
    // A sign-in moves the account past everything it may have been before: a
    // record that was removed, or one of an older shape, never hands its
    // number to the next account. A refresh in the background keeps the
    // account of the record as it is — nothing at all when the record is of
    // an older shape.
    const accountGeneration = bumpAccountGeneration
      ? nextAccountGeneration({ previousGen, previousAccountGen, storedAccountGen })
      : storedAccountGen;
    const written = {
      ...record,
      version: CONNECTOR_AUTH_VERSION,
      generation,
      accountGeneration,
    };
    // The storage is written first: a write that fails leaves the floors
    // where they were, so the next write still starts from what is stored.
    await chrome.storage.local.set({ [connectorAuthKey(id)]: written });
    generationFloors.set(id, { generation, accountGeneration: Math.max(accountGeneration, previousAccountGen) });
    return written;
  });
  // The record is stored, so the new account is the one that is signed in:
  // only now may what belonged to the account before go. The caller runs
  // outside the queue of this connector on purpose: a change of the connector
  // that drops this record holds the lock of the list while it waits for this
  // queue, so a caller that waited for that lock inside the queue would wait
  // for it forever.
  if (typeof onCommit === 'function') await onCommit(next);
  return next;
}

/**
 * Removes the record of a connector. A refresh that is still running may not
 * store its result afterwards: the connector is gone, or its address changed.
 */
export async function deleteAuthRecord(id) {
  return enqueue(id, async () => {
    const current = await readAuthRecord(id);
    const { previousGen, previousAccountGen, storedAccountGen } = generationPair(current, id);
    // The record goes first: a removal that fails leaves the floors and the
    // invalidation where they were, so nothing is dropped that is still there.
    await chrome.storage.local.remove(connectorAuthKey(id));
    // The record is gone, so nothing in the storage says what it was: the
    // floor is what keeps the next sign-in from being given a generation the
    // account that was dropped already had.
    generationFloors.set(id, {
      generation: previousGen + 1,
      accountGeneration: nextAccountGeneration({ previousGen, previousAccountGen, storedAccountGen }),
    });
    invalidated.set(id, (invalidated.get(id) ?? 0) + 1);
    return null;
  });
}

/**
 * Signs a connector out. The record stays, without a token and with a higher
 * generation, so a refresh that is still running for it is dropped when it
 * comes back. The generation of the account moves on as well: nothing that
 * was approved for the account that signed out stands for the next one.
 *
 * A sign-out that was decided for an older record, or for another account, is
 * not carried out: the sign-in that replaced it stays as it is.
 */
export async function signOutAuth(id, { expectedGeneration = null, expectedAccountGeneration = null } = {}) {
  return enqueue(id, async () => {
    const current = await readAuthRecord(id);
    const { previousGen, previousAccountGen, storedAccountGen } = generationPair(current, id);
    if (expectedGeneration !== null && previousGen !== expectedGeneration) return current;
    if (expectedAccountGeneration !== null && previousAccountGen !== expectedAccountGeneration) return current;
    const generation = previousGen + 1;
    const accountGeneration = nextAccountGeneration({ previousGen, previousAccountGen, storedAccountGen });
    const next = {
      ...(current ?? {}),
      version: CONNECTOR_AUTH_VERSION,
      generation,
      accountGeneration,
      signedOut: true,
      tokens: null,
      clientSecret: '',
      signedOutAt: Date.now(),
    };
    // The record is written first: a write that fails leaves the sign-in as
    // it was, and the generations with it.
    await chrome.storage.local.set({ [connectorAuthKey(id)]: next });
    invalidated.set(id, (invalidated.get(id) ?? 0) + 1);
    generationFloors.set(id, { generation, accountGeneration });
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

/** The secrets of a record: the token, refresh token, and optional DCR client secret. */
export function secretsOfRecord(record) {
  const secrets = [];
  if (typeof record?.tokens?.access === 'string' && record.tokens.access) secrets.push(record.tokens.access);
  if (typeof record?.tokens?.refresh === 'string' && record.tokens.refresh) secrets.push(record.tokens.refresh);
  if (typeof record?.clientSecret === 'string' && record.clientSecret) secrets.push(record.clientSecret);
  return secrets;
}
