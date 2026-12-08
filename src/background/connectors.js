// The connectors of the worker: the list the Settings page shows, the changes
// it makes, and the tests it runs.
//
// The worker owns everything that matters: the keys, the connections and the
// approvals. The panel edits the configuration and shows what the worker
// answers, and it never holds a key — a stored key is never sent back, only
// the fact that there is one.
//
// The registry that lives here is the one of the worker: it holds the clients
// of the connectors and their tool lists, so the page can test a connection
// and review the list of the tools. A task has a registry of its own (see
// background/session-runner.js); this one never gives a tool to the model.

import {
  CONNECTOR_AUTH_PREFIX,
  ConnectorStoreError,
  addConnector,
  readConnectors,
  removeConnector,
  setConnectorEnabled,
  updateConnector,
} from '../connectors/store.js';
import { sharedAuthProvider } from '../connectors/auth.js';
import { createConnectorRegistry } from '../connectors/registry.js';
import { validateConnectorUrl, addressNeedsConfirmation } from '../connectors/http-transport.js';
import { freeName, parseImport } from '../connectors/import.js';
import { nameKey, normalizeConnector, secretIdentityHash } from '../connectors/model.js';
import { findRemotePresetByUrl } from '../connectors/remote-presets.js';

/** The sign-in methods a connector can use. */
const AUTH_TYPES = new Set(['none', 'bearer', 'headers', 'oauth']);

/** The headers a request may not carry. */
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'cookie', 'connection', 'transfer-encoding']);

/**
 * The service of the connectors.
 *
 * It is built with `createConnectorService`; a test can hand it a registry of
 * its own and a sign-in of its own.
 */
export function createConnectorService({ registry: given = null, authProvider = null } = {}) {
  // The sign-in of the connectors: the worker owns the tokens, and the panel
  // never holds one.
  const auth = authProvider ?? sharedAuthProvider();
  // A registry that is made here has to know that sign-in as well. Without it
  // a connector that signs in with OAuth is refused before a request leaves
  // the browser, so the page says that the connector has to be signed in
  // again and shows no tool at all.
  const registry = given ?? createConnectorRegistry({ authProvider: auth });
  const ONBOARDING_LEASE_MS = 10 * 60_000;
  const onboardingLeases = new Map();
  const inFlightSignIns = new Map();
  const pendingDraftRemovals = new Set();

  function isSigningIn(id) {
    return (inFlightSignIns.get(id) ?? 0) > 0;
  }

  function beginSignIn(id) {
    inFlightSignIns.set(id, (inFlightSignIns.get(id) ?? 0) + 1);
  }

  function endSignIn(id) {
    const next = (inFlightSignIns.get(id) ?? 0) - 1;
    if (next > 0) inFlightSignIns.set(id, next);
    else inFlightSignIns.delete(id);
  }

  function hasActiveOnboardingLease(id) {
    if (isSigningIn(id)) return true;
    const lease = onboardingLeases.get(id);
    if (!lease) return false;
    if (lease.expiresAt <= Date.now()) {
      onboardingLeases.delete(id);
      return false;
    }
    return true;
  }

  /**
   * The list of the connectors, as the page shows it.
   *
   * A key is never in it: only the fact that one is stored. The address of a
   * connector the user called a secret shows its origin only, and an address
   * with a query shows the query never, because a query may hold a secret.
   */
  async function list() {
    const { revision, items } = await readConnectors();
    const meta = typeof registry.readMeta === 'function'
      ? await registry.readMeta()
      : { flags: await registry.readFlags(), emails: {}, toolModes: {} };
    const flags = meta.flags ?? {};
    const emails = meta.emails ?? {};
    const state = registry.state();
    const connectors = [];
    for (const item of items) {
      connectors.push(await view(
        item,
        state,
        flags,
        await authStateOf(item),
        Object.hasOwn(emails, item.id),
        emails[item.id] ?? '',
      ));
    }
    return {
      revision,
      connectors,
    };
  }

  /**
   * One connector as the page shows it.
   *
   * The status and the error come from the registry: they are what the last
   * test found. A list that changed since the approval is named as such, so
   * the page can ask for a new review.
   *
   * The email of the account is the one the user typed when there is one — an
   * empty one says that the user cleared it — and the one of the sign-in
   * otherwise.
   *
   * The page is also given the hash of the whole destination, query included,
   * and the fingerprint of the list the server shows now. Neither holds a
   * secret — the hash is one way, and the fingerprint is taken over the tools
   * — and together they let the page tell that the list it is showing is the
   * list it was shown.
   */
  async function view(item, state, flags, auth = null, hasExplicitEmail = false, rawEmail = '') {
    const entry = (state?.connectors ?? []).find((one) => one.id === item.id) ?? null;
    const pinned = typeof item.pinned?.fingerprint === 'string' && item.pinned.fingerprint !== '';
    const fingerprint = entry?.fingerprint ?? '';
    const accountEmail = String(hasExplicitEmail ? rawEmail : (auth?.email || '')).trim();
    return {
      id: item.id,
      name: item.name,
      kind: item.kind,
      enabled: item.enabled === true,
      address: addressOf(item),
      addressSecret: item.remote?.secretAddress === true,
      accountEmail,
      // The entry of the catalog this connector is, or '' when it is not one
      // of them: an address that carries a query is never the address of a
      // catalog entry.
      presetId: presetIdOf(item),
      onboardingDraft: item.onboardingDraft === true,
      onboardingActive: item.onboardingDraft === true && hasActiveOnboardingLease(item.id),
      authType: item.auth?.type ?? 'none',
      // The fact that a key is stored, never the key itself.
      hasKey: hasKeyOf(item),
      hasHeaders: Object.keys(item.auth?.headers ?? {}).length > 0,
      pinned,
      approved: entry?.approved === true,
      // The list the server shows now is not the list that was approved.
      toolsChanged: Boolean(pinned && fingerprint && fingerprint !== item.pinned.fingerprint),
      status: entry?.status ?? (item.enabled ? 'idle' : 'off'),
      error: entry?.error ?? '',
      toolCount: (entry?.tools ?? []).length,
      askEveryCall: flags?.[item.id] === true,
      // The id of the review of the list of the tools: it is used once, and
      // the approval has to come back with it.
      reviewId: entry?.reviewId ?? '',
      // The fingerprint of the list the server shows now, and the hash of the
      // whole destination: an address whose query changed on the same path is
      // another destination, and the page may not keep the choices it made
      // for the old one.
      listFingerprint: fingerprint,
      destinationHash: await secretIdentityHash(item),
      // The state of the sign-in: what the page shows. Never a token.
      auth: auth ?? emptyAuthState(),
      // @store-strip-start
      // A local connector: the program the user chose, and the names of the
      // variables it gets. The values of those variables are secrets and
      // never come back to the page.
      local: item.kind === 'local' ? localView(item) : null,
      // @store-strip-end
    };
  }

  // @store-strip-start
  /**
   * The program of a local connector, as the page shows it.
   *
   * The values of the variables are not in it: the page only needs to know
   * that there are some, so it can offer to replace them.
   */
  function localView(item) {
    return {
      command: String(item?.local?.command ?? ''),
      args: [...(item?.local?.args ?? [])],
      cwd: String(item?.local?.cwd ?? ''),
      envNames: [...(item?.local?.envNames ?? [])],
      hasEnv: Object.keys(item?.auth?.env ?? {}).length > 0,
    };
  }
  // @store-strip-end

  /**
   * The state of the sign-in of a connector, as the page shows it.
   *
   * The token is not in it, and not the refresh token: the page says that
   * there is a sign-in, and nothing more. The issuer is shown as its host,
   * so the page never holds a whole address of the sign-in server.
   */
  async function authStateOf(item) {
    try {
      const state = await auth.state(item);
      return {
        method: String(state?.method ?? 'none'),
        signedIn: state?.signedIn === true,
        needsSignIn: state?.needsSignIn === true,
        // A sign-in that was ended asks to be made again.
        signedOut: state?.signedOut === true,
        issuerHost: hostOf(state?.issuer),
        clientId: String(state?.clientId ?? ''),
        expiresAt: Number.isFinite(state?.expiresAt) ? state.expiresAt : 0,
        email: typeof state?.email === 'string' ? state.email : '',
      };
    } catch {
      // A sign-in that cannot be read is a sign-in the page says nothing
      // about: the page still works, and the user may sign in again.
      return emptyAuthState();
    }
  }

  /**
   * Adds a connector from the add dialog.
   *
   * The name has to be free, the address has to be a web address, and the key
   * goes into the key field and never into the address.
   */
  async function add(draft) {
    const name = String(draft?.name ?? '').trim();
    if (!name) throw new Error('A connector needs a name.');
    // @store-strip-start
    // A local connector is a program of the computer of the user. It is
    // saved off and with no approval: the program starts only from the page
    // of the connector, behind the card of the user.
    if (draft?.kind === 'local') {
      const local = localOf(draft);
      const { item } = await addConnector({
        name,
        kind: 'local',
        local: {
          preset: String(draft?.local?.preset ?? ''),
          command: local.command,
          args: local.args,
          cwd: local.cwd,
          envNames: local.envNames,
        },
        // The values of the variables are stored with the keys of the
        // connector: they are secrets of the program, not of the page.
        auth: { type: 'none', token: '', headers: {}, env: local.env },
      });
      const answer = await list();
      return { ...answer, id: item.id };
    }
    // @store-strip-end
    const url = String(draft?.address ?? '').trim();
    if (!url) throw new Error('A connector needs an address.');
    // The rules of the address are the ones of the client: https, or http on
    // the computer itself, and never a name and a password.
    validateConnectorUrl(url);
    // An address that is not protected, or that points into a network of the
    // user's own, is used only when the user says so.
    if (addressNeedsConfirmation(url) && draft?.confirmed !== true) {
      const error = new Error('This address needs your confirmation.');
      error.code = 'confirm-address';
      throw error;
    }
    const accountEmail = String(draft?.accountEmail ?? '').replace(/[\r\n\u0000\u0008]/g, ' ').trim().slice(0, 160);
    const { item } = await addConnector({
      name,
      kind: 'remote',
      remote: { url, secretAddress: draft?.secretAddress === true },
      auth: authOf(draft),
      accountEmail,
      ...(draft?.onboardingDraft === true ? { onboardingDraft: true } : {}),
    });
    let onboardingLease = '';
    if (draft?.onboardingDraft === true) {
      onboardingLease = crypto.randomUUID();
      onboardingLeases.set(item.id, {
        lease: onboardingLease,
        expiresAt: Date.now() + ONBOARDING_LEASE_MS,
      });
    }
    const answer = await list();
    return onboardingLease ? { ...answer, id: item.id, onboardingLease } : { ...answer, id: item.id };
  }

  /**
   * Changes one connector.
   *
   * The switch and the "ask before every call" choice are one change each and
   * they are written at once, with the revision the page read: a page that
   * holds an old revision is refused, so it never undoes what another panel
   * changed in the meantime.
   */
  async function update(id, patch = {}) {
    const wanted = connectorId(id);
    if (patch.disconnect === true) {
      const { items } = await readConnectors();
      const item = items.find((one) => one.id === wanted);
      if (!item) throw new Error('This connector is gone.');
      const oauth = (item.auth?.type ?? 'none') === 'oauth';
      if (oauth) {
        // A sign-in that is gone is not the sign-in the approval was given
        // to: the next sign-in may be another account of the same server, and
        // it may answer with the very same list. The approval, the modes and
        // the preferences of the tools go with the sign-in, so that account
        // is reviewed from the start.
        await updateConnector(wanted, {
          enabled: false,
          pinned: {},
          toolModes: {},
          toolPrefs: {},
          // An email the user typed belonged to the account that is gone:
          // the next account shows its own.
          accountEmail: undefined,
        }, { revision: patch.revision });
      } else {
        // A connector that signs in with nothing keeps what the user chose:
        // disconnecting it is only switching it off.
        await setConnectorEnabled(wanted, false, { revision: patch.revision });
      }
      // The connector is off, so the registry lets go of what it held: no
      // session stays open for a connector the user disconnected. A
      // registry that cannot let go must never keep the credential of the
      // user: the sign-out goes through all the same, and the failure is
      // reported afterwards. Reading the connector again and closing its
      // client are two steps of their own: a read that fails may never leave
      // a session open behind it.
      let cleanupError = null;
      try {
        await registry.refreshOne(wanted, { force: false, connect: false });
      } catch (err) {
        cleanupError = err;
      }
      try {
        await registry.closeClient(wanted);
      } catch (err) {
        if (!cleanupError) cleanupError = err;
      }
      if (oauth) {
        await auth.signOut(item);
      }
      if (cleanupError) throw cleanupError;
      return list();
    }
    if (patch.enabled !== undefined) {
      await setConnectorEnabled(wanted, patch.enabled === true, { revision: patch.revision });
      if (patch.enabled === true) onboardingLeases.delete(wanted);
      // A connector that was switched on is connected right away, so the page
      // shows what it answers and which tools it has. One that was switched
      // off is let go: no session stays open for it.
      await registry.refreshOne(wanted, { force: false, connect: patch.enabled === true });
      return list();
    }
    if (patch.askEveryCall !== undefined) {
      await updateConnector(wanted, { askEveryCall: patch.askEveryCall === true }, { revision: patch.revision });
      return list();
    }
    const { items } = await readConnectors();
    const item = items.find((one) => one.id === wanted);
    if (!item) throw new Error('This connector is gone.');
    // @store-strip-start
    // A local connector is changed with its program: the command, the
    // arguments, the directory and the names of the variables. A command that
    // changed is a new program, so the approval of the old one is gone.
    if (patch.local !== undefined) {
      if (item.kind !== 'local') throw new Error('This connector is not local.');
      const local = localOf(patch, item.auth?.env ?? {});
      const env = {};
      for (const name of local.envNames) {
        // A value the user gave wins; the value that was stored stays for a
        // name that is still there.
        env[name] = local.env[name] ?? item.auth?.env?.[name] ?? '';
      }
      await updateConnector(wanted, {
        local: {
          ...(item.local ?? {}),
          command: local.command,
          args: local.args,
          cwd: local.cwd,
          envNames: local.envNames,
          // The program the host resolved belongs to the old command: it is
          // looked for again at the next start.
          program: '',
        },
        auth: { ...(item.auth ?? {}), type: 'none', token: '', headers: {}, env },
      }, { revision: patch.revision });
      return list();
    }
    // @store-strip-end
    const next = {};
    if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim();
    if (patch.accountEmail !== undefined) {
      next.accountEmail = String(patch.accountEmail ?? '').replace(/[\r\n\u0000\u0008]/g, ' ').trim().slice(0, 160);
    }
    if (typeof patch.address === 'string' && patch.address.trim()) {
      const url = patch.address.trim();
      validateConnectorUrl(url);
      if (addressNeedsConfirmation(url) && patch.confirmed !== true) {
        const error = new Error('This address needs your confirmation.');
        error.code = 'confirm-address';
        throw error;
      }
      next.remote = { url, secretAddress: patch.secretAddress === true };
    }
    const nextAuth = authAfter(item, patch);
    if (nextAuth) next.auth = nextAuth;
    if (!Object.keys(next).length) return list();
    if (item.onboardingDraft === true) next.onboardingDraft = false;
    if (next.auth || next.remote) {
      // A new destination or a new sign-in is a new server to the user: the
      // approval of the old tool list does not carry over, and the sign-in
      // that belonged to it is gone. The modes and the preferences of the
      // tools were chosen for the tools of the old one, so they go as well —
      // a new key on the same address must not bring back a tool that ran
      // without a card.
      next.pinned = {};
      next.toolModes = {};
      next.toolPrefs = {};
    }
    await updateConnector(wanted, next, { revision: patch.revision });
    if (item.onboardingDraft === true) onboardingLeases.delete(wanted);
    // The old sign-in goes only once the change was really written: a page
    // with a stale revision is refused and loses nothing.
    if (next.auth || next.remote) await dropSignIn(wanted);
    return list();
  }

  /**
   * The preview of an import.
   *
   * The file is read here, in the worker, so the page never holds a
   * credential of it. The page shows the entries and their problems, and it
   * sends back the ones the user chose.
   */
  async function importPreview(text) {
    const parsed = parseImport(text);
    return { entries: parsed.entries, refused: parsed.refused };
  }

  /**
   * Saves the entries of an import the user chose.
   *
   * Every entry goes through the store, so it is inactive, un-pinned, and it
   * has a name no other connector has. An entry the store refuses is reported
   * and the rest of the file is saved.
   */
  async function importCommit(text, keys) {
    const parsed = parseImport(text);
    // Only whole numbers count: a null or a blank is not the first entry.
  const wanted = new Set((Array.isArray(keys) ? keys : []).filter((key) => Number.isInteger(key) && key >= 0));
    const { items } = await readConnectors();
    const taken = new Set(items.map((item) => nameKey(item.name)));
    const imported = [];
    for (let index = 0; index < parsed.entries.length; index += 1) {
      if (!wanted.has(index)) continue;
      const draft = parsed.connectors.get(index);
      if (!draft) continue;
      imported.push(await saveImported(draft, taken));
    }
    return { ...(await list()), imported };
  }

  /**
   * One entry of an import, saved through the store.
   *
   * The name has to be free. Another panel may have taken it in the
   * meantime, so a name the store refuses is tried again with the next one.
   */
  async function saveImported(draft, taken) {
    for (let tries = 0; tries < 5; tries += 1) {
      const name = freeName(draft.name, taken);
      try {
        const { item } = await addConnector({ ...draft, name });
        taken.add(nameKey(item.name));
        return { name: item.name, kind: item.kind, saved: true };
      } catch (error) {
        if (error?.code !== 'duplicate-name') {
          return { name, kind: draft.kind, saved: false, problem: error?.code ?? 'error' };
        }
        // Another panel took the name: the list is read again, and the next
        // free name is tried.
        const { items: now } = await readConnectors();
        for (const item of now) taken.add(nameKey(item.name));
      }
    }
    return { name: draft.name, kind: draft.kind, saved: false, problem: 'duplicate-name' };
  }

  /** Removes a connector, and the sign-in that belonged to it. */
  async function remove(id, revision, { onlyOnboardingDraft = false, onboardingLease = '' } = {}) {
    const wanted = connectorId(id);
    if (onlyOnboardingDraft) {
      if (isSigningIn(wanted) || pendingDraftRemovals.has(wanted)) {
        throw new ConnectorStoreError('This connector is signing in right now.', { code: 'not-draft' });
      }
      pendingDraftRemovals.add(wanted);
    }
    const guard = onlyOnboardingDraft
      ? async (raw) => {
        if (isSigningIn(wanted)) {
          throw new ConnectorStoreError('This connector is signing in right now.', { code: 'not-draft' });
        }
        const lease = onboardingLeases.get(wanted);
        if (lease && lease.expiresAt > Date.now() && (!onboardingLease || lease.lease !== onboardingLease)) {
          throw new ConnectorStoreError('Another panel is setting up this connector.', { code: 'not-draft' });
        }
        const current = normalizeConnector(raw);
        if (!current || current.onboardingDraft !== true || current.enabled === true || Boolean(current.pinned?.fingerprint) || Boolean(current.accountEmail)) {
          throw new ConnectorStoreError('This connector is no longer an onboarding draft.', { code: 'not-draft' });
        }
        let liveAuth = null;
        try {
          liveAuth = await auth.state(current);
        } catch {
          throw new ConnectorStoreError('The sign-in state of this connector could not be verified.', { code: 'not-draft' });
        }
        if (!liveAuth || liveAuth.signedIn === true || liveAuth.signedOut === true) {
          throw new ConnectorStoreError('This connector already has a sign-in.', { code: 'not-draft' });
        }
      }
      : async (raw) => {
        // A draft that is being set up is not removed by a plain request: the
        // sign-in would finish on a connector that is gone. The panel that
        // owns the setup removes it through the draft path, with its lease.
        const current = normalizeConnector(raw);
        if (current?.onboardingDraft !== true) return;
        if (hasActiveOnboardingLease(wanted)) {
          throw new ConnectorStoreError('This connector is being set up right now.', { code: 'being-set-up' });
        }
      };
    try {
      await removeConnector(wanted, { revision, guard });
    } finally {
      if (onlyOnboardingDraft) pendingDraftRemovals.delete(wanted);
    }
    onboardingLeases.delete(wanted);
    await dropSignIn(wanted);
    return list();
  }

  /**
   * Signs a connector in with its server.
   *
   * The flow is the one of the MCP authorization specification, and it is
   * started by the user: this is called from the click of the page, never on
   * its own. The client id is the one the user typed, and it is not a secret:
   * it names the client of the extension to the sign-in server.
   */
  async function signIn(id, { clientId = '', onboardingLease = '' } = {}) {
    const wanted = connectorId(id);
    if (pendingDraftRemovals.has(wanted)) {
      throw new ConnectorStoreError('This connector is gone.', { code: 'not-found' });
    }
    beginSignIn(wanted);
    try {
      const item = await connectorOf(wanted);
      if (item.onboardingDraft === true) {
        const lease = onboardingLeases.get(wanted);
        if (lease && lease.expiresAt > Date.now() && (!onboardingLease || lease.lease !== onboardingLease)) {
          const error = new Error('Another panel is setting up this connector.');
          error.code = 'sign-in-running';
          throw error;
        }
      }
      if ((item.auth?.type ?? 'none') !== 'oauth') {
        const error = new Error('This connector does not sign in with a server.');
        error.code = 'not-oauth';
        throw error;
      }
      // The client id goes into the address of the sign-in, so it is bounded.
      const client = String(clientId ?? '').trim();
      if (client.length > 200) {
        const error = new Error('This client id is too long.');
        error.code = 'client-id-too-long';
        throw error;
      }
      // An authorization that replaces another one may be another account of
      // the same server, and it may answer with the very same list: the
      // approval, the modes and the preferences of the tools of the account
      // that was signed in before never carry over to it, and neither does an
      // email the user typed for that account. An email typed before the very
      // first sign-in stays: there was no account to replace.
      const priorAuth = await auth.state(item).catch(() => null);
      const replacingAccount = Boolean(priorAuth?.signedIn || priorAuth?.signedOut || item.pinned?.fingerprint);
      // The email the user typed for the account that is signed in now: it goes
      // with that account, unless the user typed another one in the meantime.
      const priorEmail = item.accountEmail;
      // Nothing of the old account is touched while the sign-in runs: a flow
      // that is cancelled, or that fails at the discovery, at the question of
      // the user or at the exchange of the code, leaves the account that is
      // signed in now exactly as it was. The reset is handed to the sign-in,
      // which runs it once the record of the new account is stored: a result
      // that lost to another account is refused before anything is cleared.
      // Until then nothing of the old account may be used for the new one — the
      // registry binds its client, its review and its pin to the generation of
      // the account they were made for.
      let resetRan = false;
      let committedRecord = null;
      const reset = async (committed = null) => {
        resetRan = true;
        committedRecord = committed;
        // What is cleared is what belonged to the account that was signed in
        // before, and only what the account this sign-in stored was not given
        // in the meantime: an approval, a mode, a preference or an email that
        // was written for the committed account after its record was stored
        // stays, and so does everything of an account that came first.
        const committedAccountGen = Number.isSafeInteger(committed?.accountGeneration) && committed.accountGeneration > 0
          ? committed.accountGeneration
          : null;
        const buildPatch = (currentItem) => {
          const ownedByCommitted = committedAccountGen !== null && currentItem?.pinned?.authGeneration === committedAccountGen;
          const patch = ownedByCommitted ? {} : { pinned: {}, toolModes: {}, toolPrefs: {} };
          if (currentItem?.onboardingDraft === true) patch.onboardingDraft = false;
          // The email of the previous account goes independently of who owns
          // the tool approval, unless the user already typed another one.
          if (replacingAccount && Object.hasOwn(currentItem ?? {}, 'accountEmail') && currentItem.accountEmail === priorEmail) {
            patch.accountEmail = undefined;
          }
          return patch;
        };
        const guard = async (current, resolvedPatch) => {
          if (committedAccountGen !== null && typeof auth.state === 'function') {
            const live = await auth.state(item);
            if (Number.isSafeInteger(live?.authGeneration) && live.authGeneration !== committedAccountGen) {
              const error = new Error('The sign-in changed while it was being updated.');
              error.code = 'generation-changed';
              throw error;
            }
          }
          // The connector moved on after it was read: what is about to be
          // cleared may be what the committed account was given in the
          // meantime, so the patch is built again from what is stored now.
          const nowOwned = committedAccountGen !== null && current?.pinned?.authGeneration === committedAccountGen;
          const emailMoved = Object.hasOwn(resolvedPatch, 'accountEmail') && current?.accountEmail !== priorEmail;
          if ((nowOwned && Object.hasOwn(resolvedPatch, 'pinned')) || emailMoved) {
            const conflict = new Error('The connector changed before it could be reset.');
            conflict.code = 'conflict';
            throw conflict;
          }
        };
        await resetConnectorState(wanted, buildPatch, { guard });
      };
      let result;
      try {
        result = await auth.signIn(item, { clientId: client, beforeCommit: reset });
      } catch (err) {
        // The reset ran and failed, so the token this sign-in stored is there
        // without the state of its account: it goes again. It goes by the
        // account it stored and not by the record: a refresh of that account in
        // the background moves the record on without moving the account, and
        // the rollback has to reach it all the same. An account that came first
        // is never touched.
        if (resetRan && err?.code !== 'generation-changed') {
          const scope = Number.isSafeInteger(committedRecord?.accountGeneration) && committedRecord.accountGeneration > 0
            ? { expectedAccountGeneration: committedRecord.accountGeneration }
            : {};
          await auth.signOut(item, scope).catch(() => {});
        }
        throw err;
      }
      // A sign-in that does not run the hook — an older provider, a test double
      // — gets the reset here, now that the new account is there. A token that
      // stays usable without the state of the connector is never left behind:
      // when the reset fails, the sign-in goes again.
      if (!resetRan) {
        try {
          await reset({ accountGeneration: result?.authGeneration });
        } catch (err) {
          if (err?.code !== 'generation-changed') {
            const scope = Number.isSafeInteger(result?.authGeneration) && result.authGeneration > 0
              ? { expectedAccountGeneration: result.authGeneration }
              : {};
            await auth.signOut(item, scope).catch(() => {});
          }
          throw err;
        }
      }
      onboardingLeases.delete(wanted);
      return { ...(await withConnector(wanted)), signIn: result };
    } finally {
      endSignIn(wanted);
    }
  }

  /**
   * Signs a connector out: the token goes, and the page says so.
   *
   * The sign-in that is gone is not the sign-in the approval was given
   * to: the next sign-in may be another account of the same server, and it
   * may answer with the very same list. The approval, the modes and the
   * preferences of the tools go with the sign-in, and so does an email the
   * user typed for that account — the next account shows its own.
   */
  async function signOut(id) {
    const wanted = connectorId(id);
    const item = await connectorOf(wanted);
    await resetConnectorState(wanted, {
      enabled: false,
      pinned: {},
      toolModes: {},
      toolPrefs: {},
      accountEmail: undefined,
    });
    // The connector is off, so the registry lets go of what it held: no
    // session stays open for a connector that is signed out. A registry
    // that cannot let go must never keep the credential of the user: the
    // sign-out goes through all the same, and the failure is reported
    // afterwards. Reading the connector again and closing its client are two
    // steps of their own: a read that fails may never leave a session open
    // behind it.
    let cleanupError = null;
    try {
      await registry.refreshOne(wanted, { force: false, connect: false });
    } catch (err) {
      cleanupError = err;
    }
    try {
      await registry.closeClient(wanted);
    } catch (err) {
      if (!cleanupError) cleanupError = err;
    }
    await auth.signOut(item);
    if (cleanupError) throw cleanupError;
    return withConnector(wanted);
  }

  /** The connector of the store, or nothing when it is gone. */
  async function connectorOf(id) {
    const { items } = await readConnectors();
    const item = items.find((one) => one.id === id);
    if (!item) throw new Error('This connector is gone.');
    return item;
  }

  /**
   * Writes a change that has to land, whatever another panel wrote in the
   * meantime.
   *
   * The revision is read again before every attempt, so a change another
   * panel made in between is never undone; only a write that lost the race
   * is tried again. `patch` may be a function of the connector as it is
   * stored now, so a caller decides what to clear from what it finds at that
   * moment. `guard` is given the connector and the patch that is about to
   * be written, and it is checked while the lock of the list is held, right
   * before the write: a caller uses it to be sure that what it is about to
   * clear is still what it decided for.
   */
  async function resetConnectorState(id, patch, { guard = null } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { revision, items } = await readConnectors();
      const currentItem = items.find((one) => one.id === id);
      if (!currentItem) throw new Error('This connector is gone.');
      const resolvedPatch = typeof patch === 'function' ? patch(currentItem) : patch;
      try {
        // Nothing to clear: the connector is left as it is, and the guard
        // still has its say about what was found.
        if (Object.keys(resolvedPatch).length === 0) {
          if (typeof guard === 'function') await guard(currentItem, resolvedPatch);
          return { revision, item: currentItem };
        }
        return await updateConnector(id, resolvedPatch, {
          revision,
          ...(typeof guard === 'function' ? { guard: (current) => guard(current, resolvedPatch) } : {}),
        });
      } catch (error) {
        if (error?.code !== 'conflict') throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error('This connector changed too often to be reset.');
  }

  /**
   * Tests a connector: the worker asks the server for its list of the tools.
   *
   * The list is asked for again, so a server that changed its tools since the
   * last test is seen. The test works on a connector that is off as well: the
   * user may want to know that it answers before switching it on.
   */
  async function test(id) {
    const wanted = connectorId(id);
    await registry.refreshOne(wanted, { force: true, connect: true });
    const { items } = await readConnectors();
    // A connector that is off holds no session open: the list it showed stays
    // on the page, but the server sees no client of it.
    if (!items.find((one) => one.id === wanted)?.enabled) await registry.closeClient(wanted);
    return withConnector(wanted);
  }

  /**
   * The review of the list of the tools of a connector.
   *
   * The list comes with a review id that is used once: the page sends it back
   * with the approval, and a list that changed in the meantime is refused.
   */
  async function review(id) {
    const wanted = connectorId(id);
    await registry.refreshOne(wanted, { force: false, connect: true });
    const reviewId = await registry.reviewOf(wanted);
    return { ...(await withConnector(wanted)), reviewId };
  }

  /**
   * The approval of the list of the tools of a connector.
   *
   * The choices are the switches of the tools and the marks the user gave
   * them. The registry writes them together with the fingerprint of the list
   * that was shown.
   */
  async function approve(id, reviewId, choices) {
    const wanted = connectorId(id);
    await registry.approveList(wanted, reviewId ?? null, choices ?? null);
    return withConnector(wanted);
  }

  /** The answer of the page: the list and the connector that was asked about. */
  async function withConnector(id) {
    const answer = await list();
    const connector = answer.connectors.find((one) => one.id === id) ?? null;
    const tools = toolsOf(id);
    return { ...answer, connector: connector ? { ...connector, tools } : null };
  }

  /** The tools of a connector, as the page shows them. */
  function toolsOf(id) {
    const entry = registry.state().connectors.find((one) => one.id === id);
    return (entry?.tools ?? []).map((tool) => ({
      name: tool.name,
      protocolName: tool.protocolName,
      description: tool.description,
      // The hint of the server is a suggestion: it never marks a tool by
      // itself, and the page says so.
      hint: tool.hint === true,
      access: tool.access,
      enabled: tool.enabled,
      permission: tool.permission ?? (tool.enabled ? (tool.access === 'read' ? 'always-allow' : 'always-ask') : 'blocked'),
      // Whether the user chose anything for this tool. A tool of a list that
      // was never approved has no choice yet.
      chosen: tool.chosen === true,
    }));
  }

  /** The id of a connector, or nothing when the page sent another thing. */
  function connectorId(id) {
    const wanted = typeof id === 'string' ? id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(wanted)) throw new Error('This connector is gone.');
    return wanted;
  }

  /**
   * The sign-in of a new connector.
   *
   * A key that is not given is no key: the field of the page is empty when
   * the user typed nothing.
   */
  function authOf(draft) {
    const type = AUTH_TYPES.has(draft?.authType) ? draft.authType : 'none';
    const auth = { type, token: '', headers: {}, env: {} };
    if (type === 'bearer') auth.token = String(draft?.token ?? '').trim();
    if (type === 'headers') auth.headers = headersOf(draft?.headers);
    return auth;
  }

  /**
   * The sign-in of a connector after a change.
   *
   * Nothing is returned when nothing changed: a page that sends an empty
   * field never empties a stored key.
   */
  function authAfter(item, patch) {
    const current = item.auth ?? { type: 'none', token: '', headers: {}, env: {} };
    const auth = { ...current, headers: { ...(current.headers ?? {}) } };
    let changed = false;
    if (typeof patch.authType === 'string' && AUTH_TYPES.has(patch.authType) && patch.authType !== current.type) {
      auth.type = patch.authType;
      auth.token = '';
      auth.headers = {};
      changed = true;
    }
    if (typeof patch.token === 'string' && patch.token.trim()) {
      auth.token = patch.token.trim();
      changed = true;
    }
    if (patch.headers && typeof patch.headers === 'object') {
      const headers = headersOf(patch.headers);
      if (Object.keys(headers).length) {
        auth.headers = headers;
        changed = true;
      }
    }
    return changed ? auth : null;
  }

  /**
   * The headers of a connector, with the names that a request may not carry
   * refused.
   */
  function headersOf(raw) {
    const headers = {};
    if (!raw || typeof raw !== 'object') return headers;
    for (const [name, value] of Object.entries(raw)) {
      const key = String(name ?? '').trim();
      const text = typeof value === 'string' ? value.trim() : '';
      if (!key || !text) continue;
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) throw new Error(`"${key}" is not a header name.`);
      if (FORBIDDEN_HEADERS.has(key.toLowerCase()) || /^(sec|proxy)-/i.test(key)) {
        throw new Error(`The header "${key}" may not be sent.`);
      }
      headers[key] = text;
    }
    return headers;
  }

  /** The sign-in record of a connector, which a change of the sign-in drops. */
  async function dropSignIn(id) {
    try {
      await chrome.storage.local.remove(`${CONNECTOR_AUTH_PREFIX}${id}`);
    } catch {
      // A record that cannot be removed is a record that was never there.
    }
  }

  // @store-strip-start
  /**
   * The program of a local connector, as the user gave it.
   *
   * The command is needed: without it there is no program to start. An
   * argument may not hold a line break, and the name of a variable has to be
   * a name. The values of the variables are secrets: they are stored with the
   * keys of the connector and never come back to the page.
   */
  function localOf(draft, stored = null) {
    const command = String(draft?.local?.command ?? '').trim();
    if (!command) {
      const error = new Error('A local connector needs a command.');
      error.code = 'local-no-command';
      throw error;
    }
    const args = [];
    for (const argument of Array.isArray(draft?.local?.args) ? draft.local.args : []) {
      const text = typeof argument === 'string' ? argument : '';
      if (!text || /[\u0000\r\n]/.test(text)) {
        const error = new Error('An argument of a local connector may not hold a line break.');
        error.code = 'local-bad-argument';
        throw error;
      }
      args.push(text);
    }
    const cwd = String(draft?.local?.cwd ?? '').trim();
    const env = {};
    const envNames = [];
    for (const name of Array.isArray(draft?.local?.envNames) ? draft.local.envNames : []) {
      const text = typeof name === 'string' ? name.trim() : '';
      if (!text) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
        const error = new Error(`"${text}" is not a usable name for an environment variable.`);
        error.code = 'local-bad-env';
        throw error;
      }
      // A variable without a value is not a variable of the program.
      const value = draft?.local?.env?.[text];
      if (typeof value !== 'string' || !value) {
        // A name that already has a stored value stays, with its value: an
        // edit that does not touch the value never drops it.
        if (stored && Object.hasOwn(stored, text)) envNames.push(text);
        continue;
      }
      envNames.push(text);
      env[text] = value;
    }
    return { command, args, cwd, envNames, env };
  }
  // @store-strip-end

  return { list, add, update, remove, test, review, approve, signIn, signOut, importPreview, importCommit, registry };
}

/**
 * The host of an address, without its path and without its scheme.
 *
 * The page shows the host of the sign-in server, so it never holds a whole
 * address of it.
 */
function hostOf(value) {
  try {
    return new URL(String(value ?? '')).host;
  } catch {
    return '';
  }
}

/**
 * The entry of the catalog a connector is, or '' when it is not one of them.
 *
 * A connector is an entry of the catalog only when its whole address is the
 * address of that entry: an address that carries a query points at another
 * resource of the same server, and an address the user called a secret shows
 * its origin only.
 */
function presetIdOf(item) {
  if (item?.kind === 'local' || item?.remote?.secretAddress === true) return '';
  const raw = String(item?.remote?.url ?? '').trim();
  if (!raw || /[?#]/.test(raw)) return '';
  return findRemotePresetByUrl(raw)?.id ?? '';
}

/** The state of a sign-in the page knows nothing about. */
function emptyAuthState() {
  return {
    method: 'none',
    signedIn: false,
    needsSignIn: false,
    signedOut: false,
    issuerHost: '',
    clientId: '',
    expiresAt: 0,
    email: '',
  };
}

/**
 * The address of a connector, as the page may show it.
 *
 * The query and the fragment are left out: a query may hold a secret. An
 * address the user called a secret shows its origin only.
 */
export function addressOf(item) {
  if (item?.kind !== 'remote') return '';
  const url = String(item.remote?.url ?? '');
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  if (item.remote?.secretAddress === true) return parsed.origin;
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * Whether a connector has a key stored.
 *
 * The key itself is never part of the answer: the page only needs to know
 * that there is one, so it can say "saved" instead of showing it.
 */
export function hasKeyOf(item) {
  const auth = item?.auth ?? {};
  if (auth.type === 'bearer') return typeof auth.token === 'string' && auth.token.trim() !== '';
  return Object.values(auth.headers ?? {}).some((value) => typeof value === 'string' && value.trim() !== '');
}
