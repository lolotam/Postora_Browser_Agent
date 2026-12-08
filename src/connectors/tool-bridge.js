// The tools of the connectors: as the model sees them, and as the executor runs
// them.
//
// The bridge turns the tool list of a connector into entries of the executor's
// tool table and into definitions the model sees, and it keeps the rules of
// the design:
// - a name is data: the characters that do not show, and the ones that reorder
//   the text around them, are removed, and a name that cannot be read at all
//   is dropped rather than renamed,
// - the name the model sees is the alias; the name the server knows is kept
//   for the dispatch, so a cleaned name never changes what is called,
// - two tools that clean to one name are both dropped, and a name that
//   clashes with another tool of the whole table is dropped as well; a dropped
//   tool cannot be called through the meta-tool either,
// - a description is cut to 1000 characters and a schema over 8 KB is
//   replaced by a plain object,
// - at most 40 tools of the connectors go into the tool list of the model;
//   the rest stay reachable through the two meta-tools,
// - everything a server says is scrubbed of the secrets of its own connector
//   and framed as data, so a result cannot close its own frame, and every
//   label of the frame is written here and never carries a name of the server.

import { untrustedDataBlock } from '../agent/prompt.js';
import { redactSecretReadOutput } from '../agent/redaction.js';
import { replaceNeedles } from '../lib/replace-needles.js';
import { toolAlias } from './model.js';
import { stableJson } from './fingerprint.js';

/** The most tools of the connectors the model sees in one task. */
export const CONNECTOR_TOOL_BUDGET = 40;

/** The longest description of a tool the model sees. */
export const DESCRIPTION_MAX_CHARS = 1000;

/** The biggest input schema of a tool; a bigger one is replaced. */
export const SCHEMA_MAX_BYTES = 8 * 1024;

/** The biggest result of a tool the model sees; a bigger one is cut. */
export const RESULT_MAX_BYTES = 64 * 1024;

/** The longest name of a tool or of a connector the model sees. */
export const NAME_MAX_CHARS = 64;

/** The longest whole name of a tool, as every provider accepts it. */
export const TOOL_ALIAS_MAX = 64;

/** The shortest secret that is taken out of a result. */
const SECRET_MIN_CHARS = 4;

/** The shortest run of a secret that is taken out of a result. */
const SECRET_RUN_CHARS = 8;

// Characters that do not show, or that reorder the text around them. The line
// separators are among them: a name that carries one would break a line of
// the prompt or of a frame.
const HIDDEN_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/** The two meta-tools, always present once a connector is switched on. */
export const CONNECTOR_TOOLS_DEFINITION = Object.freeze({
  name: 'connector_tools',
  description: 'List the tools of one connector: their names and one line about each. Use it for a connector whose tools are not in your own tool list.',
  parameters: {
    type: 'object',
    properties: { connector: { type: 'string', description: 'The name of the connector' } },
    required: ['connector'],
    additionalProperties: false,
  },
});

export const CONNECTOR_CALL_DEFINITION = Object.freeze({
  name: 'connector_call',
  description: 'Call one tool of a connector by name. It goes through the same checks as a direct tool call.',
  parameters: {
    type: 'object',
    properties: {
      connector: { type: 'string', description: 'The name of the connector' },
      tool: { type: 'string', description: 'The name of the tool, as the list of the connector showed it' },
      arguments: { type: 'object', description: 'The arguments of the tool', additionalProperties: true },
    },
    required: ['connector', 'tool'],
    additionalProperties: false,
  },
});

/**
 * A value as text, whatever it is. A symbol, or a value that cannot be turned
 * into text at all, is nothing: the cleaning never throws.
 */
export function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol' || value === null || value === undefined) return '';
  try {
    const text = String(value);
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/**
 * The name of a tool as the model sees it: the characters that do not show are
 * removed, the ones a provider does not accept become an underscore, and the
 * name is cut so the whole alias stays within the length every provider
 * accepts. The name the server knows is not touched: it is what the call is
 * sent with.
 */
export function cleanToolName(name, maxLength = NAME_MAX_CHARS) {
  const text = asText(name).replace(HIDDEN_CHARS, '');
  const cleaned = text.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return '';
  return cleaned.slice(0, Math.max(0, maxLength)).replace(/_+$/, '');
}

/**
 * The name of a connector as the model sees it: the characters that do not
 * show become a space, the runs of spaces become one, and the name is cut.
 */
export function cleanDisplayName(name) {
  return asText(name)
    .replace(HIDDEN_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX_CHARS)
    .trim();
}

/** The description of a tool as the model sees it: cleaned and cut. */
export function cleanDescription(text) {
  return asText(text)
    .replace(HIDDEN_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DESCRIPTION_MAX_CHARS);
}

/**
 * The input schema of a tool as the model sees it. A schema that is not an
 * object drops the tool; a schema over the limit is replaced by a plain
 * object, and the tool is marked as simplified.
 */
export function cleanSchema(schema) {
  if (!isPlainObject(schema)) return null;
  if (schema.type !== undefined && schema.type !== 'object') return null;
  let bytes = Infinity;
  try {
    bytes = new TextEncoder().encode(stableJson(schema)).length;
  } catch {
    bytes = Infinity;
  }
  if (bytes > SCHEMA_MAX_BYTES) {
    return { schema: { type: 'object', additionalProperties: true }, simplified: true };
  }
  return { schema, simplified: false };
}

/** The alias of a tool: what the model calls it. */
export function aliasFor(slug, modelName) {
  return toolAlias(String(slug ?? ''), String(modelName ?? ''));
}

/**
 * The text of a result of a server, as it is shown to the model.
 *
 * Only the text parts travel. An image or an audio part is not sent to the
 * model in this release, and the answer says so.
 */
export function resultText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const lines = [];
  let images = 0;
  let audio = 0;
  let other = 0;
  for (const part of parts) {
    const type = typeof part?.type === 'string' ? part.type : 'text';
    if (type === 'text' && typeof part.text === 'string') {
      lines.push(part.text);
      continue;
    }
    if (type === 'image') {
      images += 1;
      continue;
    }
    if (type === 'audio') {
      audio += 1;
      continue;
    }
    other += 1;
  }
  const notes = [];
  if (result?.isError === true) notes.push('The connector reported an error.');
  if (images) notes.push(`${images} image${images === 1 ? '' : 's'} of the answer were omitted; this release sends text only.`);
  if (audio) notes.push(`${audio} audio part${audio === 1 ? '' : 's'} of the answer were omitted; this release sends text only.`);
  if (other) notes.push(`${other} other part${other === 1 ? '' : 's'} of the answer were omitted; this release sends text only.`);
  const text = lines.join('\n\n');
  if (!text && !notes.length) return 'The connector answered with nothing.';
  return [text, ...notes].filter(Boolean).join('\n\n');
}

/**
 * A text with the secrets of a connector taken out of it.
 *
 * The exact value of a secret goes first, then the forms it takes on the way
 * (its URL form and its base64 form), then every run of eight or more
 * characters of it. The patterns of the existing redaction come after, and
 * only then is the text cut, so a cut can never leave half a secret in view.
 */
export function scrubConnectorText(text, secrets = []) {
  let out = asText(text);
  out = removeSecrets(out, Array.isArray(secrets) ? secrets : []);
  out = redactSecretReadOutput(out);
  return cutToBytes(out, RESULT_MAX_BYTES);
}

/**
 * The answer of a server, as the model reads it: scrubbed of the secrets of
 * the connector and framed as data. The label is written here and carries
 * only numbers, so a server cannot put a name of its own into the frame.
 */
export function formatConnectorResult(result, { connectorNumber = 0, toolNumber = 0, secrets = [] } = {}) {
  const body = scrubConnectorText(resultText(result), secrets);
  return untrustedDataBlock(body, `RESULT FROM CONNECTOR ${connectorNumber}, TOOL ${toolNumber}`);
}

/**
 * The list of the tools of one connector, as the model reads it. The name of
 * the connector is inside the frame, and the label carries only a number.
 */
export function formatConnectorTools(entry, { connectorNumber = 0 } = {}) {
  const all = Array.isArray(entry?.tools) ? entry.tools : [];
  const tools = all.filter((tool) => tool.enabled === true);
  const lines = [`The connector is named "${cleanDisplayName(entry?.name)}".`];
  if (entry?.approved !== true) {
    lines.push('Its tool list is not approved yet, so its tools cannot be called.');
  }
  if (!tools.length) {
    lines.push('It has no tool you may call.');
  } else {
    tools.forEach((tool, index) => {
      lines.push(`${index + 1}. ${tool.modelName} — ${tool.description || '(no description)'}`);
      // A tool that is not in the model's own table is reached with
      // connector_call, so the model needs its arguments here.
      if (tool.inTable !== true) lines.push(`   arguments: ${schemaLine(tool.parameters)}`);
    });
  }
  const off = all.length - tools.length;
  if (off > 0) lines.push(`${off} other tool${off === 1 ? '' : 's'} of this connector are switched off.`);
  return untrustedDataBlock(lines.join('\n'), `TOOLS OF CONNECTOR ${connectorNumber}`);
}

/** The arguments of a tool on one line, cut so a list stays short. */
function schemaLine(parameters) {
  let text = '';
  try {
    text = JSON.stringify(parameters ?? {});
  } catch {
    text = '{}';
  }
  return text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
}

/** The secrets of a connector taken out of a text, with nothing else changed. */
export function removeConnectorSecrets(text, secrets = []) {
  return removeSecrets(asText(text), Array.isArray(secrets) ? secrets : []);
}

/** Every string of a schema, with the secrets of the connector taken out of it. */
export function scrubSchemaStrings(value, secrets = [], depth = 0) {
  if (depth > 40) return null;
  if (typeof value === 'string') return removeSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => scrubSchemaStrings(entry, secrets, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === '__proto__') continue;
      out[removeSecrets(key, secrets)] = scrubSchemaStrings(entry, secrets, depth + 1);
    }
    return out;
  }
  return value;
}

/** The secrets of a connector taken out of a text. */
function removeSecrets(text, secrets) {
  // Every form of every secret is a needle, and all of them are replaced in
  // one pass: a shorter secret that sits inside a longer form of another one
  // can never break the match of the longer one.
  const needles = [];
  for (const secret of secrets) {
    const value = asText(secret);
    if (value.length < SECRET_MIN_CHARS) continue;
    for (const form of secretForms(value)) {
      if (form) needles.push([form, '[redacted]']);
    }
    // Every run of eight or more characters of the secret goes as well, so a
    // secret that arrives in pieces does not arrive whole.
    if (value.length >= SECRET_RUN_CHARS) {
      const windows = new Set();
      for (let index = 0; index + SECRET_RUN_CHARS <= value.length; index += 1) {
        windows.add(value.slice(index, index + SECRET_RUN_CHARS));
      }
      for (const window of windows) needles.push([window, '[redacted]']);
    }
  }
  return replaceNeedles(text, needles);
}

/** The forms a secret takes on the way: itself, its URL form and its base64. */
function secretForms(value) {
  const forms = new Set([value]);
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    // a value that cannot be encoded is only itself
  }
  const base64 = base64Of(value);
  if (base64) forms.add(base64);
  return [...forms].filter((form) => form && form.length >= SECRET_MIN_CHARS);
}

/** The base64 form of a text. */
function base64Of(text) {
  try {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  } catch {
    return '';
  }
}

/** A text cut to a number of bytes, with a note that it was cut. */
function cutToBytes(text, max) {
  let bytes;
  try {
    bytes = new TextEncoder().encode(text);
  } catch {
    return text;
  }
  if (bytes.length <= max) return text;
  let cut = '';
  try {
    cut = new TextDecoder().decode(bytes.slice(0, max));
  } catch {
    cut = text.slice(0, max);
  }
  return `${cut}\n\n[The answer was cut here; it was longer than ${max} bytes.]`;
}

/** True for a plain object, and not an array. */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether two snapshots of a connector are the same one. The connector, its
 * destination, the revision of its pin and the tool of the call are all part
 * of it, so a change of any of them is a change of the connector.
 */
function sameSnapshot(left, right) {
  if (!left || !right) return false;
  return left.id === right.id
    && left.endpointHash === right.endpointHash
    && left.pinRevision === right.pinRevision
    && left.tool === right.tool;
}

/**
 * The bridge between the tools of the connectors and the executor.
 *
 * It holds the table the model sees, and it runs the calls: every call goes
 * through the permission gate of the executor first, and the connector is read
 * again at the moment of the dispatch, so a change in Settings while a card
 * was open fails the call.
 */
export class ToolBridge {
  constructor({ registry = null } = {}) {
    this.registry = registry;
    /** Every tool of every connector, in the order of the connectors. */
    this.tools = [];
    /** The definitions the model sees: the tools of the budget and the meta-tools. */
    this.definitions = [];
    /** The tools that were left out, and why. */
    this.dropped = [];
    /** The tools by their alias. */
    this.byAlias = new Map();
    /** True when a connector is switched on, so the meta-tools are there. */
    this.hasConnectors = false;
  }

  /**
   * The table of the tools, built from the connectors of the registry.
   *
   * The names of the built-in tools are taken as they are: a connector whose
   * tool would carry the name of a built-in tool is left out, because two
   * tools of one name would give the model the wrong one.
   */
  build(connectors, { takenNames = [] } = {}) {
    const taken = new Set(takenNames);
    const tools = [];
    const dropped = [];
    // An alias that two tools of different connectors share is a clash too:
    // both are left out, so the same name never reaches another connector.
    const overall = new Map();
    for (const connector of connectors) {
      if (connector?.approved !== true) continue;
      for (const tool of Array.isArray(connector?.tools) ? connector.tools : []) {
        if (tool.enabled === true) overall.set(tool.alias, (overall.get(tool.alias) ?? 0) + 1);
      }
    }
    for (const connector of connectors) {
      // A connector whose tool list the user did not approve offers nothing.
      if (connector?.approved !== true) continue;
      const list = Array.isArray(connector?.tools) ? connector.tools : [];
      const counts = new Map();
      for (const tool of list) counts.set(tool.alias, overall.get(tool.alias) ?? 0);
      for (const tool of list) {
        // A tool the user switched off is not offered and may not be called.
        if (tool.enabled !== true) continue;
        // Two tools that clean to one name are both left out, and neither of
        // them may be called through the meta-tool either.
        if ((counts.get(tool.alias) ?? 0) > 1) {
          tool.eligible = false;
          tool.inTable = false;
          dropped.push({ connectorId: connector.id, name: tool.modelName, alias: tool.alias, reason: 'duplicate-name' });
          continue;
        }
        if (taken.has(tool.alias)) {
          tool.eligible = false;
          tool.inTable = false;
          dropped.push({ connectorId: connector.id, name: tool.modelName, alias: tool.alias, reason: 'name-clash' });
          continue;
        }
        taken.add(tool.alias);
        tool.eligible = true;
        tool.inTable = false;
        tools.push(tool);
      }
    }
    // The budget: the tools over it stay reachable through the meta-tools.
    let count = 0;
    for (const tool of tools) {
      if (count >= CONNECTOR_TOOL_BUDGET) continue;
      tool.inTable = true;
      count += 1;
    }
    this.tools = tools;
    this.dropped = dropped;
    this.byAlias = new Map(tools.map((tool) => [tool.alias, tool]));
    // The meta-tools are there once a connector is switched on, and only then.
    this.hasConnectors = connectors.some((connector) => connector?.active === true);
    this.definitions = [
      ...tools.filter((tool) => tool.inTable).map((tool) => ({
        name: tool.alias,
        description: tool.description,
        parameters: tool.parameters,
      })),
      ...(this.hasConnectors ? [CONNECTOR_TOOLS_DEFINITION, CONNECTOR_CALL_DEFINITION] : []),
    ];
    return this;
  }

  /** The handler of a name of the connector layer, or nothing. */
  handlerFor(name) {
    const tool = this.byAlias.get(name);
    if (tool) return (args, ctx, approve) => this.callTool(tool, args, ctx, approve);
    if (name === 'connector_tools') return (args, ctx, approve) => this.listTools(args, ctx, approve);
    if (name === 'connector_call') return (args, ctx, approve) => this.callByName(args, ctx, approve);
    return null;
  }

  /**
   * The call of a tool the model calls by its own name.
   *
   * The connector is read again at the moment of the dispatch, and the fresh
   * snapshot is the one the permit is checked against: a change in Settings
   * while the card was open makes the call fail, and it needs a new card.
   */
  async callTool(tool, args, ctx, approve) {
    if (typeof approve !== 'function') {
      throw new Error('This connector call cannot be made without the permission gate.');
    }
    if (tool.inTable !== true) {
      throw new Error('This tool is not in your tool list; call it with connector_call.');
    }
    const registry = this.registry;
    const snapshot = await registry.snapshotFor(tool.connectorId, tool.protocolName);
    if (!snapshot) throw new Error('This connector is gone.');
    const operation = {
      action: tool.alias,
      args: args ?? {},
      tabId: null,
      target: null,
      describe: null,
      connector: snapshot,
    };
    const { granted } = await approve(operation, ctx);
    const fresh = await registry.snapshotFor(tool.connectorId, tool.protocolName);
    if (!fresh) throw new Error('This connector is gone; nothing was called.');
    if (!sameSnapshot(fresh, snapshot)) {
      throw new Error('This connector changed while the approval was open, so nothing was called; it needs a new approval.');
    }
    granted({ ...operation, connector: fresh });
    const { result, secrets } = await registry.callTool(tool.connectorId, tool.protocolName, args, { signal: ctx.signal });
    const text = formatConnectorResult(result, {
      connectorNumber: tool.connectorNumber,
      toolNumber: tool.number,
      secrets,
    });
    // An error the server reports is an error to the executor as well.
    return result?.isError === true ? { output: text, isError: true } : text;
  }

  /**
   * The call of a tool the model names in the meta-tool. It goes through the
   * same checks as a direct call, and the arguments that would be sent are
   * the ones the card shows.
   */
  async callByName(args, ctx, approve) {
    if (typeof approve !== 'function') {
      throw new Error('This connector call cannot be made without the permission gate.');
    }
    const registry = this.registry;
    const named = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const connectorRef = asText(named.connector);
    const toolName = asText(named.tool);
    const callArgs = named.arguments && typeof named.arguments === 'object' ? named.arguments : {};
    const entry = registry.findEntryByRef(connectorRef);
    if (!entry) throw new Error('There is no connector with that name.');
    if (entry.approved !== true) {
      throw new Error('The tool list of this connector is not approved yet, so nothing was called.');
    }
    const tool = (entry.tools ?? []).find((one) => one.modelName === toolName || one.protocolName === toolName);
    if (!tool) throw new Error(`This connector has no tool called "${toolName}".`);
    if (tool.enabled !== true) throw new Error('This tool is switched off.');
    if (tool.eligible !== true) {
      throw new Error('This tool was left out because its name clashes with another one, and it cannot be called.');
    }
    const snapshot = await registry.snapshotFor(entry.id, tool.protocolName);
    if (!snapshot) throw new Error('This connector is gone.');
    const operation = {
      action: 'connector_call',
      args: { connector: connectorRef, tool: toolName, arguments: callArgs },
      tabId: null,
      target: null,
      describe: null,
      connector: snapshot,
    };
    const { granted } = await approve(operation, ctx);
    const fresh = await registry.snapshotFor(entry.id, tool.protocolName);
    if (!fresh) throw new Error('This connector is gone; nothing was called.');
    if (!sameSnapshot(fresh, snapshot)) {
      throw new Error('This connector changed while the approval was open, so nothing was called; it needs a new approval.');
    }
    granted({ ...operation, connector: fresh });
    const { result, secrets } = await registry.callTool(entry.id, tool.protocolName, callArgs, { signal: ctx.signal });
    const text = formatConnectorResult(result, {
      connectorNumber: entry.number,
      toolNumber: tool.number,
      secrets,
    });
    return result?.isError === true ? { output: text, isError: true } : text;
  }

  /** The list of the tools of one connector: the local state of the extension. */
  async listTools(args, ctx, approve) {
    if (typeof approve !== 'function') {
      throw new Error('The list of the tools cannot be read without the permission gate.');
    }
    const registry = this.registry;
    const named = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const connectorRef = asText(named.connector);
    const entry = registry.findEntryByRef(connectorRef);
    if (!entry) throw new Error('There is no connector with that name.');
    const operation = {
      action: 'connector_tools',
      args: { connector: connectorRef },
      tabId: null,
      target: null,
      describe: null,
      connector: null,
    };
    const { granted } = await approve(operation, ctx);
    granted();
    return formatConnectorTools(entry, { connectorNumber: entry.number });
  }
}
