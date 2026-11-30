// The importer of an mcp.json file.
//
// A pure parser: it reads a text and says what the connectors in it are. It
// writes nothing, it keeps no secret longer than the call, and the same text
// always gives the same answer.
//
// The shape it reads is the one the tools of the trade use:
//
//   { "mcpServers": { "name": { "url": "https://…" } } }
//
// The map may be called "servers" instead (VS Code), and a file that holds the
// map at the top is read as well.
//
// The rules of the design:
// - a "url" entry is a remote connector, a "command" entry is a local one,
// - a key is a credential: it never shows in a name or in an address, it goes
//   into the credential fields of the connector,
// - an address that holds a key is a secret address: the page shows its
//   origin only, and a backup leaves it out,
// - an entry that is both a url and a command is refused,
// - a local connector needs the private build and its own approval,
// - a hostile file is refused with a message a person can read.
//
// What it gives back:
// - `entries`: the connectors of the file, each as { name, kind, address,
//   authKind, problems }. The address never holds a secret: it has no query
//   and no name and password,
// - `refused`: the entries of the file that may not be saved, with the reason
//   in their problems,
// - `connectors`: the drafts of the store, one per entry of `entries`, keyed
//   by the index of that entry. Only the worker holds this.
//
// The words of the problems of an entry (the page shows them):
//
//   connector.import.secretAddress   the whole address is a secret
//   connector.import.keyMoved        a key left the address for a header
//   connector.import.needsConfirmation  the address needs the user's yes
//   connector.import.localApproval   a local connector needs its own approval
//   connector.import.privateBuild    a local connector needs the private build
//   connector.import.badUrl          the address is not a usable address
//   connector.import.badHeader       a header may not be sent
//   connector.import.badEnv          a variable of the environment is not usable
//   connector.import.badCommand      the command is not usable
//   connector.import.notAnEntry      this server is not a connector
//   connector.import.bothWays        this server has an address and a command
//   connector.import.noWay           this server has neither of them
//   connector.import.oneSignIn       a key and headers do not fit together

import { STORE_BUILD } from '../lib/build.js';
import { addressNeedsConfirmation, validateConnectorUrl, validateHeader } from './http-transport.js';
import { cleanName, nameKey } from './model.js';

/** The largest file the importer reads. */
export const MAX_IMPORT_BYTES = 256 * 1024;

/** The most servers one file may hold. */
export const MAX_IMPORT_ENTRIES = 50;

/**
 * The names that may never be a key of a map: they touch the prototype of
 * every object that reads them.
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The names of a query that hold a key. A key in the query of an address is a
 * credential like any other: it leaves the address and goes into the
 * credential fields, or the whole address becomes a secret.
 */
const KEY_QUERY = /^(x[-_])?(api[-_]?key|apikey|key|token|access[-_]?token|auth|authorization|secret|password|passwd|pwd|sig|signature|credential)$/i;

/** A failure of the importer. The code says what it was, so the page can word it. */
export class ImportError extends Error {
  constructor(message, { code = 'invalid' } = {}) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
  }
}

/**
 * Reads a file of connectors and says what is in it.
 *
 * The whole file is refused when it is hostile: it is not a JSON file, it is
 * too big, it holds too many servers, or it holds a key that would touch the
 * prototype. One bad entry does not refuse the others: it is listed with the
 * reason and is not saved.
 */
export function parseImport(text) {
  const source = String(text ?? '');
  if (!source.trim()) throw new ImportError('This file is empty.', { code: 'empty' });
  if (new TextEncoder().encode(source).length > MAX_IMPORT_BYTES) {
    throw new ImportError(`This file is bigger than ${MAX_IMPORT_BYTES / 1024} KB.`, { code: 'too-large' });
  }
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new ImportError('This file is not a JSON file.', { code: 'not-json' });
  }
  if (!isObject(parsed)) throw new ImportError('This file is not a list of connectors.', { code: 'not-object' });
  const servers = serverMap(parsed);
  if (!servers) throw new ImportError('This file holds no servers.', { code: 'no-servers' });
  const names = Object.keys(servers);
  if (!names.length) throw new ImportError('This file holds no servers.', { code: 'no-servers' });
  if (names.length > MAX_IMPORT_ENTRIES) {
    throw new ImportError(`This file holds more than ${MAX_IMPORT_ENTRIES} servers.`, { code: 'too-many' });
  }
  const entries = [];
  const refused = [];
  const connectors = new Map();
  for (const name of names) {
    if (FORBIDDEN_KEYS.has(name)) throw new ImportError('This file holds a key that is not allowed.', { code: 'prototype-key' });
    const raw = servers[name];
    if (!isObject(raw)) {
      refused.push(entryOf(fallbackName(name, raw), 'remote', '', 'none', ['connector.import.notAnEntry']));
      continue;
    }
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_KEYS.has(key)) throw new ImportError('This file holds a key that is not allowed.', { code: 'prototype-key' });
    }
    // The maps inside an entry are checked as well.
    for (const inner of [raw.headers, raw.env]) {
      if (isObject(inner) && Object.keys(inner).some((key) => FORBIDDEN_KEYS.has(key))) {
        throw new ImportError('This file holds a key that is not allowed.', { code: 'prototype-key' });
      }
    }
    const built = buildEntry(name, raw);
    if (built.refused) {
      refused.push(built.entry);
      continue;
    }
    connectors.set(entries.length, built.draft);
    entries.push(built.entry);
  }
  return { entries, refused, connectors };
}

/**
 * A name no other connector has: the name itself, or the name with a number
 * after it.
 *
 * The names are compared without case, like the store compares them.
 */
export function freeName(name, taken) {
  const base = cleanName(name) || 'Connector';
  const used = taken instanceof Set ? taken : new Set(taken ?? []);
  if (!used.has(nameKey(base))) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = cleanName(`${base.slice(0, 60)} ${n}`);
    if (!used.has(nameKey(candidate))) return candidate;
  }
  return cleanName(`${base.slice(0, 50)} ${Date.now()}`);
}

/**
 * The map of the servers of a file: the one it calls "mcpServers", the one it
 * calls "servers", or the file itself when it holds the map at the top.
 */
function serverMap(parsed) {
  for (const key of ['mcpServers', 'servers']) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
    const value = parsed[key];
    if (!isObject(value)) throw new ImportError('This file is not a list of connectors.', { code: 'not-object' });
    return value;
  }
  const values = Object.values(parsed);
  if (!values.length) return null;
  if (!values.every((value) => isObject(value))) return null;
  const holdsEntry = values.some((value) => typeof value.url === 'string' || typeof value.command === 'string');
  return holdsEntry ? parsed : null;
}

/**
 * One entry of the file: the connector it is, and the draft the store takes.
 *
 * An entry that may not be saved comes back with the reason in `refused`, and
 * the reason is one of its problems as well.
 */
function buildEntry(name, raw) {
  const label = cleanName(name) || fallbackName(raw);
  const hasUrl = raw.url !== undefined && raw.url !== null;
  const hasCommand = raw.command !== undefined && raw.command !== null;
  if ((hasUrl && typeof raw.url !== 'string') || (hasCommand && typeof raw.command !== 'string')) {
    return { refused: 'connector.import.notAnEntry', entry: entryOf(label, 'remote', '', 'none', ['connector.import.notAnEntry']) };
  }
  if (hasUrl && hasCommand) {
    return { refused: 'connector.import.bothWays', entry: entryOf(label, 'remote', '', 'none', ['connector.import.bothWays']) };
  }
  if (!hasUrl && !hasCommand) {
    return { refused: 'connector.import.noWay', entry: entryOf(label, 'remote', '', 'none', ['connector.import.noWay']) };
  }
  return hasCommand ? buildLocal(label, raw) : buildRemote(label, raw);
}

/**
 * A remote connector of the file.
 *
 * The address is checked with the rules of the client: https, or http on this
 * computer, and never a name and a password or a # part. A key in the query
 * leaves the address and goes into the credential fields; what is left of the
 * address is a secret address when a path or a value of it looks like a key.
 */
function buildRemote(initialLabel, raw) {
  let label = initialLabel;
  const problems = [];
  let url;
  try {
    url = validateConnectorUrl(String(raw.url ?? '').trim());
  } catch {
    return { refused: 'connector.import.badUrl', entry: entryOf(label, 'remote', '', 'none', ['connector.import.badUrl']) };
  }

  // The headers of the file are credentials: they go into the credential
  // fields and never into the name or the address.
  const headers = {};
  let token = '';
  const rawHeaders = isObject(raw.headers) ? raw.headers : {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const bearer = bearerOf(name, value);
    if (bearer) {
      token = bearer;
      continue;
    }
    const header = headerOf(name, value);
    if (!header) {
      problems.push('connector.import.badHeader');
      continue;
    }
    headers[header.name] = header.value;
  }

  // A key in the query of the address is a credential like any other.
  const moved = [];
  const kept = [];
  let secret = false;
  for (const [name, value] of url.searchParams.entries()) {
    if (!KEY_QUERY.test(name)) {
      kept.push([name, value]);
      continue;
    }
    const header = headerOf(name, value);
    if (header) {
      moved.push(header);
      continue;
    }
    // The key cannot leave the address as a header, so the whole address
    // holds it and becomes a secret.
    kept.push([name, value]);
    secret = true;
  }
  for (const header of moved) headers[header.name] = header.value;
  if (moved.length) problems.push('connector.import.keyMoved');

  const address = new URL(url.href);
  address.search = '';
  for (const [name, value] of kept) address.searchParams.append(name, value);

  // The address is a secret when a part of it looks like a key: the user has
  // to say so, the page shows the origin only, and a backup leaves it out.
  // The credentials of the file: a name never repeats one, and an address that
  // holds one is a secret address whatever its path looks like.
  const secretsOfEntry = [token, ...Object.values(headers)].filter((value) => typeof value === 'string' && value.length >= 4);
  if (!secret && secretsOfEntry.some((value) => address.pathname.includes(value))) secret = true;
  if (!secret && pathHasKey(address.pathname)) secret = true;
  if (!secret && kept.some(([, value]) => looksLikeKey(value))) secret = true;
  if (secret) problems.push('connector.import.secretAddress');

  // An address that is not protected, or that points into a network of the
  // user's own, is used only when the user says that they know it. The page
  // asks for that with the box of the entry.
  if (addressNeedsConfirmation(address.href)) problems.push('connector.import.needsConfirmation');

  // A name that repeats a credential would show it on the page: the name of
  // the host stands in for it.
  if (secretsOfEntry.some((value) => label.includes(value))) label = fallbackName('', raw);
  const type = token ? 'bearer' : (Object.keys(headers).length ? 'headers' : 'none');
  if (token && Object.keys(headers).length) problems.push('connector.import.oneSignIn');
  const draft = {
    name: label,
    kind: 'remote',
    remote: { url: address.href, ...(secret ? { secretAddress: true } : {}) },
    auth: {
      type,
      token: type === 'bearer' ? token : '',
      headers: type === 'headers' ? headers : {},
      env: {},
    },
  };
  return {
    entry: entryOf(label, 'remote', secret ? address.origin : `${address.origin}${address.pathname}`, type, problems),
    draft,
  };
}

/**
 * A local connector of the file.
 *
 * The command, its arguments and the names of its variables are shown for
 * review; the values of the variables are credentials and go into the
 * credential fields. The store build has no native host, so there the entry
 * is listed and not saved.
 */
function buildLocal(initialLabel, raw) {
  let label = initialLabel;
  const problems = [];
  const command = String(raw.command ?? '').trim();
  if (!command) {
    return { refused: 'connector.import.badCommand', entry: entryOf(label, 'local', '', 'none', ['connector.import.badCommand']) };
  }
  const args = [];
  for (const arg of Array.isArray(raw.args) ? raw.args : []) {
    if (typeof arg !== 'string') {
      problems.push('connector.import.badCommand');
      continue;
    }
    // The arguments are positional: an empty one is a value, and is kept.
    args.push(arg);
  }
  const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : '';
  const env = {};
  for (const [name, value] of Object.entries(isObject(raw.env) ? raw.env : {})) {
    if (typeof value === 'string') env[name] = value;
    else if (typeof value === 'number') env[name] = String(value);
    else problems.push('connector.import.badEnv');
  }
  // A name never repeats a value of the environment.
  if (Object.values(env).some((value) => value.length >= 4 && label.includes(value))) label = fallbackName('', raw);
  // A local connector runs a program on the computer of the user: it needs
  // the private build and its own approval before it runs.
  problems.push('connector.import.localApproval');
  if (STORE_BUILD) {
    problems.push('connector.import.privateBuild');
    return { refused: 'connector.import.privateBuild', entry: entryOf(label, 'local', command, 'none', problems) };
  }
  const draft = {
    name: label,
    kind: 'local',
    local: { preset: '', command, args, cwd, envNames: Object.keys(env) },
    auth: { type: 'none', token: '', headers: {}, env },
  };
  return { entry: entryOf(label, 'local', command, 'none', problems), draft };
}

/** The entry as the page shows it. */
function entryOf(name, kind, address, authKind, problems) {
  return { name, kind, address, authKind, problems };
}

/**
 * The token of an "Authorization: Bearer …" header.
 *
 * The extension sets that header itself, so it may not be set by hand: the
 * value of the file becomes the key of the connector instead.
 */
function bearerOf(name, value) {
  if (String(name ?? '').trim().toLowerCase() !== 'authorization') return '';
  const match = /^bearer\s+(.+)$/i.exec(String(value ?? '').trim());
  return match ? match[1].trim() : '';
}

/** A header of the file, when the rules of the design allow it. */
function headerOf(name, value) {
  try {
    const header = validateHeader(name, value);
    return { name: header.name, value: header.value };
  } catch {
    return null;
  }
}

/**
 * Whether a text looks like a key: long, mixed, and not a plain word.
 *
 * It is a guess, and a guess is enough here: a text that looks like a key
 * makes the address a secret address, and the user can say that it is not.
 */
function looksLikeKey(text) {
  const value = String(text ?? '');
  if (value.length < 16) return false;
  // A token with dots (a JWT) is a key whatever else it holds.
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(value)) return true;
  if (!/^[A-Za-z0-9_+/=~-]+$/.test(value)) return false;
  if (!/[A-Za-z]/.test(value)) return false;
  // A word is not a key: it has no digit and no capital letter.
  return /\d/.test(value) || /[A-Z]/.test(value);
}

/** Whether a part of the path of an address looks like a key. */
function pathHasKey(pathname) {
  return String(pathname ?? '')
    .split('/')
    .some((segment) => looksLikeKey(safeDecode(segment)));
}

/** The text of a part of an address, when it can be read. */
function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The name of a connector when the file gives none that can be used. */
function fallbackName(name, raw) {
  if (typeof raw?.url === 'string') {
    try {
      const host = cleanName(new URL(raw.url).hostname);
      if (host) return host;
    } catch {
      // The address is read by the rules of the address, not here.
    }
  }
  if (typeof raw?.command === 'string') {
    const first = cleanName(String(raw.command).trim().split(/\s+/)[0] ?? '');
    if (first) return first;
  }
  return cleanName(name) || 'Connector';
}

/** True for a plain object, and not an array. */
function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
