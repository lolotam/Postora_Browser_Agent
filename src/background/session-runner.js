// One session's runtime: its transcript, its model session, its running task and
// its browser controller (tab group). Several runners can run tasks at once.
// Storage stays the source of truth, so a runner can be dropped and rebuilt.

import { runAgent } from '../agent/agent.js';
import { createFastAsk, createModelSession, modelSessionKey } from '../agent/model-session.js';
import { describeTabContext, replyLanguageReminder } from '../agent/prompt.js';
import { createToolExecutor, toolDefinitions } from '../agent/tools.js';
import { BrowserController } from '../browser/controller.js';
import { Notebook } from '../agent/notebook.js';
import { createFastLayer } from '../fast/fast-layer.js';
import { createConnectorRegistry } from '../connectors/registry.js';
import { sharedAuthProvider } from '../connectors/auth.js';
import { AccessAuthority, ALLOW, ASK_FIRST, DENY, FULL_ACCESS, isConnectorCall, LOCAL_EXECUTION } from '../permissions/policy.js';
import { estimateConversationTokens } from '../agent/trimming.js';
import { projectToolArgs, redactSecretReadOutput, sanitizeSessionBody } from '../agent/redaction.js';
import { isSidePanelSender } from '../permissions/panel-sender.js';
import { autoCompactDue, compactPrompt, lastInputTokens, parseCompactCommand } from '../sessions/compaction.js';
import { checkpointFor, conversationHistory } from '../sessions/continuation.js';
import { effectiveSettings, loadSettings, slotSettings } from '../lib/settings.js';
import { contextWindowFor } from '../lib/context-window.js';
import { normalizeUsage } from '../lib/usage.js';
import { clearNotification, notifyTransition } from './notifications.js';
import * as store from '../sessions/store.js';
import * as voiceClaims from '../sessions/voice-claims.js';
import { WorkingTabClosedError, isWorkingTabClosed } from '../browser/working-tab.js';
// @store-strip-start
import { nativeRequest } from '../native/client.js';
// @store-strip-end

const SAVE_DELAY_MS = 500;
const KEEP_ALIVE_MS = 20000;
export const ASK_USER_TIMEOUT_MS = 5 * 60_000;
// How far past the automatic threshold a conversation may grow while "queue" postpones the compaction.
const POSTPONE_LIMIT = 1.5;
const STREAMING = new Set(['text-delta', 'reasoning-delta', 'text-reset', 'compacting']);

// The events that describe the state of the worker at this moment and are
// never a moment of the conversation: a mode, a question and the way it
// ended. They are shown, they are never stored and never replayed as chat.
const TRANSIENT_EVENTS = new Set(['access-state', 'access-request', 'access-request-settled']);

// The one page of this extension that may ask for the access mode. The check
// is exact: the side panel of this extension, and nothing else.

const MASK = '•••';
const SECRET_PREVIEW = '••••••••';
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_TOKEN_SEGMENT = /^[0-9a-f]{16,}$/i;
const DIGIT_TOKEN_SEGMENT = /^\d{12,}$/;
// How many connectors one task may name as attached. It is a hint for the
// model, not a permission, and the list of the connectors is short anyway.
const ATTACHED_LIMIT = 32;

/**
 * The ids of the connectors a panel named as attached to its chat.
 *
 * They come from the panel of the user, and they only decide which connectors
 * the block of the prompt lists first. An id that the store does not know is
 * ignored later, when the list of the connectors is read.
 */
export function attachedConnectorIds(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  for (const id of value) {
    if (typeof id !== 'string') continue;
    const wanted = id.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(wanted)) continue;
    if (!ids.includes(wanted)) ids.push(wanted);
    if (ids.length >= ATTACHED_LIMIT) break;
  }
  return ids;
}

/**
 * True when a URL path segment looks like an opaque token or credential rather
 * than a readable route name.
 */
function isTokenLikeSegment(rawSegment) {
  let segment = rawSegment;
  try {
    segment = decodeURIComponent(rawSegment);
  } catch {
    // Keep the raw segment if percent-encoding is malformed.
  }
  if (!segment || segment.length < 16) return false;
  if (UUID_SEGMENT.test(segment) || HEX_TOKEN_SEGMENT.test(segment) || DIGIT_TOKEN_SEGMENT.test(segment)) {
    return true;
  }
  if (!/^[A-Za-z0-9._~+-]+=*$/.test(segment)) return false;
  const hasLower = /[a-z]/.test(segment);
  const hasUpper = /[A-Z]/.test(segment);
  const hasDigit = /\d/.test(segment);
  if (hasDigit && (hasLower || hasUpper)) {
    // Readable slug words separated by hyphens (e.g. "account-settings-2026")
    // have short alphabetic words; opaque tokens have long unbroken runs or
    // mixed case + digits inside a single run.
    const parts = segment.split(/[-_]/);
    if (parts.some((part) => part.length >= 12 && /\d/.test(part) && /[A-Za-z]/.test(part))) return true;
    if (parts.length === 1) return true;
  }
  if (hasLower && hasUpper && segment.length >= 20 && !segment.includes('-')) return true;
  return false;
}

function maskUrlQuery(search) {
  if (!search || search === '?') return '';
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return '';
  const parts = raw.split('&').filter(Boolean).map((part) => {
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      // Keep the raw key if malformed.
    }
    const cleanKey = key.replace(/[^\w.-]/g, '_').slice(0, 40) || 'param';
    return `${cleanKey}=${MASK}`;
  });
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * The destination or site a target is on: origin and path, with URL
 * credentials, query values and token-like path segments masked.
 *
 * When the URL is at the root path (`/`) with no credentials and no query,
 * only the origin is returned so simple site previews stay compact.
 */
function safeUrlPreview(url) {
  if (typeof url !== 'string' || !url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const hasCredentials = Boolean(parsed.username || parsed.password);
  const host = `${parsed.protocol}//${hasCredentials ? `${MASK}@` : ''}${parsed.host}`;
  const rawSegments = parsed.pathname.split('/');
  const maskedSegments = rawSegments.map((seg, idx) => (idx > 0 && isTokenLikeSegment(seg) ? MASK : seg));
  const pathname = maskedSegments.join('/') || '/';
  const search = maskUrlQuery(parsed.search);
  if (!hasCredentials && (pathname === '/' || pathname === '') && !search) {
    return parsed.origin;
  }
  return `${host}${pathname}${search}`;
}

/**
 * The name the page gave its own element, as short as a preview can hold.
 *
 * The name is not a value: the browser captures the name of an element and
 * never what is written in it, so a field that holds a secret is named and
 * not quoted. A label is still text the page chose, so it is shortened and
 * never longer than a preview can show.
 */
function safeLabel(label) {
  if (typeof label !== 'string') return null;
  const clean = label.replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean || null;
}

/**
 * The exact action detail a card approves.
 *
 * A command or an expression must be shown whole, however long it is: a cut
 * preview would approve one thing and run another. A write only names its
 * target and how much text would be written; the text itself stays private.
 * Typing actions show the text to be typed, or a fixed mask when the target
 * field holds a secret.
 *
 * A connector call shows the connector it would reach, the tool that would be
 * called and the arguments as the model sent them. The arguments are shown
 * whole: a call with more arguments than a card can hold is refused before
 * the card is asked for, so a card never cuts what the user approves.
 */
function publicExecDetail(action, args, target = null, connector = null) {
  // A connector call always shows what it would send, even when the
  // connector it names is missing: the card is never empty.
  if (isConnectorCall(action)) {
    return publicConnectorDetail(connector && typeof connector === 'object' ? connector : {}, args, action);
  }
  // @store-strip-start
  // The start of a local connector: the program the host resolved, every
  // argument, the working directory and the names of the variables. The
  // values of the variables are secrets and never show.
  if (action === 'connector_start') {
    return Object.freeze({
      connectorName: typeof connector?.name === 'string' ? connector.name : '',
      connectorKind: 'local',
      destination: typeof connector?.destination === 'string' ? connector.destination : '',
      localProgram: typeof args?.program === 'string' ? args.program : '',
      localArgs: stringList(args?.args),
      localCwd: typeof args?.cwd === 'string' ? args.cwd : '',
      localEnvNames: stringList(args?.envNames),
      args: '',
    });
  }
  // @store-strip-end
  if (action === 'run_terminal' || action === 'project_run') {
    return Object.freeze({
      command: typeof args?.command === 'string' ? args.command : '',
      ...(typeof args?.cwd === 'string' && args.cwd ? { cwd: args.cwd } : {}),
    });
  }
  // @store-strip-start
  if (action === 'run_javascript') {
    return Object.freeze({ expression: typeof args?.expression === 'string' ? args.expression : '' });
  }
  // @store-strip-end
  if (action === 'project_write') {
    return Object.freeze({
      path: typeof args?.path === 'string' ? args.path : '',
      size: typeof args?.text === 'string' ? args.text.length : 0,
    });
  }
  if (action === 'type_text' || action === 'insert_text') {
    if (target?.element?.secret) {
      return Object.freeze({ text: SECRET_PREVIEW, secret: true });
    }
    if (typeof args?.text === 'string') {
      return Object.freeze({ text: args.text });
    }
  }
  if (action === 'choose_suggestion') {
    if (target?.element?.secret) {
      return Object.freeze({ text: SECRET_PREVIEW, secret: true });
    }
    const picked = typeof args?.option === 'string' && args.option ? args.option : args?.text;
    if (typeof picked === 'string') {
      return Object.freeze({ text: picked });
    }
  }
  if (action === 'select_option') {
    if (typeof args?.option === 'string') {
      return Object.freeze({ text: args.option });
    }
  }
  return null;
}

/**
 * The exact detail of a connector call: which connector, which tool and which
 * arguments.
 *
 * Two connectors can offer a tool of the same name, so the card names the
 * connector the user gave it, says whether it is remote or local, and shows
 * the destination and the short id of it. Everything the server wrote is in
 * the text rows of the card and nowhere else.
 */
function publicConnectorDetail(connector, args, action = '') {
  // The meta-tool names its connector in its own arguments; if the registry
  // gave none, that name is shown so the card is never anonymous.
  const named = action === 'connector_call' && args && typeof args === 'object' && typeof args.connector === 'string' ? args.connector : '';
  const name = typeof connector?.name === 'string' && connector.name ? connector.name : named;
  const kind = connector?.kind === 'local' ? 'local' : 'remote';
  const destination = maskedDestination(typeof connector?.destination === 'string' ? connector.destination : '');
  // For the meta-tool the tool the card names is the one the call names, and
  // the arguments are the ones that would be sent to it.
  const viaMeta = action === 'connector_call' && args && typeof args === 'object' && !Array.isArray(args);
  const tool = viaMeta && typeof args.tool === 'string' && args.tool
    ? args.tool
    : (typeof connector?.tool === 'string' && connector.tool ? connector.tool : String(action ?? ''));
  const shortId = shortConnectorId(connector?.id);
  return Object.freeze({
    connectorName: name,
    connectorKind: kind,
    destination: destination && shortId ? `${destination} (${shortId})` : destination,
    tool,
    args: prettyJson(viaMeta && 'arguments' in args ? args.arguments : args),
  });
}

/**
 * The destination of a connector as the card shows it: a web address without
 * its name, password, query and fragment, where a key can hide.
 */
function maskedDestination(value) {
  try {
    const url = new URL(value);
    // Only a web address is cut to origin and path; a local destination (a
    // program) is shown as it is.
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return value;
    return `${url.origin}${url.pathname}`;
  } catch {
    return value;
  }
}

/** The short id of a connector: the four characters its slug ends with. */
function shortConnectorId(id) {
  const hex = String(id ?? '').replace(/^c_/, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return hex.slice(0, 4);
}

/** The strings of a list, and nothing else. */
function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === 'string');
}

/** A value as the card shows it: the whole JSON, one line per row. */
function prettyJson(value) {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return '';
  }
}

/**
 * True for a port that our own side panel opened.
 *
 * The sender must be this extension and this page: not another extension, not
 * the microphone window, not the background page, and not a page whose URL
 * merely starts with the same words.
 */
function ownSidePanel(port) {
  return isSidePanelSender(port?.sender);
}

/**
 * Whether the port belongs to this session.
 *
 * A panel names its port 'panel:<session>' or 'panel:<session>:<panel>'. A
 * port that names another session is not this session's panel, whatever else
 * about it looks right. A client that names no port at all is bound by the
 * runner it attached to.
 */
function portBoundToSession(port, sessionId) {
  const name = typeof port?.name === 'string' ? port.name : '';
  if (!name) return true;
  if (!name.startsWith('panel:')) return false;
  const rest = name.slice('panel:'.length);
  const cut = rest.indexOf(':');
  return (cut === -1 ? rest : rest.slice(0, cut)) === sessionId;
}

export class SessionRunner {
  /**
   * `initialAccessMode`, `onAccessModeChange` and `getProfileAccess` belong to
   * the worker that remembers the owner's choice. A runner built without them
   * is the standalone one: it starts at Ask first, changes its mode by itself
   * and says nothing about a profile.
   */
  constructor({ meta, body, color, isTakenByOther, onSessionsChanged, initialAccessMode = ASK_FIRST, onAccessModeChange = null, getProfileAccess = null, canStartTask = null, askUserTimeoutMs = ASK_USER_TIMEOUT_MS }) {
    this.id = meta.id;
    this.askUserTimeoutMs = askUserTimeoutMs;
    this.lastActiveAt = Date.now();
    this.continuation = checkpointFor(body);
    this.title = meta.title;
    this.project = body.project ?? null;
    this.projectRequest = 0;
    this.titled = meta.titled;
    // The access mode is the state of the worker, not a moment of the
    // conversation: it is never a part of the transcript, and an event of
    // that kind stored by an older version is not brought back.
    this.transcript = (body.transcript ?? []).filter((event) => !TRANSIENT_EVENTS.has(event?.type));
    this.storedLog = body.log;
    this.notebook = Notebook.from(body.notebook); // kept for follow-up tasks and reopening
    // Messages sent while a task runs: { id, text, model, images, mode, now }.
    // `text` is the short line in the chat; `model` is the full file text.
    this.inbox = Array.isArray(body.pending) ? body.pending : [];
    this.turnAbort = null;
    this.autoCompactBlocked = false; // a failed automatic compaction is not retried in the same task
    this.autoCompactBlockedUntil = 0; // the size a conversation must pass before it is compacted again
    this.awaitingShrink = false; // an automatic compaction happened and its effect is not measured yet
    this.onSessionsChanged = onSessionsChanged;
    // Asked to store a mode change before it is applied, and what the profile
    // remembers. Both are the worker's; null means the standalone runner.
    this.onAccessModeChange = typeof onAccessModeChange === 'function' ? onAccessModeChange : null;
    this.getProfileAccess = typeof getProfileAccess === 'function' ? getProfileAccess : null;
    // Whether a task may start at all. The worker refuses a task while it
    // updates the extension: the reload would end the task in the middle.
    this.canStartTask = typeof canStartTask === 'function' ? canStartTask : null;
    // The refusal while the extension updates itself is said once.
    this.updateRefusalSaid = false;
    this.ports = new Set();
    // The live panels that may ask for the access mode, and the listeners
    // this runner left on each port, so a port that goes away takes its
    // listener with it.
    this.trustedPorts = new Set();
    this.portHandlers = new Map();
    this.session = null;
    this.sessionKey = null;
    this.sessionMode = null; // the mode the model session was built for
    this.abort = null;
    this.pendingQuestion = null;
    this.saveTimer = null;
    this.disposed = false;
    this.notified = new Set(); // transitions of the current task already notified
    this.asks = 0;
    // Every question gets an id of its own, so an answer that was made for a
    // question that is over can never answer the question that waits now.
    this.askSeq = 0;
    this.askNotices = []; // "needs your answer" notifications still shown
    this.settings = null;
    // The worker's own authority for this session: what it may do and what the
    // user has approved. It lives in the worker's memory only. A chat opens in
    // the mode the worker hands it: Ask first, or the mode the owner chose to
    // remember for this profile. The approvals and permits never outlive the
    // worker.
    // The registry of the connectors comes first: the authority asks it about
    // every tool of a connector.
    this.connectors = createConnectorRegistry({
      authProvider: sharedAuthProvider(),
      // A program of the computer of the user starts only after the card of
      // the user. The agent never starts one.
      askStart: (detail) => this.askLocalStart(detail),
    });
    // The connectors the user attached to this chat, as the last task named
    // them. They are a hint for the model: the ones that are attached are
    // listed first in the block of the prompt.
    this.attachedConnectors = [];
    this.access = new AccessAuthority({
      sessionId: this.id,
      initialMode: initialAccessMode,
      // The registry is the only thing that knows which tool of a connector is
      // a read the user marked by hand: nothing else may lower the kind of a
      // call.
      connectorLookup: (facts) => this.connectors.lookup(facts),
      onChange: (state) => this.onAccessChanged(state),
      onRequest: (request) => this.onAccessRequest(request),
      onRequestSettled: (settled) => this.onAccessRequestSettled(settled),
    });
    // The questions the user may still answer, as the panels may show them.
    // The worker's own memory only: a question is never stored with the
    // session, and a rebuilt worker has none waiting.
    this.publicRequests = new Map();
    // A tab the voice path holds the claim on is not free either: the task
    // waits for the voice command instead of working on the same page. The
    // controller reserves a tab while it takes it into its group, so the voice
    // path cannot take it in between.
    this.browser = new BrowserController({
      title: meta.title || 'Postora',
      color,
      isTakenByOther: (tab) => voiceClaims.tabHolder(isTakenByOther, tab, { sessionId: this.id }),
      reservation: voiceClaims.tabReservation({ sessionId: this.id, controllerId: this.id, owner: meta.title || 'this session' }),
      onLost: () => this.endForLostTab(),
      onCancel: () => this.stop(),
    });
    this.browser.groupId = body.groupId ?? null;
  }

  get running() {
    return Boolean(this.abort);
  }

  /** `early` holds what the panel sent before this session finished loading. */
  attach(port, early = []) {
    try {
      port.postMessage({ type: 'replay', events: this.transcriptForReplay(), running: this.running, resumable: Boolean(this.continuation), question: this.pendingQuestion?.question ?? null, questionOptions: this.pendingQuestion?.options ?? [], questionAskId: this.pendingQuestion?.askId ?? '', pending: this.inbox, access: this.access.state(), ...this.profileAccessField(), permissions: this.currentPermissions(), project: this.project });
    } catch {
      // The panel closed or moved on while this session loaded. Keeping its closed
      // port would make every later emit throw before reaching the next panel.
      return;
    }
    this.ports.add(port);
    if (ownSidePanel(port) && portBoundToSession(port, this.id)) this.trustedPorts.add(port);
    const onMessage = (msg) => {
      // A port that left keeps its listener in some clients: it may not change
      // anything through it, and neither may a disposed session.
      if (this.disposed || !this.ports.has(port)) return;
      this.receive(msg, port);
    };
    const onDisconnect = () => this.detachPort(port);
    this.portHandlers.set(port, { onMessage, onDisconnect });
    port.onDisconnect.addListener(onDisconnect);
    port.onMessage.addListener(onMessage);
    for (const msg of early) this.receive(msg, port);
  }

  /**
   * The port is gone: it may not change anything any more.
   *
   * The last panel of this session is gone as well, so nothing may wait for
   * an answer that nobody can give any more.
   */
  detachPort(port) {
    if (!this.ports.has(port)) return;
    this.ports.delete(port);
    this.trustedPorts.delete(port);
    const handlers = this.portHandlers.get(port);
    this.portHandlers.delete(port);
    if (handlers) {
      try {
        port.onMessage?.removeListener?.(handlers.onMessage);
      } catch {
        // The port is gone already; its listener goes with it.
      }
    }
    if (!this.trustedPorts.size) this.access.cancel('panel-lost');
    this.lastActiveAt = Date.now();
  }

  /**
   * The transcript the panel may replay.
   *
   * The access mode and the questions waiting for an answer are the state of
   * the worker, not a moment of the conversation. Only the live state is
   * replayed, never a mode or a question that was stored once.
   */
  transcriptForReplay() {
    return this.transcript.filter((event) => !TRANSIENT_EVENTS.has(event?.type));
  }

  receive(msg, port = null) {
    if (this.disposed) return; // a session that is gone answers nothing
    // /compact is a command to this worker, never a task or a message for the model.
    const command = msg.type === 'run' || msg.type === 'steer' ? parseCompactCommand(msg.text) : null;
    if (command) this.requestCompact(command.focus, msg.mode);
    else if (msg.type === 'run') this.start(msg.text, { display: msg.display, images: msg.images, tabId: msg.tabId, voiceLanguage: msg.voiceLanguage, attached: msg.attachedConnectors });
    else if (msg.type === 'steer') this.steer(msg.text, msg.mode, { display: msg.display, images: msg.images, attached: msg.attachedConnectors });
    else if (msg.type === 'steer-now') this.sendNow(msg.id);
    else if (msg.type === 'steer-cancel') this.dropMessage(msg.id);
    else if (msg.type === 'stop') this.stop();
    else if (msg.type === 'resume' && ownSidePanel(port) && portBoundToSession(port, this.id)) this.resume(msg.tabId);
    else if (msg.type === 'answer') this.answer(msg.text, msg.display, msg.askId);
    else if (msg.type === 'dismiss-notice') this.emit({ type: 'notice-dismissed', id: msg.id });
    else if (msg.type === 'access-mode') this.setAccessMode(msg, port);
    else if (msg.type === 'access-approval') this.answerAccessRequest(msg, port);
    // @store-strip-start
    else if (msg.type === 'project-set') this.setProject(msg, port).catch((error) => this.broadcast({ type: 'project-state', project: this.project, error: error.message }));
    // @store-strip-end
  }

  // @store-strip-start
  async setProject(msg, port) {
    if (!this.livePort(port) || !ownSidePanel(port) || !portBoundToSession(port, this.id) || msg.sessionId !== this.id) throw new Error('Project linking requires this chat’s connected panel. Reopen the panel and try again.');
    if (this.running) throw new Error('Stop the current task before changing its project.');
    const request = ++this.projectRequest;
    let project = null;
    if (msg.root) {
      project = (await nativeRequest({ type: 'project-info', root: msg.root })).result;
    }
    if (this.disposed || !this.livePort(port) || request !== this.projectRequest) return;
    if (this.running) throw new Error('A task started before the project was changed.');
    this.project = project;
    this.scheduleSave();
    this.broadcast({ type: 'project-state', project });
  }
  // @store-strip-end

  /**
   * Whether a task may start at all. The worker refuses a task while it
   * updates the extension: the reload would end the task in the middle.
   */
  taskAllowed() {
    return !this.canStartTask || this.canStartTask();
  }

  /**
   * The words of a refusal while the extension updates itself. They are said
   * once: a queue of waiting messages must not produce a line for each of
   * them.
   */
  refuseForUpdate(message) {
    if (this.updateRefusalSaid) return;
    this.updateRefusalSaid = true;
    this.emit({ type: 'error', message });
  }

  /**
   * The access mode of this session.
   *
   * Only our own side panel, on a live port that belongs to this session, may
   * ask for it. The request has to name the session it is for: a request
   * without one is not a request for this chat. Full access needs the warning
   * the user acknowledged and the revision the panel last saw, so a request
   * made under an older mode is refused instead of applied.
   *
   * A mode that is neither Ask first nor Full access is refused, not turned
   * into one of them: a name that is not a mode changes nothing.
   *
   * Every answer is the state that is really in force, so a panel that asked
   * for something it may not have ends up with the truth and not with its own
   * request.
   */
  setAccessMode(msg, port) {
    if (!this.livePort(port)) return this.refusal('no-port');
    if (!ownSidePanel(port)) return this.refusal('not-trusted');
    if (!portBoundToSession(port, this.id)) return this.refusal('other-session');
    const sessionId = msg?.sessionId;
    const mode = msg?.mode;
    if (typeof sessionId !== 'string' || sessionId !== this.id) {
      this.broadcastAccess();
      return this.refusal('wrong-session');
    }
    if (mode !== ASK_FIRST && mode !== FULL_ACCESS) {
      this.broadcastAccess();
      return this.refusal('invalid-mode');
    }
    // A worker that remembers the owner's choice stores it before it applies
    // it, so the answer comes later.
    if (this.onAccessModeChange) return this.changeProfileMode(msg, mode);
    const result = this.access.setMode(mode, {
      trusted: true,
      acknowledged: msg.acknowledged === true,
      expectedRevision: msg.expectedRevision,
    });
    // The panel shows the mode that is really in force, whether the request
    // was accepted or refused. A mode that moved has already been told.
    if (!result.changed) this.broadcastAccess();
    else this.emit({ type: 'access-mode-note', mode: this.access.mode });
    return result;
  }

  /**
   * A mode request of a worker that remembers the owner's choice.
   *
   * The worker stores the choice first (Full access) or applies it to every
   * chat first (Ask first). Whatever the answer is, the panels are told what is
   * really in force, and a refusal or a warning is told in words they know.
   */
  async changeProfileMode(msg, mode) {
    const before = this.access.mode;
    let result;
    try {
      result = await this.onAccessModeChange({
        runner: this,
        mode,
        acknowledged: msg.acknowledged === true,
        expectedRevision: msg.expectedRevision,
        expectedProfileRevision: msg.expectedProfileRevision,
      });
    } catch {
      result = { ok: false, changed: false, reason: 'storage-failed' };
    }
    if (this.disposed) return result;
    // The mode in force comes first: the panel clears its notice when it is
    // told the mode, so a notice that came before it would never be read.
    this.broadcastAccess();
    if (mode === FULL_ACCESS && this.access.mode !== before) this.emit({ type: 'access-mode-note', mode: this.access.mode });
    if (!result?.ok) this.broadcast({ type: 'access-preference-notice', reason: result?.reason ?? 'refused' });
    else if (result.warning) this.broadcast({ type: 'access-preference-notice', reason: result.warning });
    return { ...result, ...this.access.state() };
  }

  /**
   * The owner chose Ask first somewhere, or turned "remember" off: every live
   * session goes back to Ask first at once, its permits are revoked and any
   * pending approvals are cancelled.
   */
  forceDowngradeToAskFirst() {
    if (this.access.mode === FULL_ACCESS) {
      const result = this.access.setMode(ASK_FIRST, { trusted: true });
      if (result.changed) this.emit({ type: 'access-mode-note', mode: ASK_FIRST });
      return result;
    }
    this.access.cancel('mode-changed');
    this.stop();
    return { ok: true, changed: false, ...this.access.state() };
  }

  /** The profile's remembered choice, as a field of an event; nothing when there is no profile. */
  profileAccessField() {
    const preference = this.getProfileAccess?.();
    return preference ? { accessPreference: preference } : {};
  }

  /** A request that changed nothing, and the state that is in force. */
  refusal(reason) {
    return { ok: false, changed: false, reason, ...this.access.state() };
  }

  /** Whether the port is still one of ours and still open. */
  livePort(port) {
    if (!port || this.disposed) return false;
    return this.ports.has(port);
  }

  /**
   * The questions the panels may still answer, as they may show them.
   *
   * Only the questions that are waiting right now: a question that was
   * answered, refused or withdrawn is gone, and a worker that starts again
   * has none waiting.
   */
  currentPermissions() {
    return [...this.publicRequests.values()];
  }

  /**
   * What a panel may show about a question.
   *
   * Arguments are left out except the exact detail of a local execution: the
   * whole command, expression or write target the card is approving. The
   * bounded command preview is kept for panels that still read it, but the
   * card shows the full value from `execDetail`. The text that was going to be
   * typed, the value that was going to be read, the content of a write and the
   * permit itself never belong in a preview that may be on screen. What is
   * left is the action, its kind, the site it happens on and the name the page
   * itself gave the target.
   *
   * A connector call is the one other thing the card shows in full: the
   * connector it would reach, the tool it would call and the arguments the
   * model sent. The destination and the short id of the connector are part of
   * it, so two connectors with a tool of the same name never show the same
   * card.
   */
  publicRequest(request) {
    const isNavigation = request.action === 'navigate' || request.action === 'open_tab';
    const destination = isNavigation
      ? request.args?.url
      : request.action === 'web_search' ? 'https://www.google.com' : null;
    const origin = isNavigation
      ? safeUrlPreview(destination)
      : (safeUrlPreview(destination) ?? safeUrlPreview(request.target?.url));
    const execDetail = publicExecDetail(request.action, request.args, request.target, request.connector);
    return Object.freeze({
      id: request.id,
      sessionId: request.sessionId,
      revision: request.revision,
      action: request.action,
      kind: request.kind,
      origin,
      label: safeLabel(request.target?.element?.label) ?? (request.action.startsWith('project_') ? safeLabel(request.args?.path || this.project?.name) : null),
      ...(execDetail ? { execDetail } : {}),
      ...(['project_run', 'run_terminal'].includes(request.action) ? {
        command: String(request.args?.command ?? '').slice(0, 16000),
        commandTruncated: String(request.args?.command ?? '').length > 16000,
      } : {}),
    });
  }

  /**
   * The authority asked the user something.
   *
   * The panels are told what it is about, so they may show it. The question
   * itself lives in the authority: this is only what may be seen of it.
   *
   * Without a panel of this extension there is nobody who could answer, and
   * a question nobody can answer must not hold the task: it is withdrawn at
   * once, and the work carries on without it.
   */
  onAccessRequest(request) {
    const shown = this.publicRequest(request);
    this.publicRequests.set(shown.id, shown);
    this.broadcast({ type: 'access-request', request: shown });
    if (!this.trustedPorts.size) {
      this.access.withdraw(request.id, 'no-panel');
    }
  }

  /**
   * The question ended: it is gone from what the panels may show, and every
   * panel of this session is told how it ended.
   *
   * This is the only way a question leaves the list: the authority decides
   * what happened to it, and the runner only shows what the authority says.
   */
  onAccessRequestSettled(settled) {
    const shown = this.publicRequests.get(settled.id);
    if (shown && shown.sessionId === settled.sessionId && shown.revision === settled.revision) {
      this.publicRequests.delete(settled.id);
    }
    this.broadcast({
      type: 'access-request-settled',
      id: settled.id,
      sessionId: settled.sessionId,
      revision: settled.revision,
      approved: settled.approved === true,
      reason: settled.reason,
    });
  }

  /**
   * The user's answer to one question.
   *
   * Only our own side panel, on a live port that belongs to this session, may
   * answer it, and the answer has to name the exact question, the session and
   * the revision the question was asked under. A wrong, stale, foreign or
   * repeated answer grants nothing and leaves the question waiting for the
   * answer that is right: the first answer that fits is the one that counts.
   */
  answerAccessRequest(msg, port) {
    if (!this.livePort(port)) return this.refusal('no-port');
    if (!ownSidePanel(port)) return this.refusal('not-trusted');
    if (!portBoundToSession(port, this.id)) return this.refusal('other-session');
    const id = msg?.id;
    const sessionId = msg?.sessionId;
    const revision = msg?.revision;
    const decision = msg?.decision;
    if (typeof id !== 'string' || !id) return this.refusal('unknown-request');
    if (typeof sessionId !== 'string' || sessionId !== this.id) return this.refusal('wrong-session');
    if (typeof revision !== 'number') return this.refusal('stale-revision');
    if (decision !== ALLOW && decision !== DENY) return this.refusal('malformed-decision');
    const result = this.access.respondApproval({ id, sessionId, revision, decision });
    if (!result.ok) return this.refusal(result.reason);
    return { ok: true, changed: true, ...this.access.state() };
  }

  /**
   * The card of the user before a program of a local connector starts.
   *
   * The card is always shown, in every access mode: a program on the
   * computer of the user does not start on the say-so of the agent. The
   * question goes through the authority of the session, so the panel answers
   * it the way it answers every other question.
   */
  // @store-strip-start
  async askLocalStart(detail) {
    const { promise } = this.access.requestApproval({
      action: 'connector_start',
      kind: LOCAL_EXECUTION,
      args: {
        program: String(detail?.program ?? ''),
        args: stringList(detail?.args),
        cwd: String(detail?.cwd ?? ''),
        envNames: stringList(detail?.envNames),
      },
      connector: {
        id: String(detail?.connectorId ?? ''),
        name: String(detail?.name ?? ''),
        kind: 'local',
        destination: String(detail?.program ?? ''),
      },
    });
    const answer = await promise;
    return answer.approved === true;
  }

  /**
   * Starts a local connector from the page of the connector.
   *
   * The card of the user is asked for when there is no approval, or when the
   * command or the program changed since the last one.
   */
  async startLocalConnector(id) {
    return this.connectors.startLocal(String(id ?? ''), { reason: 'test' });
  }

  /**
   * Stops the program of a local connector.
   *
   * The program is the one this session started, so the stop goes through the
   * same registry: a program of another session is not touched.
   */
  async stopLocalConnector(id) {
    await this.connectors.stopLocal(String(id ?? ''));
    return this.connectors.localState(String(id ?? ''));
  }

  /**
   * The state of a local connector, as the page of the connector shows it.
   */
  async localConnectorState(id) {
    return this.connectors.localState(String(id ?? ''));
  }
  // @store-strip-end

  /**
   * The mode moved: lowering access stops the task; raising it lets it go on. The
   * approvals and the permits of the old mode are withdrawn, and every panel
   * of this session is told what is now in force.
   */
  onAccessChanged() {
    // setMode already withdrew old approvals and permits. An explicit upgrade
    // must not abort the task whose pending action the user wants to release.
    if (this.access.mode !== FULL_ACCESS) this.stop();
    this.broadcastAccess();
  }

  /** The mode that is really in force, to every panel of this session. */
  broadcastAccess() {
    this.broadcast({ type: 'access-state', ...this.access.state(), ...this.profileAccessField() });
  }

  /**
   * Tells every panel of this session something that is not a moment of the
   * conversation.
   *
   * The state of the worker is not stored: a mode, a question and the way it
   * ended belong to the moment they happen, and a panel that comes back gets
   * the live state with the replay instead of a history of it.
   */
  broadcast(event) {
    for (const port of this.ports) {
      try {
        port.postMessage(event);
      } catch {
        // The panel is gone; the next one gets the state with the replay.
      }
    }
  }

  emit(event) {
    if (this.disposed || !event || typeof event !== 'object') return;
    this.lastActiveAt = Date.now();
    if (event.type === 'final') this.continuation = null;
    if (event.type === 'status') event.resumable = Boolean(this.continuation) && !event.running;
    if (event.type === 'tool-end' && event.secret && event.callId) {
      for (let i = this.transcript.length - 1; i >= 0; i -= 1) {
        const prev = this.transcript[i];
        if (prev?.type === 'tool-start' && prev.callId === event.callId) {
          this.transcript[i] = { ...prev, args: projectToolArgs(prev.name, prev.args, { secret: true }) };
          break;
        }
      }
    }
    if (event.type === 'tool-end' && typeof event.summary === 'string') {
      event.summary = redactSecretReadOutput(event.summary);
    }
    if (!STREAMING.has(event.type)) {
      event.at ??= Date.now(); // the panel shows durations from these
      this.transcript.push(event);
      this.scheduleSave();
      try {
        if (event.type === 'final') void Promise.resolve(this.transition('finished')).catch(() => {});
        else if (event.type === 'ask') void Promise.resolve(this.transition('ask', `ask-${(this.asks += 1)}`)).catch(() => {});
      } catch {
        // Notification errors never stop event emission.
      }
    }
    try {
      this.broadcast(event);
    } catch {
      // Closed or dead ports are ignored so emit is as safe as broadcast.
    }
  }

  /** Shows a notice and returns its id; `{ dismiss: id }` withdraws one (a retry that ended). */
  notify = (notice) => {
    if (notice.dismiss) return this.emit({ type: 'notice-dismissed', id: notice.dismiss });
    // One "trying again" notice per task: a flaky provider must not make it blink.
    if (notice.kind === 'retrying') {
      if (this.retryNoticeShown) return null;
      this.retryNoticeShown = true;
    }
    const id = crypto.randomUUID();
    this.emit({ type: 'notice', id, ...notice });
    return id;
  };

  /**
   * A message sent while the task runs. "next-step": the model reads it before its
   * next turn; "interrupt": its current turn is cut short to read it now; "queue":
   * it waits for the task to finish and then starts the follow-up task.
   */
  steer(text, mode = 'next-step', { display, images, attached } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) return;
    const shown = display || clean;
    const attachedImages = Array.isArray(images) ? images : [];
    if (!this.running) {
      this.start(clean, { display: shown, images: attachedImages, attached });
      return;
    }
    this.enqueue({ id: crypto.randomUUID(), text: shown, model: clean, images: attachedImages, attached, mode: ['interrupt', 'queue'].includes(mode) ? mode : 'next-step', now: mode === 'interrupt' });
  }

  /** A message or /compact request that waits for the running task; "interrupt" cuts the current turn short. */
  enqueue(item) {
    this.inbox.push(item);
    this.emit({ type: 'pending-added', item: { id: item.id, text: item.text, mode: item.mode, now: item.now } });
    this.scheduleSave();
    if (item.now) this.turnAbort?.abort();
  }

  /**
   * `/compact [focus]`. With no task running the conversation is compacted now. While
   * one runs the request is a waiting message like any other and follows the same
   * mode: "next-step" compacts before the model's next turn, "interrupt" cuts the
   * current turn short and compacts, "queue" waits until the task has finished.
   */
  requestCompact(focus = '', mode = 'next-step') {
    if (!this.running) {
      this.compactAndSettle({ focus });
      return;
    }
    const kind = ['interrupt', 'queue'].includes(mode) ? mode : 'next-step';
    this.enqueue({ id: crypto.randomUUID(), text: focus ? `/compact ${focus}` : '/compact', model: '', images: [], mode: kind, now: kind === 'interrupt', compact: { focus } });
  }

  /** "Send now" on a waiting message: into the running task at once, or as a new task. */
  sendNow(id) {
    const item = this.inbox.find((m) => m.id === id);
    if (!item) return;
    if (!this.running) {
      if (!this.taskAllowed()) {
        // The message stays queued: it is not lost, and the user is told
        // once why it did not start.
        this.refuseForUpdate('The extension is updating right now. Your message waits for the update to finish.');
        return;
      }
      this.dropMessage(id);
      if (item.compact) this.compactAndSettle({ focus: item.compact.focus });
      else this.start(item.model || item.text, { display: item.text, images: item.images, attached: item.attached });
      return;
    }
    item.now = true;
    this.turnAbort?.abort();
  }

  dropMessage(id) {
    const before = this.inbox.length;
    this.inbox = this.inbox.filter((m) => m.id !== id);
    if (this.inbox.length === before) return;
    this.emit({ type: 'pending-removed', id });
    this.scheduleSave();
  }

  /** What runAgent uses to deliver messages (see runAgent's `steering`). */
  steering() {
    // A /compact request is not a message for the model: compaction() takes it.
    const due = (m) => !m.compact && (m.now || m.mode !== 'queue');
    return {
      waiting: () => this.inbox.some(due),
      take: () => {
        const ready = this.inbox.filter(due);
        for (const m of ready) {
          this.dropMessage(m.id);
          this.emit({ type: 'user', text: m.text, steer: true });
        }
        // The reply language is restated with each message, as with each task.
        // `model` is the full file text; `text` is the short line shown in the chat.
        return ready.map((m) => ({
          text: (m.model || m.text) + replyLanguageReminder(this.settings?.replyLanguage),
          images: m.images ?? [],
        }));
      },
      turnSignal: (signal) => {
        this.turnAbort = new AbortController();
        return AbortSignal.any([signal, this.turnAbort.signal]);
      },
    };
  }

  /**
   * What runAgent calls between model turns (see runAgent's `compaction`). A due
   * /compact request is done now. The automatic one follows the same steering
   * mode as a message: with "queue" it waits for the task to end (settle()
   * does it then); otherwise it is done at this turn boundary. How big the
   * conversation is comes from the last turn's input tokens, or, on a task's
   * first turn, from the turn the previous task ended with.
   */
  estimatedSessionTokens(session = this.session) {
    if (typeof session?.estimatedInputTokens === 'function') {
      const est = session.estimatedInputTokens();
      if (Number.isFinite(est) && est > 0) return est;
    }
    if (Array.isArray(session?.messages)) {
      const est = estimateConversationTokens(session.messages);
      if (est > 0) return est;
    }
    let chars = 0;
    let sawTurn = false;
    for (let i = this.transcript.length - 1; i >= 0; i -= 1) {
      const e = this.transcript[i];
      if (e?.type === 'compacted') {
        chars += String(e.summary ?? '').length;
        break;
      }
      if (e?.type === 'turn-end') sawTurn = true;
      if (typeof e?.text === 'string') chars += e.text.length;
      if (typeof e?.report === 'string') chars += e.report.length;
      if (typeof e?.summary === 'string') chars += e.summary.length;
    }
    return sawTurn && chars > 0 ? Math.ceil(chars / 4) : 0;
  }

  /**
   * The automatic compaction setting with the threshold it really applies. The
   * threshold the user set wins, but it never passes 80% of the model's context
   * window: an 80k threshold on a 128k model compacts at 80k anyway, while a
   * 200k threshold on a 256k model compacts at 80% of the window instead of at
   * its very edge. The check before a turn and the check when the session is
   * free both use it, so they agree on when a conversation is too long.
   */
  autoCompactConfig(model = '') {
    const config = this.settings?.autoCompact;
    const windowTokens = contextWindowFor(String(typeof model === 'function' ? model() : model ?? '').split(' · ').pop());
    const threshold = Math.min(Number(config?.thresholdTokens) || 0, Math.floor(windowTokens * 0.8));
    return { config: { ...config, thresholdTokens: threshold }, windowTokens };
  }

  compaction(model = '') {
    return {
      // `start` is the check before the task is added to the conversation: nothing to continue yet.
      beforeTurn: async ({ session, inputTokens, signal, task, images, start = false }) => {
        const estimated = !inputTokens ? this.estimatedSessionTokens(session) : 0;
        const effectiveInput = inputTokens || estimated;
        const size = effectiveInput || lastInputTokens(this.transcript);
        const carry = start ? null : { task, images };
        const asked = this.inbox.filter((m) => m.compact && (m.now || m.mode !== 'queue'));
        for (const m of asked) this.dropMessage(m.id);
        if (asked.length) {
          return this.runCompaction(session, { focus: joinFocus(asked), auto: false, continueTask: !start, carry, signal, size });
        }
        const { config: tuned, windowTokens } = this.autoCompactConfig(model);
        // A compaction that did not shrink the conversation waits for it to grow
        // again before another summary is paid for. Past the urgent limit the
        // conversation is compacted whatever it is: the model's own limit is
        // closer than the cost of the summary — but both the postponement and
        // the urgent limit stay bounded below the window itself, so waiting
        // never risks it.
        const urgent = Math.min(tuned.thresholdTokens * POSTPONE_LIMIT, Math.floor(windowTokens * 0.95));
        if (this.autoCompactBlockedUntil) {
          if (size < this.autoCompactBlockedUntil && size < urgent) return false;
          this.autoCompactBlockedUntil = 0;
        }
        if (this.autoCompactBlocked || this.compactedNotShrunk(tuned, effectiveInput)) return false;
        if (!autoCompactDue(tuned, size)) return false;
        // "Queue" postpones it to the end of the task, unless the conversation has grown so far past the
        // threshold that waiting would risk the model's limit.
        const postponed = this.settings?.steerMode === 'queue' && size < Math.min(tuned.thresholdTokens * POSTPONE_LIMIT, Math.floor(windowTokens * 0.9));
        if (postponed) return false;
        return this.runCompaction(session, { auto: true, continueTask: !start, carry, signal, size });
      },
    };
  }

  /**
   * The first turn read after an automatic compaction says whether it helped. A task
   * that is itself over the threshold keeps the conversation over it, and compacting
   * again every turn would only add a paid summary to each step: then the next one
   * waits until the conversation has grown past the size it had, so a long task is
   * compacted when it needs it and not at every turn. Past the urgent limit it is
   * compacted right away: the model's own limit is closer than the summary.
   * Zero is "no turn since": nothing to judge yet.
   */
  compactedNotShrunk(config, inputTokens) {
    if (!this.awaitingShrink || !inputTokens) return false;
    this.awaitingShrink = false;
    if (!autoCompactDue(config, inputTokens)) return false;
    if (inputTokens >= config.thresholdTokens * POSTPONE_LIMIT) return false;
    this.autoCompactBlockedUntil = inputTokens + Math.round(config.thresholdTokens * 0.25);
    return true;
  }

  /**
   * Asks the model for the summary and swaps it in (FallbackSession.compact).
   * Says whether it compacted. A failure is shown and the task goes on with the
   * conversation it has; Stop is passed on.
   */
  async runCompaction(session, { focus = '', auto = false, continueTask = false, carry = null, signal, size = 0 }) {
    this.emit({ type: 'compacting', auto });
    try {
      // The mode in force when the new conversation is built, not a snapshot of
      // it from before the summary: the summary takes a while, and the user may
      // have changed the mode in the mean time.
      const { summary, usage } = await session.compact({ prompt: compactPrompt(focus), signal, continueTask, carry, accessState: () => this.access.state() });
      this.emit({ type: 'compacted', auto, focus, summary, tokensBefore: size, usage: normalizeUsage(usage) });
      if (auto) this.awaitingShrink = true;
      return true;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      if (auto) this.autoCompactBlocked = true;
      this.emit({ type: 'compact-failed', auto, message: err.message });
      return false;
    }
  }

  /**
   * Compacts a conversation no task is running in: the session is busy while it
   * does, and Stop cancels it. Says how it ended: 'done', 'failed' or 'stopped'.
   */
  async compactIdle({ focus = '', auto = false } = {}) {
    if (this.running || this.disposed) return 'failed';
    if (!this.transcript.some((event) => event.type === 'user')) {
      this.emit({ type: 'compact-failed', auto, code: 'nothing' });
      return 'failed';
    }
    const abort = new AbortController();
    this.abort = abort;
    // The worker must stay alive while the model writes the summary, as it does for a task.
    const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), KEEP_ALIVE_MS);
    this.emit({ type: 'status', running: true });
    try {
      const settings = await loadSettings();
      this.settings = settings;
      // The session that holds the conversation, even if the backup finished the last task:
      // rebuilding it would put the summary request to the provider that had failed.
      if (!this.session) this.prepareModelSession(settings);
      const done = await this.runCompaction(this.session, { focus, auto, continueTask: false, signal: abort.signal, size: lastInputTokens(this.transcript) || this.estimatedSessionTokens(this.session) });
      return done ? 'done' : 'failed';
    } catch (err) {
      // Stop during a compaction is not a stopped task: a "stopped" event would offer to resume the last task.
      const stopped = err?.name === 'AbortError';
      if (auto) this.autoCompactBlocked = true;
      this.emit({ type: 'compact-failed', auto, ...(stopped ? { code: 'stopped' } : { message: err.message }) });
      return stopped ? 'stopped' : 'failed';
    } finally {
      clearInterval(keepAlive);
      this.abort = null;
      this.emit({ type: 'status', running: false });
      this.onSessionsChanged();
    }
  }

  /**
   * A /compact typed with no task running. What was waiting before it (left there by
   * a Stop, for the user to decide) stays; what is sent while it works is read after.
   */
  compactAndSettle({ focus }) {
    const before = new Set(this.inbox.map((m) => m.id));
    this.compactIdle({ focus }).then((how) => (how === 'stopped' ? null : this.settle({ keep: before, auto: false })), () => {});
  }

  /**
   * The session is free: /compact requests that waited, the automatic compaction
   * that "queue" mode postponed, then the messages that waited, as a follow-up task.
   * `keep` names what must stay where it is. A Stop during the compaction ends it all.
   */
  async settle({ keep = new Set(), auto: allowAuto = true } = {}) {
    if (this.disposed || this.running) return;
    const { config: tuned } = this.autoCompactConfig(() => this.session?.model || (this.settings ? slotSettings(this.settings).model : ''));
    let auto = allowAuto && !this.autoCompactBlocked && !this.autoCompactBlockedUntil && autoCompactDue(tuned, lastInputTokens(this.transcript) || this.estimatedSessionTokens(this.session));
    // A /compact typed while one is running waits for it, so asking again finds it.
    for (let asked = this.takeCompactRequests(keep); asked.length || auto; asked = this.takeCompactRequests(keep)) {
      const how = await this.compactIdle({ focus: joinFocus(asked), auto: !asked.length });
      if (how === 'stopped') return;
      auto = false;
    }
    this.drainInbox(keep);
  }

  /** The waiting /compact requests, taken off the inbox. */
  takeCompactRequests(keep) {
    const asked = this.inbox.filter((m) => m.compact && !keep.has(m.id));
    for (const m of asked) this.dropMessage(m.id);
    return asked;
  }

  /** The waiting messages become one follow-up task. */
  drainInbox(keep = new Set()) {
    const texts = this.inbox.filter((m) => !m.compact && !keep.has(m.id));
    if (!texts.length || this.disposed || this.running) return;
    if (!this.taskAllowed()) {
      // The messages stay queued: they are not lost, and the user is told
      // once why they did not start.
      this.refuseForUpdate('The extension is updating right now. Your messages wait for the update to finish.');
      return;
    }
    const next = texts.map((m) => m.model || m.text).join('\n\n');
    const nextImages = texts.flatMap((m) => m.images ?? []);
    const nextShown = texts.map((m) => m.text).join('\n\n');
    // The connectors the waiting messages named: the last one that named any
    // wins, so the follow-up task lists what the user chose last.
    const nextAttached = [...texts].reverse().map((m) => m.attached).find((ids) => Array.isArray(ids) && ids.length);
    for (const m of texts) this.dropMessage(m.id);
    this.start(next, { display: nextShown, images: nextImages, attached: nextAttached });
  }

  async start(text, { display, images, tabId, voiceLanguage, attached: attachedIds, resumed = false } = {}) {
    if (this.running) {
      this.emit({ type: 'error', message: 'A task is already running in this session. Stop it first.' });
      return;
    }
    // The extension may be updating itself. A task that starts now would be
    // ended by the reload in the middle of it, so it is refused here: this is
    // the path every task takes, and a message that waited for the session to
    // load comes through it as well.
    if (!this.taskAllowed()) {
      this.refuseForUpdate('The extension is updating right now. Wait for the update to finish, then try again.');
      return;
    }
    this.updateRefusalSaid = false;
    const shown = display || text;
    const attachedImages = Array.isArray(images) ? images : [];
    // The connectors the user attached to this chat came with the task. They
    // are a hint for the model, and they are kept with the task so a resumed
    // one keeps them too.
    this.setAttachedConnectors(attachedIds);
    const abort = new AbortController();
    this.abort = abort;
    this.tabLost = false;
    this.continuation = { task: text, images: attachedImages, tabId: tabId ?? null, at: Date.now(), attachedConnectors: this.attachedConnectors };
    // Extension API calls reset the service worker idle timer while the model thinks.
    const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), KEEP_ALIVE_MS);
    this.notified.clear();
    this.retryNoticeShown = false;
    this.autoCompactBlocked = false;
    this.autoCompactBlockedUntil = 0;
    this.awaitingShrink = false;
    if (!resumed) this.emit({ type: 'user', text: shown });
    this.emit({ type: 'status', running: true });
    let finished = false;
    try {
      await this.save();
      if (!this.titled) await this.nameAfter(shown);
      this.onSessionsChanged(); // after naming, so other panels list it with its title
      const settings = await loadSettings();
      if (voiceLanguage === 'ar' || voiceLanguage === 'en') settings.replyLanguage = { enabled: true, language: voiceLanguage };
      this.settings = settings;
      // The connectors are read at the start of every task: a connector that
      // was switched on, off or removed in another panel is seen here, and
      // the tool list of the model is built from it.
      await this.refreshConnectors(settings);
      this.prepareModelSession(settings);
      this.browser.overlay.begin({ enabled: settings.showCursor, uiLanguage: settings.uiLanguage });
      this.browser.tabId = null; // each task starts on the tab the user is looking at
      const tab = await this.browser.startOn(tabId);
      const execute = createToolExecutor(this.browser, { askUser: (q, opts) => this.askUser(q, abort.signal, opts), signal: abort.signal, notebook: this.notebook, onNotebookChange: () => this.scheduleSave(), allowed: () => this.allowedToolNames(settings), access: this.access, getProject: () => this.project, connectors: this.connectors });
      let untrustedContext = '';
      // @store-strip-start
      if (this.project) {
        this.emit({ type: 'tool-start', step: 0, callId: 'initial-project-context', name: 'project_context', args: {} });
        const result = await execute('project_context', {});
        if (result.isError) throw new Error(result.output);
        // The text of the project is not part of the task. It reaches the model
        // as a message of its own, framed as data, so a file cannot be read as
        // something the user asked for.
        untrustedContext = result.output;
        this.emit({ type: 'tool-end', step: 0, callId: 'initial-project-context', name: 'project_context', ok: true, summary: 'Initial project context loaded, including the recursive file inventory and explicit reading limits.' });
      }
      // @store-strip-end
      // The user may have changed access mode while approving project reads.
      // Seed the first model turn with the current authority snapshot.
      this.prepareModelSession(settings);
      const fastLayer = settings.fast.enabled && settings.fast.apiKey
        ? createFastLayer({ config: settings.fast, browser: this.browser, execute, task: text, ask: createFastAsk(settings.fast, this.notify) })
        : null;
      await runAgent({
        fastLayer,
        session: this.session,
        execute,
        task: (resumed ? `Resume the interrupted task below from the current page and saved progress. Check the current state first. Never repeat a completed send, purchase, deletion or other side effect merely because the previous run stopped. If its outcome is uncertain, verify it before proceeding.\n\n${text}` : text) + (this.project ? `\n\n[Selected project: ${this.project.name}. Use project_list/read/write/run for its files and commands. File paths are relative to the selected root.]` : '') + describeTabContext(tab) + replyLanguageReminder(settings.replyLanguage),
        untrustedContext,
        images: attachedImages,
        maxSteps: Math.max(1, Number(settings.maxSteps) || 40),
        signal: abort.signal,
        emit: (event) => this.emit(event),
        steering: this.steering(),
        // The window follows the model that is actually answering: after a
        // switch to the backup, the backup's window is the one that matters.
        compaction: this.compaction(() => this.session?.model || slotSettings(settings).model),
        getAccessState: () => this.access.state(),
      });
      finished = true;
    } catch (thrown) {
      // A task ended because its tab was closed is a failure, not a stop by the
      // user, even though it was ended through the abort signal.
      const err = this.tabLost && !isWorkingTabClosed(thrown) ? new WorkingTabClosedError(this.browser.homeTabId) : thrown;
      const stopped = !this.tabLost && (abort.signal.aborted || err.name === 'AbortError');
      const resumableError = !stopped && !this.tabLost && !isWorkingTabClosed(err) && isResumableProviderError(err);
      if (!stopped && !resumableError) this.continuation = null;
      // The code is the stable name of the failure: the panel translates it, and
      // the message is what a reader without the code sees.
      const code = typeof err?.code === 'string' ? err.code : '';
      this.emit(stopped ? { type: 'stopped' } : { type: 'error', message: err.message, code });
      if (!stopped) this.transition('failed'); // stopped by the user: they know
    } finally {
      clearInterval(keepAlive);
      // The run is over: nothing it approved survives it. The mode the user
      // chose stays, so the next task of this chat runs under it.
      this.access.finish('finished');
      // The task is over: its tab closing later does not end other work. This
      // happens before the runner takes a new task, so the cleanup below cannot
      // disarm the next task's tracking.
      this.browser.finishTask?.();
      this.abort = null;
      this.pendingQuestion = null;
      this.clearAskNotices();
      await this.browser.overlay.end();
      // Pages opened for reading are done once the task is. The starting tab stays.
      await this.browser.closeDisposableTabs().catch(() => {});
      await this.browser.detachAll();
      this.turnAbort = null;
      this.emit({ type: 'status', running: false });
      this.onSessionsChanged();
    }
    // /compact requests that waited, then the messages still waiting as the follow-up
    // task, sent together. After a Stop or an error they stay, so the user decides.
    if (finished && !this.disposed) await this.settle();
  }

  /**
   * Each task starts on the primary provider. A new model session is seeded with
   * the conversation so far when the backup finished the last task, the model
   * settings changed, the access mode changed, or the session was reopened from
   * storage.
   *
   * The mode the worker enforces is handed to the session as the runtime
   * snapshot it is: the prompt of the primary and of the backup describe the
   * mode that is really in force, and the key of the session includes it, so
   * a mode that moved is described by the next task. The snapshot is read
   * from the authority and from nowhere else: a setting, a message or a
   * transcript never names a mode. A session that is built later reads the
   * mode again, so a backup that takes over later describes the mode that is
   * in force then.
   *
   * The connectors are part of it as well: the session holds the tool list and
   * the prompt it was built with, so a connector that changed builds a new
   * session at the next task.
   */
  prepareModelSession(settings) {
    const accessState = this.access.state();
    const connectorState = this.connectors.sessionState();
    const key = modelSessionKey(settings, { accessState, connectorState });
    if (this.session && this.sessionKey === key && !this.session.switched) return;
    const log = this.session?.log ?? this.storedLog;
    const modeMoved = Boolean(this.session) && this.sessionMode !== accessState.mode;
    const reason = !this.session ? 'continuing an earlier session'
      : this.session.switched ? 'the previous task was finished by the backup provider'
        : modeMoved ? 'the access mode in force changed'
          : 'the model was changed in settings';
    this.session = createModelSession(settings, { notify: this.notify, seed: log ? { log, reason } : null, conversationId: this.id, notebook: this.notebook, accessState: () => this.access.state(), history: conversationHistory(this.transcript), connectorTools: connectorState.tools, connectorPrompt: connectorState.prompt });
    this.sessionKey = key;
    this.sessionMode = accessState.mode;
  }

  /**
   * Reads the connectors of the store and builds the table of their tools.
   *
   * A connector that cannot be reached is remembered with its error; it never
   * stops a task, and the task goes on with the tools that are there.
   */
  async refreshConnectors(settings) {
    try {
      await this.connectors.refresh({
        attached: this.attachedConnectorIds(),
        takenNames: toolDefinitions(effectiveSettings(settings)).map((tool) => tool.name),
      });
    } catch {
      // The store of the connectors cannot be read: the task goes on without
      // the tools of the connectors, and without the ones of the last task.
      this.connectors.clearTools();
    }
  }

  /** The ids of the connectors the user attached to this chat. */
  attachedConnectorIds() {
    // The composer menu of the task fills this in.
    return [...this.attachedConnectors];
  }

  /**
   * Keeps the connectors the user attached to this chat.
   *
   * They come from the panel of the user and they only decide which
   * connectors the block of the prompt lists first.
   */
  setAttachedConnectors(ids) {
    this.attachedConnectors = attachedConnectorIds(ids);
    return this.attachedConnectors;
  }

  /**
   * The names the executor accepts: the tools of the extension and the tools
   * of the connectors that are switched on. The set is read again at every
   * call, so a connector that was switched off while the task runs is gone
   * from it.
   */
  allowedToolNames(settings) {
    const names = new Set(toolDefinitions(effectiveSettings(settings)).map((tool) => tool.name));
    for (const name of this.connectors.allowedNames()) names.add(name);
    return names;
  }

  async nameAfter(task) {
    await store.titleFromFirstTask(this.id, task);
    const meta = (await store.listSessions()).find((s) => s.id === this.id);
    if (meta) await this.rename(meta.title);
  }

  async rename(title) {
    this.title = title;
    this.titled = true;
    await this.browser.rename(title);
  }

  resume(tabId) {
    if (this.running || !this.continuation) return;
    const checkpoint = this.continuation;
    this.storedLog = this.session?.log ?? this.storedLog;
    this.session = null; // rebuild from saved history, without unfinished tool calls
    return this.start(checkpoint.task, { images: checkpoint.images ?? [], tabId: tabId ?? checkpoint.tabId ?? undefined, resumed: true, attached: checkpoint.attachedConnectors });
  }

  /**
   * The tab the task works on is gone. The task ends now, not at its next
   * tool: a model turn, an approval or a question it waits on is cancelled,
   * and nothing approved may run.
   */
  endForLostTab() {
    if (!this.abort || this.tabLost) return;
    this.tabLost = true;
    this.access.cancel('tab-closed');
    void this.browser.dismissAllDialogs?.('tab-closed');
    this.abort.abort();
    this.browser.overlay.end();
  }

  stop() {
    // A stop withdraws what was approved: nothing waits for an answer and
    // nothing that was allowed may run any more. The mode itself stays: the
    // session may go on with the mode the user chose.
    this.access.cancel('stopped');
    void this.browser.dismissAllDialogs?.('stopped');
    if (!this.abort) return;
    this.abort.abort();
    this.browser.overlay.end(); // feedback now, not after the current step returns
  }

  /** For a deleted session: stop its task and never save again, or its last events would recreate it. */
  dispose() {
    this.disposed = true;
    clearTimeout(this.saveTimer);
    this.stop(); // the task stops and the authority is withdrawn
    // The sessions of the connectors are closed with the session.
    void this.connectors?.close?.();
    for (const port of [...this.ports]) this.detachPort(port);
  }

  askUser(question, signal, options = []) {
    const cleanOptions = Array.isArray(options)
      ? options.map((one) => String(one ?? '').trim()).filter(Boolean)
      : [];
    // The id of this question. The panel sends it back with the answer, so an
    // option of a question that is over cannot answer this one.
    const askId = `ask_${++this.askSeq}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        fn();
      };
      const onResolve = (text) => finish(() => resolve(text));
      const onAbort = () => finish(() => {
        if (this.pendingQuestion?.resolve === onResolve) {
          this.pendingQuestion = null;
          this.clearAskNotices();
        }
        reject(new DOMException('Stopped by user', 'AbortError'));
      });
      const timeoutMs = Number.isFinite(this.askUserTimeoutMs) && this.askUserTimeoutMs > 0
        ? this.askUserTimeoutMs
        : ASK_USER_TIMEOUT_MS;
      const timer = setTimeout(() => {
        finish(() => {
          if (this.pendingQuestion?.resolve === onResolve) {
            this.pendingQuestion = null;
            this.clearAskNotices();
            this.emit({ type: 'ask-expired', askId });
          }
          reject(new Error('Timed out waiting for the user’s answer.'));
        });
      }, timeoutMs);
      this.pendingQuestion = { askId, question, options: cleanOptions, resolve: onResolve };
      this.emit({ type: 'ask', askId, question, options: cleanOptions });
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  answer(text, display, askId = '') {
    const pending = this.pendingQuestion;
    if (!pending) return;
    // An answer that names another question was made for a question that is
    // over: it answers nothing, and the question that waits now stays.
    if (typeof askId === 'string' && askId && pending.askId && askId !== pending.askId) return;
    this.pendingQuestion = null;
    this.clearAskNotices();
    this.emit({ type: 'user', text: display || text, answer: true });
    pending.resolve(text);
  }

  /** A desktop notification for a task transition, at most once each, if the user turned them on. */
  async transition(kind, key = kind) {
    if (this.notified.has(key)) return;
    this.notified.add(key);
    const settings = this.settings ?? (await loadSettings().catch(() => null));
    const id = await notifyTransition({ kind, sessionId: this.id, tabId: this.browser.tabId, groupId: this.browser.groupId, settings });
    if (kind === 'ask' && id) {
      if (this.pendingQuestion) this.askNotices.push(id);
      else clearNotification(id); // answered while the notification was being shown
    }
  }

  /** The question was answered or the task ended: its notifications no longer apply. */
  clearAskNotices() {
    for (const id of this.askNotices.splice(0)) clearNotification(id);
  }

  scheduleSave() {
    if (this.disposed) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
  }

  async save() {
    clearTimeout(this.saveTimer);
    if (this.disposed) return;
    const body = sanitizeSessionBody({
      transcript: this.transcript,
      log: this.session?.log ?? this.storedLog,
      groupId: this.browser.groupId,
      notebook: this.notebook.toJSON(),
      pending: this.inbox,
      project: this.project,
      continuation: this.continuation,
    });
    await store.saveSession(this.id, body);
  }
}

/** The focus texts of waiting /compact requests, as one. */
function joinFocus(items) {
  return items.map((m) => m.compact?.focus).filter(Boolean).join('; ');
}

export function isResumableProviderError(err) {
  if (!err) return false;
  if (Number.isInteger(err.status)) return true;
  if (err.network || err.name === 'DeadlineError' || err.name === 'ProviderHttpError') return true;
  const msg = String(err.message ?? '');
  return /Model request failed|Primary failed:|HTTP \d{3}|did not answer within|response stream ended|The model returned an error|The model response failed|Claude request failed|ChatGPT request failed|Grok request failed|Gemini request failed|Kimi request failed/i.test(msg);
}
