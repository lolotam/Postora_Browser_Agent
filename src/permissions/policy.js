// The one place that says what a session may do.
//
// The worker owns one AccessAuthority per session, and it is the source of
// truth for the access mode and for every approval. The panel and the prompt
// only describe what it says: neither can raise the mode, and nothing outside
// this file decides whether an action runs.
//
// Nothing here is stored. The authority lives in the worker's memory for as
// long as the session does, so a new chat and a restarted worker both start
// at Ask first — a mode can never come back from settings, a transcript or a
// replayed message.
//
// The interface an executor needs is small:
//
//   const { permit, reason } = await authority.authorize({ action, args, tabId, target }, { signal });
//   if (!permit || !authority.grantValid(permit, { action, args, tabId, target })) return;
//   // the action may run
//
// `authorize` asks the user only when the mode and the action say it must.
// Every permit it hands out is bound to that one operation, to the command
// that asked for it, and to the moment it was issued: a mode change, a stop,
// the end of the run, or an aborted command withdraws it.
//
// The worker also wants to know how a question ended, so it can show the user
// what is still waiting. That is what `onRequestSettled` is for: it is told
// once about every question that was really asked and then settled, with the
// id, the session, the revision, whether it was allowed and why it ended —
// and nothing else. It never carries the arguments, the target, the value or
// the permit, and it cannot change anything: it is told, it does not decide.
//
// The metadata of an operation is plain JSON — objects, arrays, strings,
// numbers, booleans and null. Anything else is refused rather than copied in
// a way two different values could look alike.
//
// A connector call is an operation like any other, with two kinds of its own.
// A tool of a connector is a write until the registry says it is a read the
// user marked by hand, and a write asks: Full access covers the browser, never
// a server the user added. The one write Full access runs without a card is a
// tool the user set to "needs approval" — the mode they chose for a session
// that is unattended, and nothing else.

export const ASK_FIRST = 'ask-first';
export const FULL_ACCESS = 'full-access';
export const MODES = [ASK_FIRST, FULL_ACCESS];

// Running a command, evaluating page JavaScript or writing a project file. It
// is a kind of its own so Full access never covers it.
export const LOCAL_EXECUTION = 'local-execution';

// A tool of a connector the user marked "reads only", and any other tool of a
// connector. A read runs without a card in every mode; a write asks in every
// mode, Full access included.
export const CONNECTOR_READ = 'connector-read';
export const CONNECTOR_WRITE = 'connector-write';

/** What an action is, by the tool that performs it. */
export const OBSERVE = 'observe';
export const INTERACT = 'interact';
export const SENSITIVE = 'sensitive';
export const DIALOG = 'dialog';

/** The two answers a question can get. */
export const ALLOW = 'allow';
export const DENY = 'deny';

// Observations are free in every mode: reading a page, taking a screenshot,
// listing tabs, the notebook and waiting never change anything on the site.
// Interactions and explicit field reads are the user's decision.
// A tool this file does not know counts as an interaction: a new tool has to
// be classified on purpose before it may run unattended.
const OBSERVATIONS = new Set([
  'read_page', 'get_text', 'screenshot', 'list_tabs',
  'note', 'read_notes', 'wait', 'ask_user', 'done',
  'project_list',
  // The list of the tools of the connectors. It reads the local state of the
  // extension and changes nothing on any server.
  'connector_tools',
]);

// An explicit read of one field's value, secret or not.
const SENSITIVE_READS = new Set(['read_field']);

// Answering a page dialog (accepting a confirm or answering a prompt).
const DIALOG_ACTIONS = new Set(['dialog']);

// Running code or writing files is never part of Full access. It needs its own
// approval card in every mode, even when nothing else on the page does.
const LOCAL_EXECUTION_ACTIONS = new Set(['project_write', 'project_run', 'run_terminal']);
// @store-strip-start
LOCAL_EXECUTION_ACTIONS.add('run_javascript');
// @store-strip-end

/** The prefix of the name a tool of a connector is called by. */
export const CONNECTOR_TOOL_PREFIX = 'mcp__';

/** The two meta-tools of the connector registry. */
export const CONNECTOR_META_TOOLS = Object.freeze(['connector_tools', 'connector_call']);

/**
 * The biggest set of arguments a connector read may have and still run
 * without a card: 2 KB. A bigger one asks, like a write.
 */
export const CONNECTOR_READ_ARGS_MAX_BYTES = 2048;

/**
 * The biggest set of arguments a connector call may have at all: 64 KB.
 *
 * A card shows the arguments as they are, and a card never cuts what the
 * user approves. A call with more arguments than this is refused before
 * anything is asked, so the user never approves a value they cannot see.
 */
export const CONNECTOR_ARGS_MAX_BYTES = 65536;

/** Anything but the exact Full-access name is Ask first. */
export function normalizeMode(mode) {
  return mode === FULL_ACCESS ? FULL_ACCESS : ASK_FIRST;
}

/**
 * Whether the permission gate for connector tools is in place.
 *
 * The registry registers a connector tool only when this says yes, so no
 * build can put a connector tool in front of the model before the rules of
 * the design are enforced.
 */
export function connectorGateReady() {
  return true;
}

/** What kind of action a tool is. Unknown tools are interactions. */
export function classifyAction(tool) {
  // Any name of the connector layer is a write until the registry says it is
  // a read. The name of a tool nobody knows is never a read.
  if (typeof tool === 'string' && tool.startsWith(CONNECTOR_TOOL_PREFIX)) return CONNECTOR_WRITE;
  if (tool === 'connector_call') return CONNECTOR_WRITE;
  if (LOCAL_EXECUTION_ACTIONS.has(tool)) return LOCAL_EXECUTION;
  if (OBSERVATIONS.has(tool)) return OBSERVE;
  if (SENSITIVE_READS.has(tool)) return SENSITIVE;
  if (DIALOG_ACTIONS.has(tool)) return DIALOG;
  return INTERACT;
}

/**
 * Whether a name belongs to the connector layer: a tool of a connector, or
 * one of the two meta-tools of the registry.
 */
export function isConnectorToolName(name) {
  if (typeof name !== 'string' || !name) return false;
  return name.startsWith(CONNECTOR_TOOL_PREFIX) || CONNECTOR_META_TOOLS.includes(name);
}

/**
 * Whether an action calls a connector: a tool of a connector, or the
 * meta-tool that calls one by name. The list of the tools does not call
 * anything, so it is not one of these.
 */
export function isConnectorCall(action) {
  if (typeof action !== 'string' || !action) return false;
  return action.startsWith(CONNECTOR_TOOL_PREFIX) || action === 'connector_call';
}

/** Whether a kind belongs to a connector. */
function isConnectorKind(kind) {
  return kind === CONNECTOR_READ || kind === CONNECTOR_WRITE;
}

/**
 * Whether an operation is a call of a local connector.
 *
 * A local connector starts a program on the computer of the user, so its
 * calls are a local execution: they ask in every mode, and they are bound to
 * their operation the way every other connector call is.
 */
function isLocalConnectorCall(action, connector) {
  if (!isConnectorCall(action)) return false;
  return Boolean(connector && typeof connector === 'object' && connector.kind === 'local');
}

/** Whether the mode lets this action run without asking the user first. */
export function requiresApproval(mode, action) {
  if (action === OBSERVE) return false;
  // A write of a connector asks in every mode: Full access covers the
  // browser, not a server the user added.
  if (action === CONNECTOR_WRITE) return true;
  if (action === CONNECTOR_READ) return false;
  return normalizeMode(mode) !== FULL_ACCESS;
}

/** How much authority a kind of action asks for. */
function kindRank(kind) {
  if (kind === OBSERVE) return 0;
  if (kind === CONNECTOR_READ) return 1;
  if (kind === INTERACT) return 1;
  if (kind === DIALOG) return 1;
  if (kind === SENSITIVE) return 2;
  // A write of a connector ranks with the local execution: neither of them
  // is covered by Full access.
  if (kind === CONNECTOR_WRITE) return 3;
  if (kind === LOCAL_EXECUTION) return 3;
  return -1;
}

/**
 * The kind of an action, decided here.
 *
 * The authority classifies the action itself. A caller may only ask for
 * more, never for less: nothing may call a click an observation, and
 * nothing may call a field read a harmless one. Dismissing a page dialog
 * (`action: 'dialog', args: { accept: false }`) is an observation so it never
 * blocks on user approval when backing out of a dialog.
 *
 * A connector kind belongs to a connector action: a caller may not call a
 * click a connector read, and a caller may not call a connector write a read
 * either. The only way a connector tool becomes a read is the lookup of the
 * registry, and that happens later.
 */
function effectiveKind(action, supplied, args = null, target = null) {
  const derived = classifyAction(action);
  const offered = isConnectorKind(derived)
    ? supplied
    : (isConnectorKind(supplied) ? null : supplied);
  if (action === 'dialog') {
    const dismiss = args && typeof args === 'object' && args.accept === false;
    const alertDialog = target && typeof target === 'object' && target.dialogType === 'alert';
    if (dismiss || alertDialog) {
      return kindRank(offered) > kindRank(OBSERVE) ? offered : OBSERVE;
    }
  }
  return kindRank(offered) > kindRank(derived) ? offered : derived;
}

/**
 * A fresh, unpredictable id.
 *
 * Nothing the caller can see goes into it, so an id cannot be guessed by
 * knowing the action or the session it belongs to.
 */
function newId(prefix) {
  const source = globalThis.crypto;
  let raw;
  if (typeof source?.randomUUID === 'function') {
    raw = source.randomUUID();
  } else if (typeof source?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    source.getRandomValues(bytes);
    raw = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    throw new Error('no random source is available for a request id');
  }
  return `${prefix}-${raw}`;
}

/**
 * A copy of plain JSON metadata.
 *
 * The copy is what gets approved, so a caller that keeps using its own
 * object cannot change what the user said yes to.
 *
 * Only plain JSON is accepted. A Map, a Set, a Date, a class instance, a
 * value that refers to itself — none of them is something a tool can send,
 * and a copy of them could not be compared faithfully, so they are refused
 * instead of being copied into something that two different values look
 * alike.
 *
 * A key named `__proto__` stays what it is: data. It is copied as an own
 * property, so it never reaches the prototype of the copy.
 */
function cloneJson(value, path = 'metadata', ancestors = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`the ${path} must be a finite number`);
    return value;
  }
  if (type !== 'object') {
    throw new TypeError(`the ${path} must be plain JSON, not ${type}`);
  }
  if (ancestors.has(value)) {
    throw new TypeError(`the ${path} must not refer to itself`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const copy = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new TypeError(`the ${path}[${index}] must not be a hole`);
        copy.push(cloneJson(value[index], `${path}[${index}]`, ancestors));
      }
      return copy;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`the ${path} must be a plain object`);
    }
    if (Object.getOwnPropertySymbols(value).length) {
      throw new TypeError(`the ${path} must not carry a symbol`);
    }
    const names = Object.getOwnPropertyNames(value);
    const keys = Object.keys(value);
    if (names.length !== keys.length) {
      throw new TypeError(`the ${path} must only carry plain data`);
    }
    const copy = prototype === null ? Object.create(null) : {};
    for (const key of keys) {
      // defineProperty, not assignment: a key named `__proto__` is data and
      // must not become the prototype of the copy.
      Object.defineProperty(copy, key, {
        value: cloneJson(value[key], `${path}.${key}`, ancestors),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

/** Whether two plain values are the same value, deeply. */
function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key)) return false;
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

/** Freezes a value and everything inside it. */
function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return value;
}

/**
 * The arguments a connector call would send to the server.
 *
 * A tool that is called by its own name sends its own arguments. The
 * meta-tool that calls a tool by name sends the arguments it carries, and
 * the name of the tool is not one of them.
 */
function toolArguments(action, args) {
  if (action !== 'connector_call') return args;
  if (args && typeof args === 'object' && !Array.isArray(args) && 'arguments' in args) {
    return args.arguments;
  }
  return args;
}

/** The name of the tool a connector call names. */
function namedTool(action, args, connector) {
  if (action === 'connector_call') {
    const named = args && typeof args === 'object' && !Array.isArray(args) ? args : null;
    return typeof named?.tool === 'string' ? named.tool : '';
  }
  return typeof connector?.tool === 'string' ? connector.tool : '';
}

/** The connector a connector call names, by its id or by its name. */
function namedConnector(action, args) {
  if (action !== 'connector_call') return '';
  const named = args && typeof args === 'object' && !Array.isArray(args) ? args : null;
  return typeof named?.connector === 'string' ? named.connector : '';
}

/** The size in bytes of a value as a card shows it: indented, one line per row. */
function shownSize(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value, null, 2) ?? '').length;
  } catch {
    return Infinity;
  }
}

/** The size of a value in bytes, as it is written. */
function jsonSize(value) {
  return new TextEncoder().encode(canonicalJson(value)).length;
}

// The round constants of SHA-256.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * The text of a value in one canonical form.
 *
 * Two values that are the same value have the same text: the keys of an
 * object are written in one order, the order of a list is kept, and a value
 * that is not there is written as null. Nothing else about the value can
 * change the text.
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * The SHA-256 of a text, as hexadecimal.
 *
 * The digest is the plain SHA-256 of the bytes of the text, so any other
 * tool can check it. It is computed here and not with the Web Crypto,
 * because the policy compares it inside a synchronous call: `grantValid` has
 * to answer now, and a promise would make every tool wait for a digest.
 */
function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  // The message, the marker of its end, and the length of the message in
  // bits: the whole thing is a whole number of blocks.
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const block = new Uint8Array(total);
  block.set(bytes);
  block[bytes.length] = 0x80;
  const view = new DataView(block.buffer);
  const bits = bytes.length * 8;
  view.setUint32(total - 8, Math.floor(bits / 0x100000000));
  view.setUint32(total - 4, bits >>> 0);

  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }
  return [...state].map((word) => word.toString(16).padStart(8, '0')).join('');
}

/** The hash of a value: the SHA-256 of its canonical text. */
function argsHash(value) {
  return sha256Hex(canonicalJson(value));
}

/**
 * The authority of one session: its access mode, the revision of that mode,
 * and the approvals waiting for an answer.
 *
 * The revision moves whenever the mode moves. An approval belongs to the
 * revision it was asked under, so an answer that arrives after the mode
 * changed is stale and grants nothing.
 */
export class AccessAuthority {
  /** The session this authority speaks for. Bound once, never changed. */
  #sessionId;

  /** The mode in force. */
  #mode = ASK_FIRST;

  /** The revision of the mode. It only ever grows. */
  #revision = 1;

  /**
   * How many times the work was cancelled.
   *
   * An authorization that is waiting for the user holds the generation it
   * started in: a stop that arrives while it waits must not be able to hand
   * out a permit afterwards.
   */
  #generation = 0;

  /** The approvals waiting for an answer: id -> { request, settle, detach }. */
  #pending = new Map();

  /** The permits handed out: id -> record. Only this map makes one real. */
  #permits = new Map();

  /** Told about every mode change. */
  #onChange;

  /** Told about every question that is asked. */
  #onRequest;

  /**
   * Told about every question that settles.
   *
   * It only watches: it never grants anything, and a failure of it cannot
   * change the answer or leave a question waiting.
   */
  #onRequestSettled;

  /**
   * Told what the registry knows about a tool of a connector.
   *
   * The lookup answers "read" only for a tool the user pinned and marked
   * "reads only" by hand. It is the only way a connector tool becomes a
   * read, and a lookup that fails lowers nothing.
   *
   * The lookup is called synchronously and has to answer at once: it is
   * asked about the tool as it is now, so a switch, an unmark or the "ask
   * before every call" setting all change its answer and take a permit that
   * was issued before back.
   */
  #connectorLookup;

  /**
   * `sessionId` is required: an authority without a session has nothing to
   * bind an approval to, and a missing session must never be able to answer
   * a question.
   *
   * `initialMode` is the mode a chat opens in: Ask first unless the worker
   * restores the mode the owner chose to remember. Anything that is not the
   * exact Full-access name is Ask first, and the revision starts at 1 either
   * way, so every permit is still bound to a revision.
   *
   * `connectorLookup` is the registry's answer about a tool of a connector.
   * Without it every connector tool is a write, and every one of them asks.
   */
  constructor({
    sessionId,
    initialMode = ASK_FIRST,
    onChange = () => {},
    onRequest = () => {},
    onRequestSettled = () => {},
    connectorLookup = null,
  } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new TypeError('AccessAuthority needs the session it belongs to');
    }
    this.#sessionId = sessionId;
    this.#mode = normalizeMode(initialMode);
    this.#onChange = typeof onChange === 'function' ? onChange : () => {};
    this.#onRequest = typeof onRequest === 'function' ? onRequest : () => {};
    this.#onRequestSettled = typeof onRequestSettled === 'function' ? onRequestSettled : () => {};
    this.#connectorLookup = typeof connectorLookup === 'function' ? connectorLookup : null;
  }

  /** The session this authority speaks for. */
  get sessionId() {
    return this.#sessionId;
  }

  /** The mode in force. */
  get mode() {
    return this.#mode;
  }

  /** The revision of the mode. */
  get revision() {
    return this.#revision;
  }

  /** How many questions are waiting for an answer. */
  get pendingCount() {
    return this.#pending.size;
  }

  /**
   * What the UI shows and what the tools ask about: the mode, its revision
   * and the session they belong to.
   *
   * The result is a fresh, frozen snapshot. Changing it changes nothing.
   */
  state() {
    return Object.freeze({
      sessionId: this.#sessionId,
      mode: this.#mode,
      revision: this.#revision,
    });
  }

  /**
   * Raises or lowers the mode.
   *
   * Full access needs three things at once: a request from our own UI
   * (`trusted`), the acknowledgment of the warning the user read
   * (`acknowledged`), and the revision the caller last saw
   * (`expectedRevision`). Anything else — a mode in a message, a page that
   * asks for it, a saved setting — leaves the mode where it is. Lowering to
   * Ask first is always allowed: it only takes authority away.
   */
  setMode(next, { trusted = false, acknowledged = false, expectedRevision = null } = {}) {
    if (next !== ASK_FIRST && next !== FULL_ACCESS) {
      return { ok: false, changed: false, reason: 'invalid-mode', ...this.state() };
    }
    if (next === FULL_ACCESS) {
      if (trusted !== true || acknowledged !== true) {
        return { ok: false, changed: false, reason: 'not-acknowledged', ...this.state() };
      }
      if (typeof expectedRevision !== 'number' || expectedRevision !== this.#revision) {
        return { ok: false, changed: false, reason: 'stale-revision', ...this.state() };
      }
    }
    if (next === this.#mode) {
      return { ok: true, changed: false, ...this.state() };
    }
    this.#mode = next;
    this.#revision += 1;
    this.#generation += 1;
    // The approvals and the permits of the old mode do not survive it.
    this.cancelPending('mode-changed');
    this.revokePermits('mode-changed');
    const state = this.state();
    this.#notify(state);
    return { ok: true, changed: true, ...state };
  }

  /**
   * Puts the session back to Ask first, whatever it was.
   *
   * The internal reset of the worker: it needs no warning to be
   * acknowledged, because it only ever takes authority away. It always moves
   * the revision on, so anything that was allowed under the old mode stops
   * being allowed.
   */
  reset(reason = 'reset') {
    const changed = this.#mode !== ASK_FIRST;
    this.#mode = ASK_FIRST;
    this.#revision += 1;
    this.#generation += 1;
    this.cancelPending(reason);
    this.revokePermits(reason);
    const state = this.state();
    this.#notify(state);
    return { ok: true, changed, ...state };
  }

  /**
   * Asks the user to allow one action. The request binds the session, the
   * policy revision and the action itself, so an answer that arrives late,
   * for another session or for another action cannot be used.
   *
   * The arguments and the target are copied, so the caller cannot change
   * what was asked about after the question was asked. The connector of a
   * connector call is copied with them: it says which server the call would
   * reach.
   */
  requestApproval({
    action,
    args = null,
    tabId = null,
    target = null,
    describe = null,
    kind = null,
    connector = null,
    signal = null,
  } = {}) {
    const id = newId('req');
    const copiedArgs = cloneJson(args);
    const copiedTarget = cloneJson(target);
    const copiedConnector = cloneJson(connector);
    const request = Object.freeze({
      id,
      sessionId: this.#sessionId,
      revision: this.#revision,
      mode: this.#mode,
      action: typeof action === 'string' ? action : '',
      kind: this.#kindOf(action, kind, copiedArgs, copiedTarget, copiedConnector),
      args: deepFreeze(copiedArgs),
      tabId: tabId ?? null,
      target: deepFreeze(copiedTarget),
      connector: deepFreeze(copiedConnector),
      describe: typeof describe === 'string' ? describe : null,
    });
    let settle = () => {};
    const promise = new Promise((resolve) => { settle = resolve; });
    const entry = { request, settle, detach: null };
    if (signal?.aborted) {
      // The work is already over: the question is answered before it is asked.
      settle({ approved: false, reason: 'aborted', request });
      return { id, request, promise };
    }
    this.#pending.set(id, entry);
    if (signal) {
      const onAbort = () => this.#withdraw(id, 'aborted');
      signal.addEventListener('abort', onAbort, { once: true });
      entry.detach = () => signal.removeEventListener('abort', onAbort);
    }
    try {
      this.#onRequest(request);
    } catch {
      // A panel that cannot show the question must not break the authority.
    }
    return { id, request, promise };
  }

  /**
   * The answer to one question.
   *
   * Only a live id, the exact session, the exact revision and a real
   * allow/deny are accepted, and only the first answer counts: a second one
   * finds nothing left to answer. A refused answer leaves the question
   * waiting, so a wrong message cannot consume the user's decision.
   */
  respondApproval({ id, decision, revision = null, sessionId = null } = {}) {
    const entry = typeof id === 'string' ? this.#pending.get(id) : undefined;
    if (!entry) return { ok: false, reason: 'unknown-request' };
    if (typeof sessionId !== 'string' || sessionId !== this.#sessionId) {
      return { ok: false, reason: 'wrong-session' };
    }
    if (typeof revision !== 'number' || revision !== entry.request.revision) {
      return { ok: false, reason: 'stale-revision' };
    }
    if (decision !== ALLOW && decision !== DENY) {
      return { ok: false, reason: 'malformed-decision' };
    }
    this.#pending.delete(id);
    if (entry.detach) entry.detach();
    const approved = decision === ALLOW;
    const reason = approved ? 'allowed' : 'denied';
    entry.settle({ approved, reason, request: entry.request });
    this.#announceSettled(entry.request, approved, reason);
    return { ok: true };
  }

  /** Withdraws every waiting question: a stop, a mode change or a lost panel. */
  cancelPending(reason = 'cancelled') {
    if (!this.#pending.size) return 0;
    const entries = Array.from(this.#pending.values());
    this.#pending.clear();
    for (const entry of entries) {
      if (entry.detach) entry.detach();
      entry.settle({ approved: false, reason, request: entry.request });
      this.#announceSettled(entry.request, false, reason);
    }
    return entries.length;
  }

  /**
   * Withdraws every permit that was handed out.
   *
   * The records are released, not just marked: a long session must not keep
   * the arguments and secrets of every action it ever allowed. Their abort
   * listeners go with them.
   */
  revokePermits(reason = 'revoked') {
    const records = Array.from(this.#permits.values());
    this.#permits.clear();
    for (const record of records) {
      if (record.detach) record.detach();
      record.revoked = true;
      record.reason = reason;
    }
    return records.length;
  }

  /**
   * A stop or an abort: nothing waits for an answer, nothing that was
   * allowed may run any more, and nothing that is on its way to an answer
   * may still be allowed afterwards.
   *
   * The mode stays as it is: a stop takes authority away for now, and the
   * session may go on with the mode it had.
   */
  cancel(reason = 'cancelled') {
    this.#generation += 1;
    return {
      pending: this.cancelPending(reason),
      permits: this.revokePermits(reason),
    };
  }

  /** Withdraws an unanswered question without pretending the user denied it. */
  withdraw(id, reason = 'cancelled') {
    return this.#withdraw(id, reason);
  }

  /** The run is over: no question waits and no permit survives it. */
  finish(reason = 'finished') {
    return this.cancel(reason);
  }

  /**
   * The one call an executor makes.
   *
   * An observation, and every action except local execution under Full access,
   * is allowed right away. Local execution and every interaction or sensitive
   * read under Ask first wait for the user, and are allowed only if the user
   * said yes to that very action.
   *
   * A connector is a world of its own here. A read the user marked "reads
   * only" runs without a card in every mode. A write asks in every mode,
   * Full access included: Full access covers the browser, never a server the
   * user added. The one exception is a tool the user set to "needs approval",
   * which Full access runs without a card as long as its arguments fit in
   * CONNECTOR_ARGS_MAX_BYTES. A call with more arguments than that is refused
   * before any mode is looked at, so the user never approves a value they
   * cannot see.
   *
   * The command's signal is honoured in every mode: a command that was
   * aborted gets no permit, and a permit that was already issued is
   * withdrawn when the command is aborted afterwards.
   *
   * Resolves to `{ permit, reason, source }`: a permit to act on, or nothing
   * and the reason why.
   */
  async authorize(operation = {}, { signal = null } = {}) {
    const op = this.#capture(operation);
    if (!op.action) return { permit: null, reason: 'unknown-action', source: null };
    if (signal?.aborted) return { permit: null, reason: 'aborted', source: null };
    const generation = this.#generation;
    if (op.kind === OBSERVE) {
      return { permit: this.#issuePermit(op, 'observation', signal), reason: null, source: 'observation' };
    }
    if ((isConnectorKind(op.kind) || op.localConnector) && op.argsBytes > CONNECTOR_ARGS_MAX_BYTES) {
      // Too large to show and approve, a read as much as a write: the whole
      // envelope of the call counts, and a card never cuts what is approved.
      return { permit: null, reason: 'too-large', source: null };
    }
    if (op.kind === CONNECTOR_READ) {
      // The user marked this tool "reads only" by hand, and the call is
      // small: it runs without a card in every mode.
      return { permit: this.#issuePermit(op, 'connector-read', signal), reason: null, source: 'connector-read' };
    }
    if (this.#mode === FULL_ACCESS && !op.localConnector && (op.kind !== CONNECTOR_WRITE || this.#connectorAllowsFullAuto(op))) {
      return { permit: this.#issuePermit(op, 'full-access', signal), reason: null, source: 'full-access' };
    }
    const { promise } = this.requestApproval({
      action: op.action,
      kind: op.kind,
      args: op.args,
      tabId: op.tabId,
      target: op.target,
      describe: op.describe,
      connector: op.connector,
      signal,
    });
    const answer = await promise;
    if (!answer.approved) return { permit: null, reason: answer.reason ?? 'denied', source: null };
    // The work was stopped while the user was answering: the answer is too
    // late to allow anything.
    if (generation !== this.#generation) return { permit: null, reason: 'cancelled', source: null };
    if (answer.request.revision !== this.#revision) {
      return { permit: null, reason: 'stale-revision', source: null };
    }
    if (signal?.aborted) return { permit: null, reason: 'aborted', source: null };
    return { permit: this.#issuePermit(op, 'user-approval', signal), reason: null, source: 'user-approval' };
  }

  /**
   * Whether a grant may be used.
   *
   * Only a permit this authority actually issued is valid: the object is
   * checked against the permits it holds, not against the session and the
   * revision it carries, which anyone can write down. A permit is bound to
   * its own operation, so it cannot be spent on another action, another
   * argument or another tab, and it stops being valid as soon as the mode
   * moves, the run is cancelled, the command is aborted or the run ends.
   *
   * A permit for a connector is bound to more: the connector, its
   * destination, the revision of its pin, the name of the tool and the hash
   * of the arguments. A connector that changed while the card was open no
   * longer matches, and the call needs a new card.
   */
  grantValid(grant, operation = null) {
    if (!grant || typeof grant !== 'object') return false;
    const id = grant.id;
    if (typeof id !== 'string') return false;
    const record = this.#permits.get(id);
    if (!record) return false;
    if (record.revoked) return false;
    if (record.sessionId !== this.#sessionId) return false;
    if (record.revision !== this.#revision) return false;
    if (grant.sessionId !== record.sessionId) return false;
    if (grant.revision !== record.revision) return false;
    // A permit for a connector is only valid for the operation it was issued
    // for, so the operation has to be named.
    if ((isConnectorKind(record.kind) || record.localConnector) && (operation === null || operation === undefined)) return false;
    if (operation !== null && operation !== undefined) {
      let op;
      try {
        op = this.#capture(operation);
      } catch {
        // Metadata the authority cannot bind cannot be a valid grant either.
        return false;
      }
      if (!this.#matches(record, op)) return false;
    }
    return true;
  }

  /**
   * Spends a permit: it checks that the grant is still the one for this
   * operation, and takes it.
   *
   * A connector call may be spent once. The check and the withdrawal happen
   * together, so a permit that was spent can never be spent again, and a
   * permit for another connector, another destination, another pin, another
   * tool or other arguments is refused.
   *
   * Returns `{ ok, reason }`: whether the permit was spent, and why not when
   * it was not.
   */
  consumePermit(grant, operation = null) {
    if (!grant || typeof grant !== 'object') return { ok: false, reason: 'invalid-grant' };
    const id = grant.id;
    if (typeof id !== 'string') return { ok: false, reason: 'invalid-grant' };
    const record = this.#permits.get(id);
    if (!record) return { ok: false, reason: 'unknown-grant' };
    if (record.revoked) return { ok: false, reason: 'revoked' };
    if (record.sessionId !== this.#sessionId) return { ok: false, reason: 'wrong-session' };
    if (record.revision !== this.#revision) return { ok: false, reason: 'stale-revision' };
    if (grant.sessionId !== record.sessionId) return { ok: false, reason: 'wrong-session' };
    if (grant.revision !== record.revision) return { ok: false, reason: 'stale-revision' };
    if ((isConnectorKind(record.kind) || record.localConnector) && (operation === null || operation === undefined)) {
      return { ok: false, reason: 'operation-required' };
    }
    if (operation !== null && operation !== undefined) {
      let op;
      try {
        op = this.#capture(operation);
      } catch {
        return { ok: false, reason: 'invalid-operation' };
      }
      if (!this.#matches(record, op)) return { ok: false, reason: 'operation-changed' };
    }
    this.#revokePermit(id, 'spent');
    return { ok: true, reason: 'spent' };
  }

  /** The operation as it is recorded: copied, classified and normalized. */
  #capture(operation = {}) {
    const action = typeof operation?.action === 'string' ? operation.action : '';
    const tabId = operation?.tabId ?? null;
    if (tabId !== null && typeof tabId !== 'number' && typeof tabId !== 'string') {
      throw new TypeError('the tab of an operation must be a number or a string');
    }
    const args = cloneJson(operation?.args ?? null);
    const target = cloneJson(operation?.target ?? null);
    const connector = cloneJson(operation?.connector ?? null);
    const kind = effectiveKind(action, operation?.kind, args, target);
    // A connector operation is bound to its server and to its arguments: the
    // hash of the arguments and their size are part of the record.
    const ofConnector = isConnectorKind(kind);
    // A call of a local connector is a local execution, and it is bound to
    // its operation the way every other connector call is.
    const localConnector = ofConnector && isLocalConnectorCall(action, connector);
    return {
      action,
      kind: ofConnector ? this.#connectorKind(action, kind, args, connector) : kind,
      localConnector,
      args,
      argsHash: ofConnector ? argsHash(args) : null,
      // The size of what the card would show: the indented JSON, not the
      // compact one, so the limit bounds the rows the panel draws.
      argsBytes: ofConnector ? shownSize(args) : 0,
      tabId,
      target,
      connector,
      describe: typeof operation?.describe === 'string' ? operation.describe : null,
    };
  }

  /**
   * The kind of an operation, with the rule of the connectors applied.
   *
   * The card of a connector call shows the kind the call really has: a read
   * the user marked by hand, a write, or the local execution of a program on
   * the computer of the user.
   */
  #kindOf(action, kind, args, target, connector) {
    const effective = effectiveKind(action, kind, args, target);
    if (!isConnectorKind(effective)) return effective;
    return this.#connectorKind(action, effective, args, connector);
  }

  /**
   * The kind of a connector operation.
   *
   * A tool of a connector is a write unless the registry's lookup says it is
   * a read: the tool is pinned, the user marked it "reads only" by hand, the
   * connector does not ask before every call, and the arguments are small
   * enough for a card-less read.
   *
   * The server's own hint is never enough, and a lookup that fails knows
   * nothing, so it lowers nothing.
   *
   * The lookup is asked about the tool as it is now. A user who unmarks a
   * tool, or turns on "ask before every call", changes the answer, and the
   * kind of the tool changes with it: a permit that was issued before is no
   * longer the permit for that call.
   */
  #connectorKind(action, kind, args, connector) {
    if (kind === CONNECTOR_READ) return CONNECTOR_READ;
    // A local connector starts a program on the computer: its calls are a
    // local execution, and they ask every time, whatever the lookup says.
    if (connector && typeof connector === 'object' && connector.kind === 'local') return LOCAL_EXECUTION;
    const lookup = this.#connectorLookup;
    if (typeof lookup !== 'function') return CONNECTOR_WRITE;
    const toolArgs = toolArguments(action, args);
    let facts = null;
    try {
      facts = lookup({
        action,
        args: toolArgs,
        connector,
        tool: namedTool(action, args, connector),
        connectorRef: namedConnector(action, args),
      });
    } catch {
      // A lookup that fails knows nothing about the tool.
      return CONNECTOR_WRITE;
    }
    if (!facts || typeof facts !== 'object') return CONNECTOR_WRITE;
    if (facts.pinned !== true) return CONNECTOR_WRITE;
    if (facts.askEveryCall !== false) return CONNECTOR_WRITE;
    if (facts.access !== 'read' || facts.userMarked !== true) return CONNECTOR_WRITE;
    if (jsonSize(toolArgs) > CONNECTOR_READ_ARGS_MAX_BYTES) return CONNECTOR_WRITE;
    return CONNECTOR_READ;
  }

  /**
   * Whether Full access may run a connector write without a card.
   *
   * Only a tool the user set to "needs approval" does: that mode says the
   * user wants to be asked while they are there, and not while the session
   * runs unattended. Every other mode of a tool asks, however big the
   * arguments are, and a lookup that fails knows nothing.
   *
   * The lookup is asked about the tool as it is now, so a tool that was moved
   * to "always ask" since a permit was issued takes that permit back.
   */
  #connectorAllowsFullAuto(op) {
    if (op.localConnector || typeof this.#connectorLookup !== 'function') return false;
    let facts = null;
    try {
      facts = this.#connectorLookup({
        action: op.action,
        args: toolArguments(op.action, op.args),
        connector: op.connector,
        tool: namedTool(op.action, op.args, op.connector),
        connectorRef: namedConnector(op.action, op.args),
      });
    } catch {
      // A lookup that fails knows nothing about the tool.
      return false;
    }
    return Boolean(facts && facts.pinned === true && facts.askEveryCall === false && facts.permission === 'needs-approval');
  }

  /** Whether an operation is the one a permit was issued for. */
  #matches(record, op) {
    if (op.action !== record.action) return false;
    if (op.kind !== record.kind) return false;
    if (op.tabId !== record.tabId) return false;
    if (!sameValue(op.target, record.target)) return false;
    if (!sameValue(op.args, record.args)) return false;
    if (!sameValue(op.connector, record.connector)) return false;
    if (op.argsHash !== record.argsHash) return false;
    // A write that Full access ran is only still allowed while the tool is
    // the one that mode covers: moving it to "always ask" takes the permit.
    if (record.source === 'full-access' && op.kind === CONNECTOR_WRITE && !this.#connectorAllowsFullAuto(op)) return false;
    return true;
  }

  /** Records a permit and hands out a copy of it. */
  #issuePermit(operation, source, signal = null) {
    const id = newId('permit');
    const record = {
      id,
      sessionId: this.#sessionId,
      revision: this.#revision,
      action: operation.action,
      kind: operation.kind,
      // A call of a local connector is bound to its operation the way every
      // other connector call is.
      localConnector: operation.localConnector === true,
      args: deepFreeze(cloneJson(operation.args)),
      argsHash: operation.argsHash ?? null,
      connector: operation.connector ? deepFreeze(cloneJson(operation.connector)) : null,
      tabId: operation.tabId ?? null,
      target: deepFreeze(cloneJson(operation.target)),
      source,
      revoked: false,
      reason: null,
      detach: null,
    };
    this.#permits.set(id, record);
    if (signal) {
      // The permit belongs to the command that asked for it: an aborted
      // command may not act on it.
      const onAbort = () => this.#revokePermit(id, 'aborted');
      signal.addEventListener('abort', onAbort, { once: true });
      record.detach = () => signal.removeEventListener('abort', onAbort);
    }
    return Object.freeze({
      id: record.id,
      sessionId: record.sessionId,
      revision: record.revision,
      action: record.action,
      kind: record.kind,
      args: record.args,
      argsHash: record.argsHash,
      connector: record.connector,
      tabId: record.tabId,
      target: record.target,
      source,
      approved: true,
    });
  }

  /** Withdraws one permit and lets go of what it held. */
  #revokePermit(id, reason = 'revoked') {
    const record = this.#permits.get(id);
    if (!record) return false;
    this.#permits.delete(id);
    if (record.detach) record.detach();
    record.revoked = true;
    record.reason = reason;
    return true;
  }

  /** Withdraws one question without touching the others. */
  #withdraw(id, reason) {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    this.#pending.delete(id);
    if (entry.detach) entry.detach();
    entry.settle({ approved: false, reason, request: entry.request });
    this.#announceSettled(entry.request, false, reason);
    return true;
  }

  /**
   * Tells the observer how a question ended.
   *
   * The notice carries the identity of the question and its outcome, and
   * nothing else: no arguments, no target, no value, no permit. It is frozen,
   * so what the observer saw cannot change afterwards.
   *
   * An observer that throws is a problem of the observer: the answer it was
   * told about does not change, and the question it belongs to is already
   * settled.
   */
  #announceSettled(request, approved, reason) {
    const payload = Object.freeze({
      id: request.id,
      sessionId: request.sessionId,
      revision: request.revision,
      approved: approved === true,
      reason: typeof reason === 'string' && reason ? reason : 'unknown',
    });
    try {
      this.#onRequestSettled(payload);
    } catch {
      // The observer cannot change what happened.
    }
  }

  /** Tells the UI about a mode change, without letting it break the mode. */
  #notify(state) {
    try {
      this.#onChange(state);
    } catch {
      // The panel's problem is not the mode's problem.
    }
  }
}
