// The shape of one connector, and the rules that keep a list of them clean.
//
// A connector is one MCP server the user added: a remote one the agent calls
// over the network, or a local one the private build starts on the computer.
// The list of them lives in its own storage key, not in the settings, so an
// ordinary settings save never touches it (see connectors/store.js).
//
// The rules of the design:
// - one id per connector, never given out twice; the slug that names its
//   tools is fixed when it is created, so a rename does not change it,
// - display names are unique, compared without case,
// - exactly one of `remote` and `local` is set, and it is the one the kind
//   names,
// - a remote connector may have no address at all: the user can say that the
//   whole address is a secret, and a backup then leaves it out and the
//   connector comes back asking for it,
// - a malformed item is dropped and the rest of the list is kept,
// - the store build has no native host, so a local connector read there keeps
//   its place in the list but holds no command and cannot be switched on.

/** The kinds of connector there are. */
export const CONNECTOR_KINDS = ['remote', 'local'];

/** The sign-in methods a connector can use. */
export const AUTH_TYPES = ['none', 'bearer', 'headers', 'oauth'];

/** How many characters of the name a slug holds. */
const SLUG_NAME_MAX = 16;

/**
 * Whether a local connector needs a command to be kept. The store build has
 * no native host and keeps the item inert, with an empty command. The first
 * entry is the private build: the packaging step removes it.
 */
const LOCAL_NEEDS_COMMAND = [
  // @store-strip-start
  true,
  // @store-strip-end
  false,
][0];

/** How many characters of the id a slug ends with. */
const SLUG_ID_CHARS = 4;

/**
 * A new id for a connector. It is random, so two connectors never share one.
 * The store keeps the ids of removed connectors and refuses them again.
 */
export function newConnectorId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `c_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The slug of a connector: its name in lower case, the letters and the digits
 * joined by underscores, and the first four characters of its id. It is fixed
 * when the connector is created, so a rename keeps the names of its tools.
 */
export function slugFor(name, id) {
  const base = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, SLUG_NAME_MAX)
    .replace(/_+$/, '');
  const tail = idTail(id);
  return base ? `${base}_${tail}` : tail;
}

/** The four characters of an id a slug ends with. */
function idTail(id) {
  const hex = String(id ?? '').replace(/^c_/, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return hex.slice(0, SLUG_ID_CHARS) || '0000';
}

/** The name a connector's tool is called by in the model's tool table. */
export function toolAlias(slug, tool) {
  return `mcp__${slug}__${tool}`;
}

/** The longest display name a connector can have. */
const NAME_MAX = 64;

/** The longest account email a connector keeps. */
const ACCOUNT_EMAIL_MAX = 160;

/** The permission modes a tool of a connector can hold. */
const TOOL_MODES = ['always-allow', 'needs-approval', 'always-ask', 'blocked'];

/** Characters that do not show, or that reorder the text around them. */
const HIDDEN_NAME_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/**
 * A display name as it is kept: hidden and control characters removed, runs
 * of spaces made one, the ends trimmed, and no more than 64 characters.
 */
export function cleanName(name) {
  return String(name ?? '').replace(HIDDEN_NAME_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim();
}

/** The form of a name that is compared. */
export function nameKey(name) {
  return cleanName(name).toLowerCase();
}

/**
 * The email of the account of a connector, as it is kept: hidden and control
 * characters taken out, the ends trimmed, and no more than 160 characters.
 *
 * A value that is not a string is no email at all, so the caller can tell an
 * email the user typed — an empty one included, which says that the user
 * cleared it — from a connector that never had one.
 */
export function cleanAccountEmail(value) {
  if (typeof value !== 'string') return undefined;
  return value.replace(HIDDEN_NAME_CHARS, ' ').trim().slice(0, ACCOUNT_EMAIL_MAX);
}

/**
 * The permission mode of every tool of a connector, as it is kept: a plain
 * object whose keys are the names the server gave the tools and whose values
 * are one of the four modes. A name that cannot be a key of a plain map, and
 * a value that is not a mode, are left out.
 */
export function normalizeToolModes(raw) {
  if (!isObject(raw)) return {};
  const modes = {};
  for (const [tool, value] of Object.entries(raw)) {
    if (!safeKey(tool)) continue;
    if (!TOOL_MODES.includes(value)) continue;
    modes[tool] = value;
  }
  return modes;
}

/** True for a key that can be stored in a map without touching the prototype. */
function safeKey(key) {
  return Boolean(key) && key !== '__proto__';
}

/** True for an id the store hands out or accepts. */
export function validId(value) {
  // `__proto__` is refused: it cannot be a key of a plain map.
  return typeof value === 'string' && value !== '__proto__' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** The connector of a list with this name, compared without case. */
export function findByName(items, name, exceptId = '') {
  const key = nameKey(name);
  if (!key) return null;
  return items.find((item) => item?.id !== exceptId && nameKey(item.name) === key) ?? null;
}

/**
 * The clean list of connectors in a stored value. A malformed item is dropped
 * and the rest of the list is kept. Two connectors with the same name, id or
 * slug cannot be told apart, so only the first of them is kept.
 */
export function normalizeConnectors(raw) {
  return keepFirst(raw).map((entry) => entry.item);
}

/**
 * The entries of a stored list that are kept, each as { raw, item }: the
 * stored value and its clean form. The store writes only these back, so a
 * hidden duplicate can never come back after the row beside it is changed.
 */
export function keepFirst(raw) {
  if (!Array.isArray(raw)) return [];
  const names = new Set();
  const ids = new Set();
  const slugs = new Set();
  const kept = [];
  for (const entry of raw) {
    const item = normalizeConnector(entry);
    if (!item) continue;
    // A repeated name, id or slug would give two connectors the same label or
    // the same tool names.
    const key = nameKey(item.name);
    if (names.has(key) || ids.has(item.id) || slugs.has(item.slug)) continue;
    names.add(key);
    ids.add(item.id);
    slugs.add(item.slug);
    kept.push({ raw: entry, item });
  }
  return kept;
}

/**
 * One connector as it is stored, or null when the stored value is malformed.
 * Fields the design does not know are removed, so a file that carries extra
 * keys never puts them into the model.
 */
export function normalizeConnector(raw) {
  if (!isObject(raw)) return null;
  if (!validId(raw.id)) return null;
  const id = raw.id;
  const name = cleanName(raw.name);
  if (!name) return null;
  if (!CONNECTOR_KINDS.includes(raw.kind)) return null;
  const kind = raw.kind;
  // Exactly one body is set, and it is the one the kind names.
  const hasRemote = isObject(raw.remote);
  const hasLocal = isObject(raw.local);
  if (hasRemote === hasLocal) return null;
  if (kind === 'remote' && !hasRemote) return null;
  if (kind === 'local' && !hasLocal) return null;

  const item = {
    id,
    name,
    kind,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : false,
    remote: null,
    local: null,
    auth: normalizeAuth(raw.auth),
    pinned: normalizePinned(raw.pinned),
    toolPrefs: {},
    slug: '',
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
  };
  if (kind === 'remote') {
    const url = typeof raw.remote.url === 'string' ? raw.remote.url.trim() : '';
    // The user can say that the whole address is a secret. A backup that
    // leaves out every secret then keeps no address at all, and the connector
    // comes back asking for it, so it is kept and not dropped as malformed.
    const secretAddress = raw.remote.secretAddress === true;
    const addressOmitted = raw.remote.addressOmitted === true;
    if (!url) {
      if (!addressOmitted) return null;
      item.remote = { url: '', addressOmitted: true, ...(secretAddress ? { secretAddress: true } : {}) };
    } else {
      if (!isAbsoluteUrl(url)) return null;
      item.remote = secretAddress ? { url, secretAddress: true } : { url };
    }
  } else {
    const command = typeof raw.local.command === 'string' ? raw.local.command.trim() : '';
    // The store build keeps a local connector without a command, so its own
    // output reads back unchanged.
    if (!command && LOCAL_NEEDS_COMMAND) return null;
    item.local = {
      preset: typeof raw.local.preset === 'string' ? raw.local.preset : '',
      command,
      args: stringList(raw.local.args),
      cwd: typeof raw.local.cwd === 'string' ? raw.local.cwd : '',
      envNames: stringList(raw.local.envNames),
      // The program the host resolved, once it looked at it. It is part of
      // the identity of the connector, so a program that moved is a
      // different destination.
      program: typeof raw.local.program === 'string' ? raw.local.program : '',
      // A backup that leaves out the arguments marks that, so the connector
      // is not started with half a command line.
      ...(raw.local.argsOmitted === true ? { argsOmitted: true } : {}),
    };
  }
  // The email the user typed is kept as it is, an empty one included: an
  // empty one says that the user cleared it, which is not the same as never
  // having typed one. A connector that has none keeps no key at all.
  if (typeof raw.accountEmail === 'string') item.accountEmail = cleanAccountEmail(raw.accountEmail);
  // The modes of the tools travel with the connector, so a backup and a
  // restore keep what the user chose. They are only written when there is
  // one, so an item that never had a mode stays the shape it was.
  const toolModes = normalizeToolModes(raw.toolModes);
  if (Object.keys(toolModes).length) item.toolModes = toolModes;
  if (raw.onboardingDraft === true && !item.enabled && !item.pinned.fingerprint) {
    item.onboardingDraft = true;
  }
  // A slug that is there but unusable makes the item malformed: it would
  // change the names of its tools. A missing one is derived.
  if (raw.slug !== undefined && !validSlug(raw.slug)) return null;
  item.slug = raw.slug ?? slugFor(name, id);
  item.toolPrefs = normalizeToolPrefs(raw.toolPrefs, item.slug);
  return kind === 'local' ? localItem(item) : item;
}

/**
 * The sign-in of a connector: the method, the key, the header values and the
 * values of the environment variables. A method the design does not know is
 * no sign-in at all.
 */
function normalizeAuth(raw) {
  const type = AUTH_TYPES.includes(raw?.type) ? raw.type : 'none';
  return {
    type,
    token: typeof raw?.token === 'string' ? raw.token : '',
    headers: stringMap(raw?.headers),
    env: stringMap(raw?.env),
  };
}

/**
 * The approval of one tool list: the fingerprint of the list the user saw,
 * when it was approved, and the tools it covered. An empty fingerprint means
 * the connector is not approved. A pin of a connector that signs in also
 * carries the generation of the account it was approved for, so an approval
 * of one account is never read back as an approval of the next one.
 */
export function normalizePinned(raw) {
  const authGeneration = Number.isSafeInteger(raw?.authGeneration) && raw.authGeneration > 0 ? raw.authGeneration : 0;
  return {
    fingerprint: typeof raw?.fingerprint === 'string' ? raw.fingerprint : '',
    approvedAt: Number.isFinite(raw?.approvedAt) ? raw.approvedAt : 0,
    ...(authGeneration > 0 ? { authGeneration } : {}),
    tools: normalizeToolList(raw?.tools),
  };
}

/** The tools of an approved list, with what the user chose for each of them. */
function normalizeToolList(raw) {
  if (!isObject(raw)) return {};
  const tools = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!safeKey(name)) continue;
    tools[name] = { enabled: value?.enabled === true, access: value?.access === 'read' ? 'read' : 'write' };
  }
  return tools;
}

/**
 * The user's own choices per tool: whether the tool is on, whether it only
 * reads, the name it is called by and the permission mode it was given. The
 * alias is derived again from the slug and the tool name, so an alias that
 * came from a file is never trusted. The reference is the fingerprint of the
 * tool list the choice came from, so a tool that changed its meaning does not
 * inherit the mark — and the mode is bound to that same list.
 */
export function normalizeToolPrefs(raw, slug, previous = {}) {
  if (!isObject(raw)) return {};
  const prefs = {};
  for (const [tool, value] of Object.entries(raw)) {
    if (!safeKey(tool)) continue;
    const mode = modeOf(value, previous[tool]);
    prefs[tool] = {
      enabled: value?.enabled === true,
      access: value?.access === 'read' ? 'read' : 'write',
      alias: toolAlias(slug, tool),
      reference: referenceOf(value, previous[tool]),
      ...(mode ? { mode } : {}),
    };
  }
  return prefs;
}

/**
 * The permission mode a preference carries. A change that names no mode of
 * its own keeps the one the connector already had for that list, so moving a
 * switch never drops the mode the user chose. A mode the design does not know
 * is no mode at all.
 */
function modeOf(value, previous) {
  if (TOOL_MODES.includes(value?.mode)) return value.mode;
  return TOOL_MODES.includes(previous?.mode) ? previous.mode : '';
}

/**
 * The list a tool preference came from. A change that carries no list of its
 * own keeps the one the connector already had.
 */
function referenceOf(value, previous) {
  if (typeof value?.reference === 'string' && value.reference) return value.reference;
  if (typeof previous?.reference === 'string') return previous.reference;
  return '';
}

/**
 * The tool preferences that apply to an approved list: the ones whose tool is
 * in the list, and whose reference is the fingerprint of that list. A choice
 * made for another list applies to nothing.
 */
export function prefsForTools(prefs, toolNames = [], fingerprint = '') {
  const names = new Set(Array.isArray(toolNames) ? toolNames : []);
  const out = {};
  for (const [tool, pref] of Object.entries(prefs ?? {})) {
    if (!names.has(tool)) continue;
    if (!pref?.reference || pref.reference !== fingerprint) continue;
    out[tool] = pref;
  }
  return out;
}

/**
 * A local connector. The store build has no native host, so there it keeps
 * its place in the list but holds no command and cannot be switched on. The
 * first entry is the private build: the packaging step removes it, so the
 * store build reads the second one.
 */
function localItem(item) {
  const omitted = item.local?.argsOmitted ? { argsOmitted: true } : {};
  return [
    // @store-strip-start
    { ...item, local: { ...item.local, ...omitted } },
    // @store-strip-end
    { ...item, enabled: false, local: { preset: '', command: '', args: [], cwd: '', envNames: [], program: '', ...omitted } },
  ][0];
}

/**
 * The identity of the endpoint of a connector: what its key, its approval and
 * its pin are bound to. For a remote connector it is the origin and the path;
 * the query and the fragment are not part of it. For a local one it is the
 * resolved command, every argument, the working directory and the names of
 * the environment variables. The values of those variables are never part of
 * it, and neither is the secret a query string may hold.
 */
export async function endpointHash(item) {
  return hashText(endpointIdentity(item));
}

/**
 * The identity a secret is bound to. It is the identity of the endpoint, and
 * for a remote connector it also covers the query string: a query can point at
 * another resource of the same server, so a secret must not travel to it. The
 * command of a local connector never matches on its own.
 */
export async function secretIdentityHash(item) {
  return hashText(secretIdentity(item));
}

/** What the identity hash is taken over. */
function endpointIdentity(item) {
  if (item?.kind === 'local') {
    const local = item.local ?? {};
    const names = [...new Set([...stringList(local.envNames), ...Object.keys(item.auth?.env ?? {})])].sort();
    // The program the host resolved is the program that runs, so it is part
    // of the identity. Before the first look the command itself stands for
    // it.
    // The command is part of it as well: editing the command while the old
    // resolved program stays does not keep the identity.
    return JSON.stringify(['local', String(local.command ?? ''), String(local.program ?? ''), stringList(local.args), String(local.cwd ?? ''), names]);
  }
  const url = parseUrl(item?.remote?.url);
  return JSON.stringify(['remote', url?.origin ?? '', url?.pathname ?? '']);
}

/** What the identity of a secret is taken over. */
function secretIdentity(item) {
  if (item?.kind === 'local') return endpointIdentity(item);
  const url = parseUrl(item?.remote?.url);
  return JSON.stringify(['remote', url?.origin ?? '', url?.pathname ?? '', url?.search ?? '']);
}

/** The address of a connector, or null when there is none to read. */
function parseUrl(value) {
  try {
    return new URL(String(value ?? ''));
  } catch {
    return null;
  }
}

/** The hash of a text, as the design writes it. */
async function hashText(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

/** True for a plain object, and not an array. */
function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The strings of a list, and nothing else. */
function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === 'string');
}

/** The string values of a map, and nothing else. */
function stringMap(value) {
  if (!isObject(value)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (safeKey(key) && typeof entry === 'string') out[key] = entry;
  }
  return out;
}

/**
 * The values of a map, blanked. The names stay, so the shape of the map does:
 * a value that is taken out takes its name with it.
 */
export function blankValues(values = {}) {
  if (!isObject(values)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(values)) {
    if (typeof entry === 'string') out[key] = '';
  }
  return out;
}

/** True for a slug the model can use: lower case letters, digits and underscores. */
function validSlug(value) {
  return typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value);
}

/** True for an http or https address the browser can read. */
function isAbsoluteUrl(value) {
  try {
    const url = new URL(value);
    // Only web addresses, and never one that carries a name and a password.
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}
