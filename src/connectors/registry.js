// The registry of the connectors.
//
// The registry holds the connectors the user added, their clients and their
// tool lists, and it is the only place that knows what a connector may do. It
// lives in the worker and it rebuilds itself from the store every time a task
// starts, so a connector that was switched on, off or removed in another panel
// is seen at the next turn.
//
// The rules of the design:
// - a tool is registered only when the permission gate is in place, so no
//   build can put a connector tool in front of the model before the rules of
//   the specification are enforced,
// - a connector is connected when it is needed, not when the worker starts,
// - the list of the tools is cached, and its fingerprint is compared on every
//   fetch: a list that changed leaves every tool of that connector disabled
//   until the user approves the new one,
// - the approval of a list is what makes a tool callable; a connector that
//   was never approved offers no tools at all,
// - the answer the permission authority asks about a tool is "read" only for
//   a remote tool the user marked "reads only" by hand.

import { CONNECTORS_KEY, readConnectors, updateConnector } from './store.js';
import { endpointHash, normalizeConnector, prefsForTools, secretIdentityHash } from './model.js';
import { createClient, LIST_MAX_AGE_MS } from './mcp-client.js';
import { encodedQueryValues, sentHeaderValue } from './http-transport.js';
import { connectorGateReady } from '../permissions/policy.js';
import { fingerprintTools, hashText, pinRevisionOf } from './fingerprint.js';
// @store-strip-start
import { NativeTransport, inspectLocal } from './native-transport.js';
import { readLocalApproval, writeLocalApproval, approvalMatches, approvalCovers } from './local-approval.js';
// @store-strip-end
import {
  CONNECTOR_TOOL_BUDGET,
  ToolBridge,
  aliasFor,
  asText,
  cleanDescription,
  cleanSchema,
  cleanToolName,
  scrubConnectorText,
  removeConnectorSecrets,
  scrubSchemaStrings,
} from './tool-bridge.js';
import { connectorPromptBlock } from '../agent/prompt.js';

/** The prefix of the name a connector tool is called by. */
const TOOL_PREFIX = 'mcp__';

/** Validates one of the four Claude-style tool permission modes. */
export function normalizeToolPermission(value) {
  if (value === 'always-allow' || value === 'needs-approval' || value === 'always-ask' || value === 'blocked') {
    return value;
  }
  return '';
}

/** Derives the effective permission mode from legacy flags and stored mode metadata. */
export function toolPermissionOf({ enabled, access, mode }) {
  if (enabled !== true) return 'blocked';
  if (access === 'read') return 'always-allow';
  return mode === 'needs-approval' ? 'needs-approval' : 'always-ask';
}

/**
 * The permission mode of one tool of the list that is shown now.
 *
 * A mode belongs to the list it was chosen for: it comes from the preference
 * of that list, and only a preference of that very list may fall back to the
 * mode the connector kept. A tool of another list — a list whose fingerprint
 * is not the one the mode was chosen for — gets no mode at all, so a server
 * that changes what a tool says about itself never hands back a mode the user
 * chose for the tool it used to be.
 */
function modeForTool(prefs, toolModes, name) {
  const pref = prefs?.[name];
  if (!pref) return '';
  if (typeof pref.mode === 'string' && pref.mode) return pref.mode;
  return typeof toolModes?.[name] === 'string' ? toolModes[name] : '';
}

/** The name of the switch that makes a connector ask before every call. */
const ASK_EVERY_CALL = 'askEveryCall';

/**
 * What a connector says when it has to be signed in again, with the reason a
 * server gave for refusing the credential when there is one.
 */
function signInError(reason = '') {
  return `This connector has to be signed in again.${reason ? ` The server said: ${reason}` : ''}`;
}

/**
 * Takes the reason a server gave away from a connector.
 *
 * A reason explains the refusal of one address, so it may not stay when that
 * address is gone: the card would blame the new one for what the old one was
 * told. The sentence that shows the reason goes with it, whatever the status
 * of the connector is: one that was switched off keeps showing what it had.
 */
function dropSignInReason(entry) {
  const reason = entry.signInReason;
  if (!reason) return;
  entry.signInReason = '';
  if (entry.error === signInError(reason)) entry.error = signInError();
}

/** How long a task waits for one connector to answer before it starts without it. */
export const REFRESH_TIMEOUT_MS = 10_000;

// @store-strip-start
/**
 * How long a program of a local connector runs without a call before it is
 * stopped. A program that waits is a program the user did not ask for.
 */
export const LOCAL_IDLE_MS = 5 * 60 * 1000;
// @store-strip-end

/**
 * The registry of the connectors.
 *
 * It is built with `createConnectorRegistry`; the class is exported so a test
 * can hold one of its own.
 */
export class ConnectorRegistry {
  constructor({ fetch: fetchImpl, now = () => Date.now(), gate = connectorGateReady, listMaxAgeMs = LIST_MAX_AGE_MS, refreshTimeoutMs = REFRESH_TIMEOUT_MS, authProvider = null, askStart = null, runtime = globalThis.chrome?.runtime } = {}) {
    this.refreshTimeoutMs = refreshTimeoutMs;
    this.fetch = fetchImpl;
    this.now = now;
    this.gate = gate;
    this.listMaxAgeMs = listMaxAgeMs;
    // The sign-in of the connectors. It is given to the client of a
    // connector, so the token of a connector never sits in the list.
    this.authProvider = authProvider;
    // The card of the user before a local program starts. The registry never
    // starts one by itself: this is the only way in.
    this.askStart = typeof askStart === 'function' ? askStart : null;
    // The private native host, for the local connectors.
    this.runtime = runtime;
    /** The connectors, by their id. */
    this.entries = new Map();
    /** The programs of the local connectors that run now. */
    this.localRuns = new Map();

    /** The bridge between the tools and the executor. */
    this.bridge = new ToolBridge({ registry: this });
    /** The revision of the store the table was built from. */
    this.revision = 0;
    /** The connectors of the table, in the order the model sees them. */
    this.built = [];
    /** The ids the user attached to the chat of this task. */
    this.attached = [];
    /** The names of the built-in tools, so a connector never takes one of them. */
    this.takenNames = [];
  }

  /**
   * Reads the connectors from the store and builds the table of the tools.
   *
   * The list of the tools of every switched-on connector is fetched again when
   * it is older than a minute, and the fingerprint is compared: a list that
   * changed leaves the tools of that connector disabled until the user
   * approves the new one. A connector that cannot be reached is remembered
   * with its error; it never stops a task.
   */
  async refresh({ attached = [], takenNames = null, force = false } = {}) {
    this.attached = Array.isArray(attached) ? attached.filter((id) => typeof id === 'string') : [];
    if (Array.isArray(takenNames)) this.takenNames = takenNames;
    const { revision, items } = await readConnectors();
    this.revision = revision;
    const meta = await this.readMeta();
    const seen = new Set();
    await Promise.all(items.map(async (item) => {
      seen.add(item.id);
      // A connector that does not answer in time never holds the task back:
      // it is marked as failed and the task starts with the tools that are
      // there.
      let timer = null;
      const slow = new Promise((resolve) => {
        timer = setTimeout(() => resolve('slow'), this.refreshTimeoutMs);
      });
      try {
        const done = await Promise.race([this.loadEntry(item, meta, force).then(() => 'done'), slow]);
        if (done === 'slow') {
          const entry = this.entries.get(item.id);
          if (entry) {
            // A connector that did not answer is not trusted with the old
            // state: its tools are off until it answers.
            entry.loadSeq += 1;
            entry.changeSeq = (entry.changeSeq ?? 0) + 1;
            entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
            entry.status = 'error';
            entry.error = 'The connector did not answer in time.';
            entry.approved = false;
            entry.reviewId = '';
            entry.list = [];
            entry.listFingerprint = '';
            entry.listedAt = 0;
            entry.tools = [];
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }));
    for (const [id, entry] of [...this.entries]) {
      if (seen.has(id)) continue;
      await this.closeEntry(entry);
      this.entries.delete(id);
    }
    this.build();
    return this.state();
  }

  /**
   * Reads one connector again and gives the state of it.
   *
   * The Settings page asks about one connector at a time, so only that one is
   * connected; the others keep the state they had. `force` asks the server for
   * its list again, and `connect` asks for the list of a connector that is off,
   * which is what the Test connection of the page does.
   */
  async refreshOne(id, { force = false, connect = true } = {}) {
    const { revision, items } = await readConnectors();
    this.revision = revision;
    const item = items.find((one) => one.id === id);
    if (!item) throw new Error('This connector is gone.');
    const meta = await this.readMeta();
    await this.loadEntry(item, meta, force, { connect });
    this.build();
    return this.state();
  }

  /**
   * One connector of the store, as the registry holds it.
   *
   * The client of a connector is built when it is first needed and kept until
   * the connector is switched off or its destination changes. `connect` asks
   * for the list of a connector that is off: the Settings page tests a
   * connector before the user switches it on.
   */
  async loadEntry(item, meta, force, { connect = false } = {}) {
    const flags = meta && typeof meta.flags === 'object' ? meta.flags : (meta ?? {});
    const emails = meta && typeof meta.emails === 'object' ? meta.emails : {};
    const allModes = meta && typeof meta.toolModes === 'object' ? meta.toolModes : {};
    let entry = this.entries.get(item.id);
    if (!entry) {
      entry = {
        id: item.id,
        client: null,
        signature: '',
        // The generation of the account that signed in: the client and the
        // review of this connector are bound to it.
        authGeneration: 0,
        list: [],
        listFingerprint: '',
        listedAt: 0,
        approved: false,
        reviewId: '',
        usedReviewId: '',
        status: 'idle',
        error: '',
        lastUsedAt: 0,
        number: 0,
        tools: [],
        toolModes: {},
        accountEmail: '',
        skipped: [],
        baseSkipped: [],
        loadSeq: 0,
        changeSeq: 0,
        reviewSeq: 0,
        // The channel of a local connector, when there is one.
        localTransport: null,
        // @store-strip-start
        // What the host found about the program, and the last output of it.
        localPlan: null,
        localStderr: '',
        // @store-strip-end
      };
      this.entries.set(item.id, entry);
    }
    // A later load makes an earlier one that is still running void: it may not
    // write over the state of the later one.
    const seq = ++entry.loadSeq;
    entry.name = item.name;
    entry.kind = item.kind;
    entry.slug = item.slug;
    entry.enabled = item.enabled === true;
    entry.askEveryCall = flags[item.id] === true;
    // The email the user typed wins, an empty one included: it says that the
    // user cleared it. A connector that signs in and has none shows the email
    // of its sign-in.
    //
    // The state of the sign-in is read once, here: the email of the account
    // comes from it, and so does the generation of the account, which the
    // client and the review of this connector are bound to. A sign-in that
    // cannot be read says nothing about the account.
    const readsSignIn = (item.auth?.type ?? 'none') === 'oauth' && typeof this.authProvider?.state === 'function';
    const authState = readsSignIn ? await this.authProvider.state(item).catch(() => null) : null;
    // A later load took over while the sign-in was read: this one may not
    // write over the state of that one.
    if (seq !== entry.loadSeq) return entry;
    // A connector that does not sign in with a server has no account, and its
    // generation stays 0.
    const nextAuthGeneration = Number.isSafeInteger(authState?.authGeneration) ? authState.authGeneration : 0;
    if (entry.authGeneration !== nextAuthGeneration) {
      // Another account: nothing that was shown or approved for the old one
      // stands for the new one. It is cleared here, before anything else is
      // awaited, so a review of the old account can never be approved while
      // this load is still running.
      entry.changeSeq = (entry.changeSeq ?? 0) + 1;
      entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
      entry.approved = false;
      entry.reviewId = '';
      entry.list = [];
      entry.listFingerprint = '';
      entry.listedAt = 0;
      entry.tools = [];
      entry.skipped = [];
      entry.baseSkipped = [];
      entry.authGeneration = nextAuthGeneration;
      // A replacement sign-in starts without the old reason; the sign-out the
      // refusal itself caused keeps it, because it is what explains that state.
      if (authState?.signedIn === true) dropSignInReason(entry);
    }
    let resolvedEmail = Object.hasOwn(emails, item.id) ? emails[item.id] : null;
    if (resolvedEmail === null && readsSignIn) {
      resolvedEmail = typeof authState?.email === 'string' ? authState.email.trim() : '';
    }
    const nextEndpointHash = await endpointHash(item);
    // The reason a server gave belongs to the whole address it refused, the
    // query included: the query may name another resource of the same server.
    const nextResourceHash = await secretIdentityHash(item);
    const nextPinRevision = await pinRevisionOf(item.pinned);
    if (seq !== entry.loadSeq) return entry;
    // Another endpoint is not the server that gave the reason.
    if (entry.endpointHash && entry.endpointHash !== nextEndpointHash) dropSignInReason(entry);
    // Nor is another resource of that server.
    if (entry.signInReasonResource && entry.signInReasonResource !== nextResourceHash) dropSignInReason(entry);
    entry.accountEmail = resolvedEmail ?? '';
    entry.toolModes = allModes[item.id] ?? {};
    entry.endpointHash = nextEndpointHash;
    entry.signInReasonResource = nextResourceHash;
    entry.pinRevision = nextPinRevision;
    entry.destination = destinationOf(item);
    entry.pinned = item.pinned;
    entry.toolPrefs = item.toolPrefs;

    if (!entry.enabled && !connect) {
      // The connector is off: its session is closed and its tools are gone.
      await this.closeEntry(entry);
      if (seq !== entry.loadSeq) return entry;
      // @store-strip-start
      // A program of a local connector stops with the switch.
      if (item.kind === 'local') await this.stopLocal(item.id);
      // @store-strip-end
      entry.changeSeq = (entry.changeSeq ?? 0) + 1;
      entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
      entry.list = [];
      entry.listFingerprint = '';
      entry.approved = false;
      entry.reviewId = '';
      entry.status = 'off';
      entry.listedAt = 0;
      entry.tools = [];
      entry.skipped = [];
      entry.baseSkipped = [];
      return entry;
    }

    const signature = clientSignature(item, entry.endpointHash, entry.authGeneration);
    if (!entry.client || entry.signature !== signature) {
      await this.closeEntry(entry);
      if (seq !== entry.loadSeq) return entry;
      entry.client = this.createClient(item, { authGeneration: entry.authGeneration });
      entry.signature = signature;
      // The reason a server gave belongs to the endpoint and account that
      // were refused: a replacement sign-in starts without it.
      if (authState?.signedIn === true) dropSignInReason(entry);
      // A new client has not listed anything: what the old one listed is not
      // the list of this one.
      entry.changeSeq = (entry.changeSeq ?? 0) + 1;
      entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
      entry.listedAt = 0;
      entry.list = [];
      entry.listFingerprint = '';
      entry.approved = false;
      entry.reviewId = '';
    }
    // The secrets of the connector are read again: a token that was refreshed
    // or signed out since the last time has to be taken out of the results.
    const secrets = await this.secretsFor(item);
    if (seq !== entry.loadSeq) return entry;
    entry.secrets = secrets;

    // A local connector is started by the user, from Settings. The registry
    // never starts a program: a connector whose program does not run offers
    // no tools at all, and the agent is told that it is not running.
    if (item.kind === 'local' && !this.localRuns.has(item.id)) {
      entry.changeSeq = (entry.changeSeq ?? 0) + 1;
      entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
      entry.list = [];
      entry.listFingerprint = '';
      entry.listedAt = 0;
      entry.approved = false;
      entry.reviewId = '';
      entry.status = 'not-started';
      entry.tools = [];
      entry.skipped = [];
      entry.baseSkipped = [];
      this.buildEntryTools(entry);
      return entry;
    }

    const stale = force || !entry.listedAt || (this.now() - entry.listedAt > this.listMaxAgeMs);
    if (stale) {
      const changeSeq = (entry.changeSeq = (entry.changeSeq ?? 0) + 1);
      try {
        const list = await entry.client.listTools();
        if (seq !== entry.loadSeq || entry.changeSeq !== changeSeq) return entry;
        const nextList = Array.isArray(list) ? list : [];
        const nextFingerprint = await fingerprintTools(nextList);
        if (seq !== entry.loadSeq || entry.changeSeq !== changeSeq) return entry;
        if (entry.listFingerprint !== nextFingerprint) entry.reviewId = '';
        entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
        entry.list = nextList;
        entry.listFingerprint = nextFingerprint;
        entry.listedAt = this.now();
        entry.status = 'ready';
        entry.error = '';
        entry.signInReason = '';
      } catch (error) {
        if (seq !== entry.loadSeq || entry.changeSeq !== changeSeq) return entry;
        entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
        entry.list = [];
        entry.listFingerprint = '';
        entry.reviewId = '';
        // A connector that signs in with OAuth and whose sign-in is over
        // asks for a sign-in, not for another try.
        if (error?.code === 'unauthorized' && item.auth?.type === 'oauth') {
          // A retry that is stopped before the server is asked has no reason of
          // its own: the one the server gave first stays until a call works.
          if (error?.reason) entry.signInReason = error.reason;
          entry.status = 'sign-in';
          entry.error = signInError(entry.signInReason);
        } else {
          entry.status = 'error';
          entry.error = String(error?.message ?? 'The connector could not be reached.');
        }
      }
    }

    // The approval is what makes a tool callable: the list the user approved
    // has to be the list the server shows now.
    entry.approved = pinnedMatchesEntry(entry.pinned, entry.listFingerprint, entry.authGeneration);
    if (entry.approved) {
      entry.status = 'ready';
      entry.reviewId = '';
    }
    this.buildEntryTools(entry);
    // The review id covers the hints of the tools that are shown, so it is
    // issued after the tools were built.
    if (!entry.approved && entry.list.length) {
      const reviewSeq = entry.reviewSeq;
      const nextReviewId = await this.issueReviewId(entry);
      if (seq !== entry.loadSeq || entry.reviewSeq !== reviewSeq) {
        return entry;
      }
      entry.status = 'review';
      entry.reviewId = nextReviewId;
    }
    return entry;
  }

  /**
   * The client of a connector, built with the key it has now.
   *
   * A client of a connector that signs in is built for one account: the
   * credential it asks for is refused once another account signed in, so a
   * token of the next account never goes out with the requests of this one.
   */
  createClient(item, { authGeneration = 0 } = {}) {
    const entry = this.entries.get(item.id);
    // @store-strip-start
    // A local connector speaks the same protocol over the native channel of
    // the private host. The channel is opened only after the user asked for
    // the program to start.
    if (item.kind === 'local') {
      const transport = new NativeTransport({
        connector: {
          id: item.id,
          command: item.local?.command ?? '',
          args: item.local?.args ?? [],
          cwd: item.local?.cwd ?? '',
          envNames: item.local?.envNames ?? [],
          env: item.auth?.env ?? {},
        },
        runtime: this.runtime,
        approval: () => readLocalApproval(item.id),
      });
      entry.localTransport = transport;
      return createClient({ transport });
    }
    // @store-strip-end
    // The sign-in of the connector: a connector that signs in with OAuth asks
    // it for the token of every request. The client is built for one account,
    // so the provider it gets answers for that account alone: a token of
    // another account, and a refusal that was meant for another account, are
    // both left alone.
    const boundAuthProvider = this.authProvider && (item.auth?.type ?? 'none') === 'oauth'
      ? {
          ...this.authProvider,
          credential: async (target) => {
            if ((await this.authGenerationOf(target)) !== authGeneration) {
              return { headers: [], secrets: [], signedIn: false, error: 'The sign-in of this connector changed.' };
            }
            return this.authProvider.credential(target, { expectedAuthGeneration: authGeneration });
          },
          invalidate: async (target, options = {}) => {
            const expectedAuthGeneration = Number.isSafeInteger(options.expectedAuthGeneration)
              ? options.expectedAuthGeneration
              : authGeneration;
            if ((await this.authGenerationOf(target)) !== expectedAuthGeneration) return;
            return this.authProvider.invalidate?.(target, {
              ...options,
              expectedAuthGeneration,
            });
          },
        }
      : this.authProvider;
    const client = createClient({
      url: item.remote?.url ?? '',
      auth: item.auth ?? {},
      fetch: this.fetch,
      authProvider: boundAuthProvider,
      connector: item,
      onToolsChanged: ({ tools, reason }) => {
        // The server says its list changed: every tool of this connector is
        // disabled until the user approves the new list. The client and the
        // account it was built for go with the announcement, so one that
        // comes late from a client that was replaced is not heard.
        void this.handleToolsChanged(entry, tools, reason, { client, authGeneration });
      },
    });
    return client;
  }

  /**
   * The secrets of a connector: the key, the header values, the values of
   * the environment variables, the query of the address, and the token of a
   * sign-in. They are taken out of every result and every description.
   */
  async secretsFor(item) {
    const secrets = [...secretsOf(item)];
    if (this.authProvider?.secretsFor) {
      try {
        const extra = await this.authProvider.secretsFor(item);
        if (Array.isArray(extra)) secrets.push(...extra);
      } catch {
        // the secrets of the sign-in are optional; the rest still hold
      }
    }
    return secrets;
  }

  /**
   * The generation of the account a connector signed in with.
   *
   * A sign-in and a sign-out move it on, a refresh in the background does not.
   * What the registry built for one account — its client, and the review of
   * its list — is bound to it, so nothing of one account ever stands for the
   * next one. A connector that does not sign in with a server, and a sign-in
   * that cannot be read, have no account to tell apart: 0.
   */
  async authGenerationOf(item) {
    if ((item?.auth?.type ?? 'none') !== 'oauth' || typeof this.authProvider?.state !== 'function') return 0;
    try {
      const state = await this.authProvider.state(item);
      return Number.isSafeInteger(state?.authGeneration) ? state.authGeneration : 0;
    } catch {
      return 0;
    }
  }

  /**
   * The list of a connector changed under the registry.
   *
   * `client` and `authGeneration` name the client that announced it and the
   * account that client was built for: an announcement that comes late from a
   * client that was replaced, or from the account that is gone, is not heard
   * — it may never take away what the account that is signed in now was
   * given.
   */
  async handleToolsChanged(entry, tools, reason = 'changed', { client = null, authGeneration = null } = {}) {
    if (!entry) return;
    const stale = () => (client !== null && entry.client !== client)
      || (authGeneration !== null && entry.authGeneration !== authGeneration);
    if (stale()) return;
    // The newest discovery or callback update wins without letting a cache-only
    // refresh cancel a pending callback.
    const changeSeq = (entry.changeSeq = (entry.changeSeq ?? 0) + 1);
    if (reason === 'notification') {
      // The server says its list changed, and the client has only its old
      // copy: the tools of this connector are off until the list is fetched
      // again and compared.
      entry.reviewSeq = (entry.reviewSeq ?? 0) + 1;
      entry.approved = false;
      entry.reviewId = '';
      entry.listedAt = 0;
      entry.tools = [];
      this.build();
      void this.refresh({ attached: this.attached, force: true }).catch(() => {});
      return;
    }
    const nextList = Array.isArray(tools) ? tools : [];
    const fingerprint = await fingerprintTools(nextList);
    if (stale() || entry.changeSeq !== changeSeq) return;
    if (fingerprint === entry.listFingerprint) return;
    const reviewSeq = (entry.reviewSeq = (entry.reviewSeq ?? 0) + 1);
    entry.list = nextList;
    entry.listFingerprint = fingerprint;
    entry.listedAt = this.now();
    entry.approved = false;
    entry.reviewId = '';
    entry.status = 'review';
    this.buildEntryTools(entry);
    const nextReviewId = await this.issueReviewId(entry);
    if (stale() || entry.changeSeq !== changeSeq || entry.reviewSeq !== reviewSeq) {
      return;
    }
    entry.reviewId = nextReviewId;
    this.build();
  }

  /**
   * The tools of one connector, as the model and the executor see them.
   *
   * A tool the user did not enable is not in the table, and a tool without a
   * usable name or without a usable schema is left out and reported as
   * skipped.
   */
  buildEntryTools(entry) {
    const tools = [];
    const skipped = [];
    const maxName = Math.max(0, 64 - TOOL_PREFIX.length - String(entry.slug ?? '').length - 2);
    const names = (entry.list ?? []).map((tool) => asText(tool?.name));
    const prefs = prefsForTools(entry.toolPrefs, names, pinReferenceOf(entry.listFingerprint, entry.authGeneration));
    (entry.list ?? []).forEach((raw, index) => {
      const protocolName = asText(raw?.name);
      const modelName = cleanToolName(protocolName, maxName);
      if (!modelName) {
        skipped.push({ name: protocolName, reason: 'unusable-name' });
        return;
      }
      const secrets = entry.secrets ?? [];
      const schema = cleanSchema(scrubSchemaStrings(raw?.inputSchema, secrets));
      if (!schema) {
        skipped.push({ name: modelName, reason: 'unusable-schema' });
        return;
      }
      // The choices of an older list are not the choices of this one: a tool
      // whose list changed is chosen again, and starts as a write. Neither
      // are the choices of another account.
      const pinnedNow = pinnedMatchesEntry(entry.pinned, entry.listFingerprint, entry.authGeneration);
      const choice = prefs[protocolName] ?? (pinnedNow ? entry.pinned?.tools?.[protocolName] : null) ?? null;
      const access = choice?.access === 'read' ? 'read' : 'write';
      const enabled = choice ? choice.enabled === true : false;
      const permission = toolPermissionOf({
        enabled,
        access,
        mode: modeForTool(prefs, entry.toolModes, protocolName),
      });
      tools.push({
        connectorId: entry.id,
        connectorNumber: entry.number,
        protocolName,
        modelName,
        alias: aliasFor(entry.slug, modelName),
        // The text of the server is scrubbed of the secrets of its own
        // connector before the model reads it.
        description: scrubConnectorText(cleanDescription(removeConnectorSecrets(raw?.description, secrets)), secrets),
        parameters: schema.schema,
        simplified: schema.simplified,
        access,
        enabled,
        permission,
        // Whether the user chose anything for this tool. A tool of a list that
        // was never approved has no choice yet: the page shows the default of
        // the worker, which is a tool that is on and that writes.
        chosen: choice !== null,
        // The hint of the server is a suggestion for the page of the
        // connector; it never lowers the kind of the tool by itself.
        hint: raw?.annotations?.readOnlyHint === true,
        number: index + 1,
        eligible: false,
        inTable: false,
      });
    });
    entry.tools = tools;
    entry.baseSkipped = skipped;
  }

  /** Takes every tool away: nothing of a connector is offered until it is read again. */
  clearTools() {
    for (const entry of this.entries.values()) {
      entry.approved = false;
      entry.tools = [];
      entry.baseSkipped = [];
    }
    return this.build();
  }

  /** The table of the tools, in the order the model sees them. */
  build() {
    const order = this.orderedConnectors();
    // Nothing of a connector is registered before the permission gate is in
    // place: a build without it may not put a connector tool in front of the
    // model.
    const connectors = this.gate() === true ? order.map((entry) => ({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      number: entry.number,
      active: entry.enabled,
      approved: entry.approved,
      pinRevision: entry.pinRevision,
      endpointHash: entry.endpointHash,
      destination: entry.destination,
      accountEmail: entry.accountEmail ?? '',
      tools: entry.tools,
      skipped: entry.skipped,
    })) : [];
    this.built = connectors;
    this.bridge.build(connectors, { takenNames: this.takenNames });
    // The tools the bridge left out are reported as skipped, so the page of
    // the connector can say which ones were not offered and why.
    for (const entry of this.entries.values()) {
      // The number of the connector is the one the model sees, so the labels
      // of the frames of a result name the same connector.
      for (const tool of entry.tools) tool.connectorNumber = entry.number;
      const dropped = this.bridge.dropped.filter((one) => one.connectorId === entry.id);
      entry.skipped = [...(entry.baseSkipped ?? []), ...dropped.map((one) => ({ name: one.name, reason: one.reason }))];
    }
    return this.bridge;
  }

  /**
   * The connectors in the order of the model: the ones the user attached for
   * this task first, then the others by their most recent use.
   */
  orderedConnectors() {
    const list = [...this.entries.values()];
    const attached = new Set(this.attached);
    const first = list.filter((entry) => attached.has(entry.id));
    const rest = list
      .filter((entry) => !attached.has(entry.id))
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt);
    const order = [...first, ...rest];
    order.forEach((entry, index) => {
      entry.number = index + 1;
    });
    return order;
  }

  /** The state of the connectors, for the pages that show them. */
  state() {
    return {
      revision: this.revision,
      budget: CONNECTOR_TOOL_BUDGET,
      tools: this.bridge.definitions.length,
      connectors: [...this.entries.values()].map((entry) => ({
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        enabled: entry.enabled,
        status: entry.status,
        error: entry.error,
        number: entry.number,
        approved: entry.approved,
        fingerprint: entry.listFingerprint,
        reviewId: entry.reviewId,
        askEveryCall: entry.askEveryCall,
        // The last error of the program of a local connector. It is kept for
        // the page of the connector and never reaches the model.
        // @store-strip-start
        stderr: scrubConnectorText(entry.localTransport?.stderrText ?? entry.localStderr ?? '', entry.secrets ?? []),
        // Whether the program runs now, and the two hashes the approval is
        // bound to.
        running: this.localRuns.has(entry.id),
        program: entry.localPlan?.program ?? '',
        programHash: entry.localPlan?.programHash ?? '',
        commandHash: entry.localPlan?.commandHash ?? '',
        // @store-strip-end
        tools: entry.tools.map((tool) => ({
          name: tool.modelName,
          // The name the server gave the tool: the approval is written under
          // it, so the page that reviews the list sends the choice back with
          // the name it knows.
          protocolName: tool.protocolName,
          alias: tool.alias,
          description: tool.description,
          access: tool.access,
          enabled: tool.enabled,
          permission: tool.permission,
          chosen: tool.chosen === true,
          eligible: tool.eligible === true,
          inTable: tool.inTable === true,
          hint: tool.hint === true,
        })),
        skipped: entry.skipped,
      })),
    };
  }

  /**
   * What the model sees of the connectors: the tools of the table, the block
   * of the prompt, and the key the model session is bound to.
   *
   * The key covers the ids of the connectors, their names, their pins, the
   * choices of the user for their tools and the email of the account, so a
   * change of any of them builds a new session at the next turn.
   */
  sessionState() {
    const connectors = this.built;
    const key = JSON.stringify([
      connectors.map((connector) => [
        connector.id,
        connector.name,
        connector.pinRevision,
        connector.endpointHash,
        connector.active === true,
        connector.approved === true,
        connector.accountEmail ?? '',
        connector.tools.map((tool) => [tool.alias, tool.access, tool.enabled === true, tool.inTable === true, tool.permission ?? '']),
      ]),
      this.attached,
    ]);
    return {
      key,
      tools: this.bridge.definitions,
      prompt: connectorPromptBlock(connectors, this.attached),
      connectors,
    };
  }

  /** The definitions the model sees: the tools of the budget and the meta-tools. */
  definitions() {
    return this.bridge.definitions;
  }

  /** The names the executor accepts from the model. */
  allowedNames() {
    const names = new Set(this.bridge.tools.filter((tool) => tool.inTable).map((tool) => tool.alias));
    if (this.bridge.hasConnectors) {
      names.add('connector_tools');
      names.add('connector_call');
    }
    return names;
  }

  /** The handler of a name of the connector layer, or nothing. */
  handlerFor(name) {
    return this.bridge.handlerFor(name);
  }

  /**
   * The answer about a tool, for the permission authority.
   *
   * A tool is a read only when it is pinned, when the user marked it "reads
   * only" by hand, when the connector does not ask before every call, and
   * when it is a remote one. The hint of the server is never enough.
   */
  lookup({ action, args, connector, tool, connectorRef } = {}) {
    const entry = this.findEntry(connector, connectorRef);
    if (!entry) return { access: 'write', pinned: false, userMarked: false, askEveryCall: true, permission: 'always-ask' };
    const wanted = asText(connector?.tool) || asText(tool);
    const found = (entry.tools ?? []).find((one) => one.protocolName === wanted || one.modelName === wanted);
    if (!found) return { access: 'write', pinned: false, userMarked: false, askEveryCall: true, permission: 'always-ask' };
    const pinned = entry.approved === true && found.enabled === true;
    const userMarked = found.access === 'read';
    const askEveryCall = entry.askEveryCall === true;
    const remote = entry.kind !== 'local';
    const permission = remote && pinned && !askEveryCall
      ? (found.permission ?? toolPermissionOf({ enabled: found.enabled, access: found.access, mode: entry.toolModes?.[found.protocolName] }))
      : 'always-ask';
    return {
      access: remote && pinned && userMarked && !askEveryCall ? 'read' : 'write',
      pinned,
      userMarked,
      askEveryCall,
      permission,
    };
  }

  /** The connector of a snapshot or of a name the model gave. */
  findEntry(connector, connectorRef) {
    const id = asText(connector?.id);
    if (id && this.entries.has(id)) return this.entries.get(id);
    return this.findEntryByRef(asText(connectorRef));
  }

  /** The connector of an id or of a name. */
  findEntryByRef(ref) {
    const wanted = asText(ref);
    if (!wanted) return null;
    const lower = wanted.toLowerCase();
    for (const entry of this.entries.values()) {
      if (entry.id === wanted) return entry;
    }
    for (const entry of this.entries.values()) {
      if (String(entry.name ?? '').toLowerCase() === lower) return entry;
    }
    return null;
  }

  /**
   * The snapshot of a connector as it is now: its id, its destination, the
   * revision of its pin and the tool of the call.
   *
   * The destination carries no key: only the origin and the path of a web
   * address, and the program of a local one. A connector that was switched
   * off has no snapshot, so a call to it is refused.
   */
  async snapshotFor(connectorId, toolName = '') {
    const { items } = await readConnectors();
    const item = items.find((one) => one.id === connectorId);
    if (!item) return null;
    if (item.enabled !== true) throw new Error('This connector is off.');
    return {
      id: item.id,
      endpointHash: await endpointHash(item),
      pinRevision: await pinRevisionOf(item.pinned),
      tool: asText(toolName),
      name: item.name,
      kind: item.kind,
      destination: destinationOf(item),
    };
  }

  /**
   * The call of one tool of a connector. The connector has to be on, and the
   * result comes back with the secrets of the client that made the call, so
   * a key that was rotated while the call ran is still taken out of it.
   */
  async callTool(connectorId, toolName, args, { signal } = {}) {
    const { items } = await readConnectors();
    const item = items.find((one) => one.id === connectorId);
    if (!item) throw new Error('This connector is gone.');
    if (item.enabled !== true) throw new Error('This connector is off.');
    const entry = this.entries.get(connectorId);
    if (!entry) throw new Error('This connector is gone.');
    if (!entry.client) throw new Error('This connector is not connected.');
    // The client the call was decided for, and the state of the table it was
    // decided on, are taken before anything is awaited: a load that runs
    // meanwhile may replace the client, and the call may never go out with
    // the one that replaced it.
    const client = entry.client;
    const builtTool = (entry.tools ?? []).find((tool) => tool.protocolName === toolName);
    const built = {
      signature: entry.signature,
      pinRevision: entry.pinRevision,
      access: builtTool?.access ?? 'write',
      enabled: builtTool?.enabled === true,
      permission: builtTool?.permission ?? 'blocked',
      askEveryCall: entry.askEveryCall === true,
    };
    // What the call is sent with has to be what the permission was decided on:
    // the destination, the sign-in, the pin, the choice for this tool and the
    // "ask every call" switch are read again now, and a change since the table
    // was built means the call is refused and the next task starts clean.
    const now = await this.liveState(item, toolName);
    if (JSON.stringify(now) !== JSON.stringify(built)
      || entry.client !== client
      || entry.signature !== built.signature
      || entry.pinRevision !== built.pinRevision) {
      throw new Error('This connector changed since the task started, so nothing was called; start the call again.');
    }
    entry.lastUsedAt = this.now();
    // The secrets are read again now: a token that was rotated while the
    // task ran is still taken out of the result.
    const secrets = await this.secretsFor(item);
    // A client that was replaced while the secrets were read is not the
    // client the call was decided for: the call stays here.
    if (entry.client !== client || entry.signature !== built.signature || entry.pinRevision !== built.pinRevision) {
      throw new Error('This connector changed since the task started, so nothing was called; start the call again.');
    }
    // @store-strip-start
    // A program of a local connector runs while it is used. The call keeps it
    // alive for a while longer.
    if (item.kind === 'local') this.touchLocal(item.id);
    // @store-strip-end
    try {
      const result = await client.callTool(toolName, args ?? {}, { signal });
      // The call may have refreshed the token: the secrets are read once more
      // so the new token is taken out of the answer too.
      const after = await this.secretsFor(item);
      return { result, secrets: [...new Set([...secrets, ...after])] };
    } catch (error) {
      // @store-strip-start
      // A task that was stopped while a call was in flight stops the program
      // of a local connector with it.
      if (item.kind === 'local' && error?.code === 'cancelled') await this.stopLocal(item.id);
      // @store-strip-end
      // The text of the error is scrubbed as well: a server may put the key of
      // the connector into the message it refuses a call with.
      const scrubbed = new Error(scrubConnectorText(String(error?.message ?? 'The connector could not be reached.'), secrets));
      if (error?.code) scrubbed.code = error.code;
      if (error?.outcome) scrubbed.outcome = error.outcome;
      throw scrubbed;
    }
  }

  // @store-strip-start
  /**
   * Starts a local connector and lists its tools.
   *
   * The program is looked at first: the host resolves it, hashes it, and
   * says what it found. The card of the user is asked for when there is no
   * approval, or when the command or the program changed since the last
   * one. The program starts only after that, and the agent never comes this
   * way: the agent calls a program that the user started.
   */
  async startLocal(connectorId, { reason = 'test' } = {}) {
    const { revision, items } = await readConnectors();
    const item = items.find((one) => one.id === connectorId);
    if (!item) throw new Error('This connector is gone.');
    if (item.kind !== 'local') throw new Error('This connector is not local.');
    if (item.enabled !== true) throw new Error('This connector is off.');
    // The host looks at the program: it resolves it and hashes it.
    const plan = await inspectLocal({
      command: item.local?.command ?? '',
      args: item.local?.args ?? [],
      cwd: item.local?.cwd ?? '',
      envNames: item.local?.envNames ?? [],
    }, { runtime: this.runtime });
    // The approval of the user. It is asked for when there is none, or when
    // the command or the program changed since the last one.
    const approval = await readLocalApproval(item.id);
    if (!approvalMatches(approval, plan)) {
      const allowed = this.askStart
        ? await this.askStart({
          connectorId: item.id,
          name: item.name,
          program: plan.program,
          args: plan.args,
          cwd: plan.cwd,
          envNames: plan.envNames,
          reason,
        })
        : false;
      if (!allowed) {
        // The card of the user was refused: the program does not start, and
        // the page says so in the words of the user.
        const error = new Error('The start of this local connector was not allowed.');
        error.code = 'not-allowed';
        throw error;
      }
      await writeLocalApproval(item.id, {
        program: plan.program,
        programHash: plan.programHash,
        commandHash: plan.commandHash,
        approvedAt: this.now(),
      });
    }
    // The resolved program is part of the identity of the connector, so it
    // is written down with it. The sign-in of the connector goes with the
    // change: the values of the variables are the user's own, and they are
    // not blanked by a change of the identity.
    if (item.local.program !== plan.program) {
      await updateConnector(item.id, {
        local: { ...item.local, program: plan.program },
        auth: item.auth,
      }, { revision });
    }
    // The client of the connector, and the channel that may be opened now.
    await this.refresh({ attached: this.attached });
    const entry = this.entries.get(item.id);
    if (!entry?.client || !entry.localTransport) throw new Error('This local connector could not be opened.');
    // What the host found is kept for the page: the program it resolved and
    // the two hashes the approval is bound to.
    entry.localPlan = { program: plan.program, programHash: plan.programHash, commandHash: plan.commandHash };
    entry.localTransport.allowStart = true;
    this.localRuns.set(item.id, { id: item.id, transport: entry.localTransport, client: entry.client, timer: null, lastUsedAt: this.now() });
    this.touchLocal(item.id);
    await this.refresh({ attached: this.attached, force: true });
    const started = this.entries.get(item.id);
    if (!started || started.status === 'error' || !started.list.length) {
      const message = started?.error || 'The local connector did not answer.';
      await this.stopLocal(item.id);
      throw new Error(message);
    }
    return this.state();
  }

  /** Stops the program of a local connector and lets go of it. */
  async stopLocal(connectorId) {
    const run = this.localRuns.get(connectorId);
    if (!run) return false;
    this.localRuns.delete(connectorId);
    clearTimeout(run.timer);
    try {
      await run.transport.deleteSession();
    } catch {
      // The program is gone anyway.
    }
    const entry = this.entries.get(connectorId);
    if (entry) {
      // The last output of the program stays for the page: it is what the
      // user reads when the program stopped.
      entry.localStderr = entry.localTransport?.stderrText ?? entry.localStderr ?? '';
      // The client goes with the program: a new start builds a new one.
      await this.closeEntry(entry);
      entry.list = [];
      entry.listFingerprint = '';
      entry.listedAt = 0;
      entry.approved = false;
      entry.status = 'not-started';
      entry.tools = [];
      entry.skipped = [];
      entry.baseSkipped = [];
    }
    this.build();
    return true;
  }

  /**
   * The state of a local connector, as the page shows it.
   *
   * The program, the two hashes and the last output of the program are things
   * the page cannot know by itself: they come from the host and from the
   * approval of the user. A command that changed since the approval needs a
   * new one, and the page says so.
   */
  async localState(connectorId) {
    const { items } = await readConnectors();
    const item = items.find((one) => one.id === connectorId) ?? null;
    if (!item || item.kind !== 'local') return null;
    const entry = this.entries.get(connectorId);
    const approval = await readLocalApproval(connectorId);
    const plan = entry?.localPlan ?? null;
    return {
      id: item.id,
      name: item.name,
      running: this.localRuns.has(connectorId),
      status: entry?.status ?? 'not-started',
      error: entry?.error ?? '',
      toolCount: (entry?.tools ?? []).length,
      program: plan?.program ?? item.local?.program ?? approval?.program ?? '',
      programHash: plan?.programHash ?? approval?.programHash ?? '',
      commandHash: plan?.commandHash ?? approval?.commandHash ?? '',
      needsApproval: !(await approvalCovers(approval, item.local)),
      stderr: scrubConnectorText(entry?.localTransport?.stderrText ?? entry?.localStderr ?? '', entry?.secrets ?? []),
    };
  }

  /** Keeps the program of a local connector alive for a while longer. */
  touchLocal(connectorId) {
    const run = this.localRuns.get(connectorId);
    if (!run) return;
    run.lastUsedAt = this.now();
    clearTimeout(run.timer);
    run.timer = setTimeout(() => { void this.stopLocal(connectorId); }, LOCAL_IDLE_MS);
    // The timer must not keep a test or a tool of the command line alive.
    if (typeof run.timer?.unref === 'function') run.timer.unref();
  }
  // @store-strip-end

  /** The state of a connector as the store has it now, in the shape the table was built in. */
  async liveState(item, toolName) {
    const meta = await this.readMeta();
    const flags = meta.flags ?? {};
    const rawModes = meta.toolModes?.[item.id] ?? {};
    const names = (this.entries.get(item.id)?.list ?? []).map((tool) => asText(tool?.name));
    // The account is read now as well: a call that was decided for one
    // account never goes out with the token of the next one, and the choices
    // that were made for that account are not the choices of this one.
    const authGen = await this.authGenerationOf(item);
    const listFingerprint = this.entries.get(item.id)?.listFingerprint ?? '';
    const prefs = prefsForTools(item.toolPrefs, names, pinReferenceOf(listFingerprint, authGen));
    const pinnedNow = pinnedMatchesEntry(item.pinned, listFingerprint, authGen);
    const choice = prefs[toolName] ?? (pinnedNow ? item.pinned?.tools?.[toolName] : null) ?? null;
    const enabled = choice ? choice.enabled === true : false;
    const access = choice?.access === 'read' ? 'read' : 'write';
    return {
      signature: clientSignature(item, await endpointHash(item), authGen),
      pinRevision: await pinRevisionOf(item.pinned),
      access,
      enabled,
      permission: toolPermissionOf({ enabled, access, mode: modeForTool(prefs, rawModes, toolName) }),
      askEveryCall: flags[item.id] === true,
    };
  }

  /**
   * The approval of the tool list of a connector.
   *
   * The list that is approved is the list the worker holds now, and a review
   * id that the worker gave for that list has to come back with it: a list
   * that changed in the meantime is not approved.
   *
   * The check and the write are one step. The store lock is held while the
   * list, the destination and the review id are checked again, so a list that
   * changed while the panel was reading it can never be approved, and a review
   * id is used once.
   */
  async approveList(connectorId, reviewId = null, choices = null) {
    const entry = this.entries.get(connectorId);
    if (!entry) throw new Error('This connector is gone.');
    // A review id is used once: the same one cannot approve a list twice.
    if (reviewId && entry.usedReviewId === reviewId) {
      throw approvalError('This tool list was already approved.', 'already-approved');
    }
    // A list that is not approved yet needs the review id of the list that was
    // shown. A list that is approved takes a change of the choices only for
    // the same list, which the guard below checks. The id of a list that is
    // gone — another account signed in, and everything of the old one was
    // cleared — is refused as a list that changed, before the list is looked
    // at. An approved list takes no id that is not its own either: a review
    // of the account that is gone comes back late, and it may never change
    // the choices of the account that is signed in now. And an id that is
    // left out is no way around a review that is waiting: the page has to
    // send back the id it was given.
    if (!entry.approved && (!reviewId || reviewId !== entry.reviewId)) {
      throw listChanged('The tool list changed since it was shown; look at it again.');
    }
    if (entry.approved && (reviewId || entry.reviewId) && reviewId !== entry.reviewId) {
      throw listChanged('The tool list changed since it was shown; look at it again.');
    }
    if (!entry.list.length) throw new Error('This connector has no tool list to approve.');
    const shownFingerprint = entry.listFingerprint;
    const shownHash = entry.endpointHash;
    const shownList = entry.list;
    const shownAuthGeneration = entry.authGeneration ?? 0;
    const { revision, items } = await readConnectors();
    const item = items.find((one) => one.id === connectorId);
    if (!item) throw new Error('This connector is gone.');
    const existingMeta = await this.readMeta();
    const currentModes = existingMeta.toolModes?.[connectorId] ?? {};
    const names = entry.list.map((tool) => asText(tool?.name));
    // The choices and the pin are written for the account that was shown, so
    // an approval that beats the reset of another account is never read back
    // as an approval of that account.
    const reference = pinReferenceOf(entry.listFingerprint, shownAuthGeneration);
    const prefs = prefsForTools(item.toolPrefs, names, reference);
    const pinned = {};
    const toolPrefs = {};
    const toolModes = {};
    for (const name of names) {
      const explicitChoice = choiceFor(choices, name);
      const choice = explicitChoice ?? prefs[name] ?? null;
      const perm = normalizeToolPermission(choice?.permission);
      let enabled;
      let access;
      let mode;
      if (perm) {
        enabled = perm !== 'blocked';
        access = perm === 'always-allow' ? 'read' : 'write';
        mode = perm;
      } else {
        enabled = choice ? choice.enabled === true : true;
        access = choice?.access === 'read' ? 'read' : 'write';
        // A choice the page sent carries no mode of its own, and a tool the
        // page never chose takes the mode of the preference of this very
        // list — never one that was kept for another list. A tool of a list
        // that changed therefore starts at "always ask".
        mode = toolPermissionOf({
          enabled,
          access,
          mode: explicitChoice ? '' : modeForTool(prefs, currentModes, name),
        });
      }
      if (name !== '__proto__') {
        pinned[name] = { enabled, access };
        // The mode is written with the preference of this list, so it can
        // never be read back for another one.
        toolPrefs[name] = { enabled, access, reference, ...(mode ? { mode } : {}) };
        toolModes[name] = mode;
      }
    }
    await updateConnector(connectorId, {
      pinned: {
        fingerprint: entry.listFingerprint,
        approvedAt: this.now(),
        ...(shownAuthGeneration > 0 ? { authGeneration: shownAuthGeneration } : {}),
        tools: pinned,
      },
      toolPrefs,
      toolModes,
    }, {
      revision,
      // The check runs while the store lock is held, so what the user saw and
      // what is written are the same thing.
      guard: async (current) => {
        if (entry.listFingerprint !== shownFingerprint || entry.list !== shownList) {
          throw listChanged('The tool list changed since it was shown; look at it again.');
        }
        if (!entry.approved && (!reviewId || entry.reviewId !== reviewId)) {
          throw listChanged('The tool list changed since it was shown; look at it again.');
        }
        if (entry.approved && (reviewId || entry.reviewId) && entry.reviewId !== reviewId) {
          throw listChanged('The tool list changed since it was shown; look at it again.');
        }
        if (reviewId && entry.usedReviewId === reviewId) {
          throw approvalError('This tool list was already approved.', 'already-approved');
        }
        const stored = normalizeConnector(current);
        if (!stored || (await endpointHash(stored)) !== shownHash) {
          throw approvalError('The address changed since it was shown; look at it again.', 'address-changed');
        }
        // The list was shown for one account. Another account of the same
        // server may answer with the very same list, and it was never
        // reviewed.
        if ((await this.authGenerationOf(stored)) !== shownAuthGeneration) {
          throw listChanged('The sign-in changed since it was shown; look at it again.');
        }
      },
    });
    // The list is approved now, so the calls may go on.
    entry.client?.acknowledgeToolsChange?.();
    entry.approved = true;
    entry.reviewId = '';
    entry.usedReviewId = reviewId ?? '';
    entry.status = 'ready';
    entry.toolModes = toolModes;
    await this.refresh({ attached: this.attached });
    return this.state();
  }

  /**
   * The id of the review of a list.
   *
   * It is bound to the connector, its destination, the account that signed
   * in, the fingerprint of the list that is shown, the hints the server gives
   * about its tools and the revision of the store, and it is used once.
   */
  async issueReviewId(entry) {
    const hints = (entry.tools ?? []).map((tool) => `${tool.protocolName}:${tool.hint === true ? 'read' : 'write'}`).join(',');
    const text = [entry.id, entry.endpointHash, String(entry.authGeneration ?? 0), entry.listFingerprint, hints, String(this.revision)].join('|');
    return `rv_${(await hashText(text)).slice(7, 31)}`;
  }

  /**
   * The review of a list that is already approved.
   *
   * The page may change a switch of a tool after the list was approved, and
   * that change is an approval of the same list, so it needs a review id of
   * its own. The id covers the list, the destination and the hints of the
   * tools, like every other one.
   */
  async reviewOf(connectorId) {
    const entry = this.entries.get(connectorId);
    if (!entry) throw new Error('This connector is gone.');
    if (!entry.list.length) throw new Error('This connector has no tool list to review.');
    // The id is issued for what the entry holds now: a load or an account that
    // moves while it is made means the id belongs to a list that is not shown
    // any more, and it may never be put on the entry of another one.
    const expectedSeq = entry.loadSeq;
    const expectedGen = entry.authGeneration;
    const expectedFingerprint = entry.listFingerprint;
    const expectedList = entry.list;
    const issued = await this.issueReviewId(entry);
    if (entry.loadSeq !== expectedSeq
      || entry.authGeneration !== expectedGen
      || entry.listFingerprint !== expectedFingerprint
      || entry.list !== expectedList) {
      if (!entry.list.length) throw new Error('This connector has no tool list to review.');
      if (entry.reviewId) return entry.reviewId;
      throw listChanged('The tool list changed while the review was prepared; look at it again.');
    }
    if (!entry.reviewId) entry.reviewId = issued;
    return entry.reviewId;
  }

  /** Reads raw per-connector metadata (askEveryCall flags, accountEmail, toolModes). */
  async readMeta() {
    const flags = {};
    const emails = {};
    const toolModes = {};
    try {
      const stored = await chrome.storage.local.get(CONNECTORS_KEY);
      const items = stored?.[CONNECTORS_KEY]?.items;
      if (!Array.isArray(items)) return { flags, emails, toolModes };
      for (const item of items) {
        if (!item || typeof item.id !== 'string') continue;
        if (item[ASK_EVERY_CALL] === true) flags[item.id] = true;
        // An email the user typed is kept as it is, an empty one included: an
        // empty one says that the user cleared it, which is not the same as
        // never having typed one.
        if (typeof item.accountEmail === 'string') {
          emails[item.id] = item.accountEmail.trim();
        }
        if (item.toolModes && typeof item.toolModes === 'object' && !Array.isArray(item.toolModes)) {
          const modes = {};
          for (const [toolName, mode] of Object.entries(item.toolModes)) {
            const clean = normalizeToolPermission(mode);
            if (clean && toolName !== '__proto__') modes[toolName] = clean;
          }
          toolModes[item.id] = modes;
        }
      }
    } catch {
      // The store cannot be read here: the connectors then ask every call.
      for (const entry of this.entries.values()) flags[entry.id] = true;
    }
    return { flags, emails, toolModes };
  }

  /** The switch that makes a connector ask before every call. */
  async readFlags() {
    const meta = await this.readMeta();
    return meta.flags;
  }

  /** Closes the client of a connector and lets go of it. */
  async closeEntry(entry) {
    const client = entry.client;
    entry.client = null;
    entry.signature = '';
    // @store-strip-start
    // The program of a local connector goes with its channel.
    if (entry.localTransport) {
      const run = this.localRuns.get(entry.id);
      if (run) {
        this.localRuns.delete(entry.id);
        clearTimeout(run.timer);
      }
      entry.localTransport = null;
    }
    // @store-strip-end
    if (!client) return;
    try {
      await client.close();
    } catch {
      // The server may be gone; the client is closed here either way.
    }
  }

  /**
   * Closes the client of a connector and keeps the list it showed.
   *
   * A connector that is off does not hold a session open: the list the page
   * showed stays, so the user can still review it.
   */
  async closeClient(connectorId) {
    const entry = this.entries.get(connectorId);
    if (!entry) return;
    await this.closeEntry(entry);
  }

  /** Closes every client of the registry. */
  async close() {
    for (const entry of [...this.entries.values()]) {
      await this.closeEntry(entry);
    }
    // @store-strip-start
    for (const id of [...this.localRuns.keys()]) {
      await this.stopLocal(id);
    }
    // @store-strip-end
  }
}

/**
 * A failure the page can translate: the code names the problem, the text is
 * the worker's own words.
 */
function approvalError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The list of the tools changed while the user was looking at it. */
function listChanged(message) {
  return approvalError(message, 'list-changed');
}

/**
 * The list a preference belongs to: the fingerprint of the list, and the
 * account it was chosen for. A connector that signs in with nothing has no
 * account, and its reference is the fingerprint alone.
 */
function pinReferenceOf(fingerprint, authGeneration = 0) {
  if (!fingerprint) return '';
  return Number.isSafeInteger(authGeneration) && authGeneration > 0
    ? `${fingerprint}@auth:${authGeneration}`
    : fingerprint;
}

/**
 * True when the pin is an approval of this very list, for this very account.
 * A pin that was made for another account is no approval here, whatever the
 * server answers: the list may be the same one.
 */
function pinnedMatchesEntry(pinned, listFingerprint, authGeneration = 0) {
  if (!listFingerprint || pinned?.fingerprint !== listFingerprint) return false;
  const expectedGen = Number.isSafeInteger(authGeneration) && authGeneration > 0 ? authGeneration : 0;
  const pinnedGen = Number.isSafeInteger(pinned?.authGeneration) && pinned.authGeneration > 0 ? pinned.authGeneration : 0;
  return expectedGen === pinnedGen;
}

/**
 * The choice of the user for one tool, as it came back from the page.
 *
 * The page knows a tool by the name the model sees, and the approval is
 * written under the name the server gave it, so both are looked at. A name
 * that cannot be a key of a plain map is refused.
 */
function choiceFor(choices, name) {
  if (!choices || typeof choices !== 'object') return null;
  // The page keys its choices by the name the server knows, only.
  for (const key of [name]) {
    if (typeof key !== 'string' || key === '__proto__') continue;
    const choice = Object.hasOwn(choices, key) ? choices[key] : null;
    if (choice && typeof choice === 'object') return choice;
  }
  return null;
}

/** The registry of the connectors of the worker. */
export function createConnectorRegistry(options = {}) {
  return new ConnectorRegistry(options);
}

/**
 * What makes a client of a connector different from the one before it: the
 * destination, the sign-in and the account that signed in. A new one of any
 * of them needs a new client.
 */
function clientSignature(item, endpointHash, authGeneration = 0) {
  const auth = item.auth ?? {};
  return [
    endpointHash,
    // The whole address, query included: a key or a resource in the query is
    // part of what the client talks to.
    String(item.remote?.url ?? ''),
    String(auth.type ?? 'none'),
    String(auth.token ?? ''),
    JSON.stringify(auth.headers ?? {}),
    JSON.stringify(auth.env ?? {}),
    // The account of a sign-in: a token of another account is another
    // credential, and it never goes out with the client of this one.
    (auth.type ?? 'none') === 'oauth' ? String(authGeneration) : '',
  ].join('|');
}

/**
 * The destination of a connector as a card may show it: the origin and the
 * path of a web address, never its query or its fragment, and the program of
 * a local one, never its arguments. An address the user called a secret shows
 * its origin only.
 */
export function destinationOf(item) {
  if (item?.kind === 'local') {
    // The store build has no local connector, so it shows no program.
    return [
      // @store-strip-start
      String(item.local?.command ?? ''),
      // @store-strip-end
      '',
    ][0];
  }
  const url = item?.remote?.url ? safeUrl(item.remote.url) : null;
  if (!url) return '';
  if (item?.remote?.secretAddress === true) return url.origin;
  return `${url.origin}${url.pathname}`;
}

/** The secrets of a connector: the key, the headers and the query. */
export function secretsOf(item) {
  const secrets = [];
  const auth = item?.auth ?? {};
  if (typeof auth.token === 'string' && auth.token.trim()) secrets.push(auth.token.trim());
  for (const value of Object.values(auth.headers ?? {})) {
    if (typeof value !== 'string' || !value) continue;
    secrets.push(value);
    // The value as fetch sends it: a server that quotes what it received
    // quotes it without the spaces and tabs around it.
    const sent = sentHeaderValue(value);
    if (sent) secrets.push(sent);
  }
  for (const value of Object.values(auth.env ?? {})) {
    if (typeof value === 'string' && value) secrets.push(value);
  }
  try {
    const url = new URL(String(item?.remote?.url ?? ''));
    for (const value of url.searchParams.values()) {
      if (value) secrets.push(value);
    }
    // The same values as they travel, still encoded.
    secrets.push(...encodedQueryValues(url.search));
  } catch {
    // an address that cannot be read has no query to take out
  }
  return secrets;
}

/** A web address as a URL, or nothing when it cannot be read. */
function safeUrl(raw) {
  try {
    return new URL(String(raw));
  } catch {
    return null;
  }
}
