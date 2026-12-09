// The Connectors page of the Settings.
//
// The page edits the configuration of the connectors and shows what the
// worker answers. It never talks to a server, and it never holds a key: the
// worker sends the list, the tests and the approvals, and a key that is
// stored is never sent back — the page only says that there is one.
//
// Every change goes through the worker and carries the revision the page
// read. A page that holds an old revision is refused, so it never undoes
// what another panel changed in the meantime, and the page says so instead
// of pretending it worked.
//
// The words it asks for, so both languages can be written once:
//
//   sec.connectors          the name of the section
//   sec.connectorsDesc      what the section is
//   head.connectors         the heading of the page
//   head.connector          the heading of one connector
//   connector.add           the button that adds a connector
//   connector.empty         the line when there is no connector
//   connector.addTitle      the heading of the add dialog
//   connector.editTitle     the heading of the edit dialog
//   connector.tabWebsite    the tab of a website
//   connector.tabLocal      the tab of a local connector (not here yet)
//   connector.tabImport     the tab of an import (not here yet)
//   connector.name          the name of a connector
//   connector.address       the address of a connector
//   connector.signIn        the sign-in of a connector
//   connector.authNone      no sign-in
//   connector.authBearer    a key
//   connector.authHeaders   custom headers
//   connector.authOauth     a sign-in with the server
//   connector.token         the field of a key
//   connector.headersHint   the hint of the header fields
//   connector.headerName    the name of a header
//   connector.headerValue   the value of a header
//   connector.secretAddress the whole address is a secret
//   connector.keyHint       put the keys in the key fields
//   connector.test          test the connection
//   connector.edit          change the connector
//   connector.remove        remove the connector
//   connector.active        the switch of the connector
//   connector.askEveryCall  ask before every call
//   connector.askEveryCallDesc
//   connector.tools         the tools of the connector
//   connector.readsOnly     the mark of a tool that only reads
//   connector.hintReadsOnly the hint the server gives
//   connector.review        review the tools
//   connector.reviewTitle   the heading of the review
//   connector.reviewDesc    what the review is
//   connector.serverTextWarning  the text of a server is the server's
//   connector.approve       the button that approves the list
//   connector.removeTitle   the heading of the removal
//   connector.removeText    the text of the removal
//   connector.removeConfirm the button that removes
//   connector.saved         a key is stored
//   connector.replace       replace a key
//   connector.signInAction  the button that signs in
//   connector.signInNote    the sign-in is not here yet
//   connector.statusOff     the connector is off
//   connector.statusIdle    nothing was asked of it yet
//   connector.statusReady   the connector answered
//   connector.statusError   the connector did not answer
//   connector.statusReview  the tools wait for a review
//   connector.statusChanged the tools changed
//   connector.toolsEmpty    the connector has no tools
//   connector.errFailed     the change did not work
//   connector.errConflict   the list changed; read it again
//   connector.errListChanged  the tools changed; review them again
//   connector.errAddressChanged  the address changed; look again
//   connector.errAlreadyApproved  the list was approved already
//   connector.errDuplicateName   another connector has this name
//   connector.kindRemote         the word of a remote connector
//   connector.kindLocal          the word of a local connector
//   connector.importAction       the button that imports a file
//   connector.importTitle        the heading of the import dialog
//   connector.importDesc         what the import does
//   connector.importPaste        the field of the pasted text
//   connector.importFile         the field of the chosen file
//   connector.importPreview      the button that shows the entries
//   connector.import.*           the words of the problems of an import

import { addressNeedsConfirmation } from '../connectors/http-transport.js';
import { REMOTE_PRESETS, canonicalPresetUrl, findRemotePreset, findRemotePresetByUrl, freePresetName } from '../connectors/remote-presets.js';
import { MAX_IMPORT_BYTES } from '../connectors/import.js';
import { CONFIRM_ANSWER, CONFIRM_QUESTION, CONFIRM_READY } from '../background/connector-confirm.js';
// @store-strip-start
import { LOCAL_PRESETS, presetById, presetCommand } from '../connectors/presets.js';
// @store-strip-end

/** Permission modes matching the Claude connector permissions menu. */
const PERMISSION_OPTIONS = Object.freeze([
  { value: 'always-allow', key: 'connector.permAlwaysAllow' },
  { value: 'needs-approval', key: 'connector.permNeedsApproval' },
  { value: 'always-ask', key: 'connector.permAlwaysAsk' },
  { value: 'blocked', key: 'connector.permBlocked' },
]);

/**
 * The modes the menu of a whole group offers. The cardless "always allow" is
 * left out on purpose: a group follows the hint the server gives about its
 * tools, and the hint of a server is never enough to let a tool run without
 * a card.
 */
const BULK_PERMISSION_OPTIONS = Object.freeze(
  PERMISSION_OPTIONS.filter((option) => option.value !== 'always-allow'),
);

/** The failures of the worker, and the words the page says for them. */
const ERROR_WORDS = {
  conflict: 'connector.errConflict',
  'list-changed': 'connector.errListChanged',
  'address-changed': 'connector.errAddressChanged',
  'already-approved': 'connector.errAlreadyApproved',
  'duplicate-name': 'connector.errDuplicateName',
  'confirm-address': 'connector.errConfirmAddress',
  'client-id-needed': 'connector.errClientIdNeeded',
  'client-id-too-long': 'connector.errClientIdTooLong',
  'registration-failed': 'connector.errRegistrationFailed',
  'no-client-id': 'connector.errRegistrationFailed',
  'no-metadata': 'connector.errOauthSetupNeeded',
  'no-pkce': 'connector.errOauthSetupNeeded',
  'needs-approval': 'connector.errNeedsApproval',
  'not-oauth': 'connector.errNotOauth',
  'being-set-up': 'connector.errBeingSetUp',
};

/**
 * The reason the worker gives for a question, and the words of the page for
 * it. The worker speaks in its own words; the page says them in the language
 * of the user.
 */
const REASON_WORDS = {
  'the server of the connector': 'connector.reasonServer',
  'the metadata of the server': 'connector.reasonResource',
  'the metadata of the sign-in server': 'connector.reasonServerMetadata',
  'the registration of the client': 'connector.reasonRegistration',
  'the page of the sign-in': 'connector.reasonPage',
  'the token endpoint': 'connector.reasonToken',
};

/** How long the page waits for the worker to take its port. */
const CONFIRM_PORT_TIMEOUT_MS = 5000;

/**
 * The Connectors page.
 *
 * The panel hands it the document, the way it asks the worker and the way it
 * says things; the page decides nothing about the connectors themselves.
 */
export function createConnectorsUi({ document: doc = globalThis.document, request, t = (key) => key, onOpenConnector = () => {}, onCloseConnector = () => {}, connectConfirmPort = null, getSessionId = () => '' } = {}) {
  const $ = (id) => doc.getElementById(id);
  const ask = typeof request === 'function' ? request : async () => { throw new Error('no worker'); };

  const el = {
    list: $('connectorsList'),
    unconnectedList: $('connectorsUnconnectedList'),
    tabConnected: $('connectorsTabConnected'),
    tabUnconnected: $('connectorsTabUnconnected'),
    connectedCount: $('connectorsConnectedCount'),
    unconnectedCount: $('connectorsUnconnectedCount'),
    connectedPanel: $('connectorsConnectedPanel'),
    unconnectedPanel: $('connectorsUnconnectedPanel'),
    empty: $('connectorsEmpty'),
    error: $('connectorsError'),
    add: $('connectorsAdd'),
    sum: $('sumConnectors'),
    // The page of one connector.
    logo: $('connectorLogo'),
    name: $('connectorName'),
    nameEditBtn: $('connectorNameEditBtn'),
    emailSub: $('connectorEmailSub'),
    connectedBadge: $('connectorConnectedBadge'),
    disconnect: $('connectorDisconnect'),
    inlineEditor: $('connectorInlineEditor'),
    inlineNameInput: $('connectorInlineNameInput'),
    inlineEmailInput: $('connectorInlineEmailInput'),
    inlineCancel: $('connectorInlineCancel'),
    inlineSave: $('connectorInlineSave'),
    subtabOverview: $('connectorSubtabOverview'),
    subtabPermissions: $('connectorSubtabPermissions'),
    overviewPanel: $('connectorOverviewPanel'),
    permissionsPanel: $('connectorPermissionsPanel'),
    address: $('connectorAddress'),
    copyUrl: $('connectorCopyUrl'),
    overviewEmail: $('connectorOverviewEmail'),
    overviewRead: $('connectorOverviewRead'),
    overviewWrite: $('connectorOverviewWrite'),
    showAllToolsBtn: $('connectorShowAllToolsBtn'),
    overviewFrom: $('connectorOverviewFrom'),
    overviewSafety: $('connectorOverviewSafety'),
    signIn: $('connectorSignIn'),
    signInRow: $('connectorSignInRow'),
    signInState: $('connectorSignInState'),
    signInButton: $('connectorSignInBtn'),
    signOutButton: $('connectorSignOutBtn'),
    clientIdField: $('connectorClientIdField'),
    clientIdInput: $('connectorClientIdInput'),
    enabled: $('connectorEnabled'),
    askEveryCall: $('connectorAskEveryCall'),
    test: $('connectorTest'),
    edit: $('connectorEdit'),
    remove: $('connectorRemove'),
    status: $('connectorStatus'),
    lastError: $('connectorLastError'),
    detailError: $('connectorError'),
    permGroups: $('connectorPermGroups'),
    allGroupBar: $('connectorAllGroupBar'),
    bulkAll: $('connectorBulkAll'),
    readGroupBar: $('connectorReadGroupBar'),
    readGroupToggle: $('connectorReadGroupToggle'),
    readGroupCount: $('connectorReadGroupCount'),
    bulkRead: $('connectorBulkRead'),
    writeGroupBar: $('connectorWriteGroupBar'),
    writeGroupToggle: $('connectorWriteGroupToggle'),
    writeGroupCount: $('connectorWriteGroupCount'),
    bulkWrite: $('connectorBulkWrite'),
    tools: $('connectorTools'),
    toolsNote: $('connectorToolsNote'),
    review: $('connectorReview'),
    // The dialog that adds and changes a connector.
    dialog: $('connectorDialog'),
    dialogTitle: $('connectorDialogTitle'),
    dialogError: $('connectorDialogError'),
    dialogCancel: $('connectorDialogCancel'),
    dialogSignIn: $('connectorDialogSignIn'),
    dialogSave: $('connectorDialogSave'),
    nameInput: $('connectorNameInput'),
    addressInput: $('connectorAddressInput'),
    emailInput: $('connectorEmailInput'),
    authType: $('connectorAuthType'),
    tokenField: $('connectorTokenField'),
    tokenInput: $('connectorTokenInput'),
    getKeyLink: $('connectorGetKeyLink'),
    headersField: $('connectorHeadersField'),
    headerName: $('connectorHeaderName'),
    headerValue: $('connectorHeaderValue'),
    secretAddress: $('connectorSecretAddress'),
    confirmField: $('connectorConfirmField'),
    confirm: $('connectorConfirm'),
    confirmNote: $('connectorConfirmNote'),
    oauthNote: $('connectorOauthNote'),
    dialogClientIdField: $('connectorDialogClientIdField'),
    dialogDocsLink: $('connectorDialogDocsLink'),
    dialogClientIdInput: $('connectorDialogClientIdInput'),
    tabWebsite: $('connectorTabWebsite'),
    tabLocal: $('connectorTabLocal'),
    tabImport: $('connectorTabImport'),
    // The panel of the website tab: the other tab has a panel of its own.
    panelWebsite: $('connectorPanelWebsite'),
    // The review of the list of the tools.
    reviewDialog: $('connectorReviewDialog'),
    reviewTitle: $('connectorReviewTitle'),
    reviewTools: $('connectorReviewTools'),
    reviewError: $('connectorReviewError'),
    reviewCancel: $('connectorReviewCancel'),
    reviewApprove: $('connectorReviewApprove'),
    // The removal.
    removeDialog: $('connectorRemoveDialog'),
    removeText: $('connectorRemoveText'),
    removeCancel: $('connectorRemoveCancel'),
    removeConfirm: $('connectorRemoveConfirm'),
    // The question of the worker.
    confirmDialog: $('connectorConfirmDialog'),
    confirmText: $('connectorConfirmText'),
    confirmReason: $('connectorConfirmReason'),
    confirmAddress: $('connectorConfirmAddress'),
    confirmRecipient: $('connectorConfirmRecipient'),
    confirmAllow: $('connectorConfirmAllow'),
    confirmDeny: $('connectorConfirmDeny'),
  };

  /** The review is open: the choices wait for the button that approves. */
  let reviewing = false;
  /** An approval is on its way: the review is locked until it is answered. */
  let approvingReview = false;
  // The address the confirmation box was last asked about.
  let confirmedFor = '';
  // The connector a sign-in is running for. A sign-in is started by the user
  // and runs until the worker answers.
  let signing = '';
  // The active Business Manager catalog tab ('connected' or 'unconnected').
  let catalogTab = 'connected';
  // Preset currently mid one-click connect, preventing duplicate clicks.
  let connectingPreset = '';
  let pruningOrphans = false;
  let onboardingId = '';
  let dialogSigningIn = false;
  // True only while the open form's own submit is awaiting the worker; it is
  // released when that form closes, while dialogSigningIn (the panel-wide
  // OAuth lock) lasts until onboarding finishes.
  let dialogSubmitting = null;
  let listLoadFailed = false;
  // Connector card id whose inline name/email editor is open inside Connected.
  let editingCardId = '';
  // Active detail screen sub-tab ('overview' or 'permissions').
  let detailSubtab = 'permissions';
  // Collapse state of tool permission groups in #page-connector.
  let readGroupCollapsed = false;
  let writeGroupCollapsed = false;
  // Active preset when adding via Bearer setup card or Client ID retry dialog.
  let activePreset = null;
  let presetDraftMode = false;
  let removeTargetId = '';
  // The port the worker asks its questions on. It is opened for a sign-in and
  // closed when the sign-in is over.
  let confirmPort = null;
  // The button the question was asked from, so the focus goes back to it.
  let confirmOpener = null;
  // One save of the choices of the tools at a time, and the connectors whose
  // choices wait for it.
  let savingChoices = false;
  // The choices the user made and that are not saved yet, by connector: only
  // the edits of the user, never what the worker says is stored.
  const dirtyByConnector = new Map();
  // The review of the list of the tools the page last read, by connector, so a
  // save that waited for another one still carries the review id and the tools
  // of its own connector.
  const reviewByConnector = new Map();
  // The connectors whose choices wait for the save that is on its way.
  const queuedSaveIds = new Set();
  // The connectors whose Disconnect failed: the button stays for another try.
  const disconnectFailedIds = new Set();
  // The timer that puts the label of the copy button back.
  let copyUrlTimer = null;
  // The email the dialog was opened with. The field shows the email of the
  // sign-in when the user typed none, so an untouched field is not a choice of
  // the user and is never written.
  let dialogInitialEmail = '';

  /** The "saved" line of every key field, so the key is never shown again. */
  const savedLines = new Map();

  /** What the page knows now. */
  const state = {
    /** The revision of the list the page read. */
    revision: 0,
    /** The connectors as the worker shows them. */
    connectors: [],
    /** The connector the page is on. */
    current: '',
    /** The review of the list of the tools of that connector. */
    review: null,
    /** The choices the user made that are not saved yet. */
    choices: {},
    /** The button that opened the dialog, so the focus goes back to it. */
    opener: null,
  };

  // @store-strip-start
  // The local tab of the add dialog, and the page of a local connector.
  //
  // This is the private build only: the store build has no native host, so
  // it has no program to start and no local tab at all.
  //
  // The page never starts a program by itself. It writes down what the user
  // chose, shows the line that would run, and saves the connector off. The
  // program starts later, from the page of the connector, behind the card of
  // the user.

  /** The elements of the local tab and of the page of a local connector. */
  const local = {
    // The tab of the dialog.
    panel: $('connectorPanelLocal'),
    presets: $('connectorLocalPresets'),
    fields: $('connectorLocalFields'),
    customBtn: $('connectorLocalCustomBtn'),
    custom: $('connectorLocalCustom'),
    command: $('connectorLocalCommandInput'),
    args: $('connectorLocalArgsInput'),
    cwd: $('connectorLocalCwdInput'),
    vars: $('connectorLocalVars'),
    varAdd: $('connectorLocalVarAdd'),
    line: $('connectorLocalLine'),
    // The page of the connector.
    card: $('connectorLocalCard'),
    status: $('connectorLocalStatus'),
    approval: $('connectorLocalApproval'),
    start: $('connectorLocalStart'),
    stop: $('connectorLocalStop'),
    program: $('connectorLocalProgram'),
    hashes: $('connectorLocalHashes'),
    output: $('connectorLocalStderr'),
    error: $('connectorLocalError'),
  };

  /** The tab of the dialog that is open: the website one or the local one. */
  let dialogTab = 'website';
  /** The entry of the ready list the user chose, or nothing. */
  let chosen = null;
  /** The values of the fields of the chosen entry. */
  const fieldValues = new Map();
  /** The variables of the custom command: a name and a value each. */
  const varRows = [];

  /** The words of a failure of a local connector. */
  const LOCAL_ERROR_WORDS = {
    'start-refused': 'connector.localRefused',
    'program-changed': 'connector.localNeedsApproval',
    'no-host': 'connector.localNoHost',
    'missing-program': 'connector.localBadProgram',
    'not-allowed': 'connector.localBadProgram',
    'invalid-command': 'connector.localBadProgram',
    'invalid-cwd': 'connector.localBadCwd',
    'invalid-env': 'connector.localBadEnv',
    'invalid-argument': 'connector.localBadArgument',
    'closed': 'connector.localStopped',
    'local-no-command': 'connector.localNoCommand',
    'local-bad-argument': 'connector.localBadArgument',
    'local-bad-env': 'connector.localBadEnv',
  };
  // @store-strip-end

  // --- the list of the connectors -------------------------------------------

  const OAUTH_SETUP_CODES = new Set(['client-id-needed', 'registration-failed', 'no-client-id', 'no-metadata', 'no-pkce', 'no-window']);

  /** True while any OAuth onboarding or connector sign-in flow owns the confirm port. */
  function isOAuthBusy() {
    return Boolean(connectingPreset || signing || onboardingId || dialogSigningIn);
  }

  /** A marked catalog OAuth onboarding draft without an active lease: eligible for cleanup. */
  function isOrphanedOAuthPreset(connector, { allowLeased = false } = {}) {
    return connector?.onboardingDraft === true
      && (allowLeased || connector?.onboardingActive !== true)
      && connector?.enabled !== true
      && connector?.authType === 'oauth'
      && !connector?.accountEmail
      && connector?.auth?.signedIn !== true
      && connector?.auth?.signedOut !== true
      && connector?.pinned !== true
      && connector?.approved !== true;
  }

  /** Removes a marked onboarding draft after verifying its eligibility against the latest list. */
  async function removeFailedAttempt(id, { allowOnboarding = false, onboardingLease = '' } = {}) {
    if (!id) return;
    const allowLeased = Boolean(onboardingLease);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (id === state.current || (!allowOnboarding && id === onboardingId)) return;
      const target = state.connectors.find((one) => one.id === id);
      if (!isOrphanedOAuthPreset(target, { allowLeased })) return;
      try {
        const removed = await ask('connectors-remove', {
          id,
          revision: state.revision,
          onlyOnboardingDraft: true,
          ...(onboardingLease ? { onboardingLease } : {}),
        });
        take(removed);
        return;
      } catch (err) {
        if (err?.code === 'not-draft' || err?.code === 'not-found') {
          await ask('connectors-list').then(take).catch(() => {});
          return;
        }
        if (err?.code !== 'conflict' || attempt === 1) return;
        try {
          const latest = await ask('connectors-list');
          take(latest);
        } catch {
          return;
        }
      }
    }
  }

  /** Removes unleased onboardingDraft records while preserving unmarked and leased records. */
  async function pruneOrphanedPresetAttempts() {
    if (pruningOrphans || isOAuthBusy()) return;
    pruningOrphans = true;
    try {
      const orphanIds = state.connectors
        .filter((one) => isOrphanedOAuthPreset(one) && one.id !== state.current && one.id !== onboardingId)
        .map((one) => one.id);
      for (const id of orphanIds) {
        await removeFailedAttempt(id);
      }
    } finally {
      pruningOrphans = false;
    }
  }

  /** Reads the list of the worker and draws it. */
  async function refresh() {
    try {
      const answer = await ask('connectors-list');
      take(answer);
      await pruneOrphanedPresetAttempts();
      renderList();
      renderDetail();
      if (listLoadFailed) {
        listLoadFailed = false;
        hide(el.error);
      }
    } catch (error) {
      listLoadFailed = true;
      show(el.error, messageOf(error));
    }
  }

  /**
   * What a list of tools belongs to: the connector, where it points and the
   * names of the tools.
   *
   * An edit that was made for one signature says nothing about a list with
   * another: another destination, another program, or other tools.
   */
  function reviewSignatureOf(id, tools) {
    const item = state.connectors.find((one) => one.id === id);
    const localSig = item?.kind === 'local'
      ? `${item.local?.command ?? ''}\u0001${(item.local?.args ?? []).join('\u0001')}`
      : '';
    const addr = item
      ? `${item.kind ?? ''}:${item.addressSecret === true ? '1' : '0'}:${item.address ?? ''}:${item.authType ?? ''}:${localSig}`
      : '';
    // The hash of the whole destination, query included. The page never holds
    // the query — it may carry a secret — so the worker sends a hash of it: a
    // query that changed on the same path is another destination, and an edit
    // made for the old one says nothing about it.
    const destination = item?.destinationHash ?? '';
    // The fingerprint of the list the server shows now: what a tool says about
    // itself, and the shape of its arguments.
    const fingerprint = item?.listFingerprint ?? '';
    // What every tool says about itself, so a hint, a description or a tool
    // that stopped being usable moves the signature as well.
    const names = (tools ?? []).map((tool) => [
      keyOf(tool),
      tool?.hint === true ? '1' : '0',
      tool?.usable === false ? '0' : '1',
      tool?.description ?? '',
      tool?.reason ?? '',
    ].join(':')).join('\u0000');
    return `${id}\u0000${addr}\u0000${destination}\u0000${fingerprint}\u0000${names}`;
  }

  /** The edits the user made for the list of tools of one connector. */
  function dirtyChoicesOf(id, tools) {
    const entry = dirtyByConnector.get(id);
    if (!entry) return {};
    if (entry.sig !== reviewSignatureOf(id, tools)) {
      dirtyByConnector.delete(id);
      return {};
    }
    return entry.choices;
  }

  /** Keeps the edits the user made for the list of tools of one connector. */
  function rememberDirtyChoices(id, tools, updated) {
    if (!id) return;
    dirtyByConnector.set(id, {
      sig: reviewSignatureOf(id, tools),
      choices: { ...dirtyChoicesOf(id, tools), ...updated },
    });
  }

  /**
   * Forgets the edits that were made for a connector that is not the one they
   * were made for any more: another destination or another list of tools.
   *
   * A connector that is switched off keeps the edits of the list the page
   * still holds: a retry of an approval that failed needs them. Switching a
   * connector off, disconnecting it or removing it forgets its edits.
   */
  function pruneDirtyChoices() {
    for (const [id, entry] of dirtyByConnector) {
      const item = state.connectors.find((one) => one.id === id);
      if (!item) {
        dirtyByConnector.delete(id);
        continue;
      }
      if (reviewByConnector.has(id)) {
        const tools = reviewByConnector.get(id)?.tools ?? [];
        if (entry.sig !== reviewSignatureOf(id, tools)) dirtyByConnector.delete(id);
      }
    }
  }

  /** Takes what the worker answered: the revision and the list. */
  function take(answer, { keepReview = false } = {}) {
    // An answer that was made for an older list than the one the page holds
    // says nothing about it any more: the page keeps what it has.
    if (Number.isSafeInteger(answer?.revision) && answer.revision < state.revision) return;
    if (Number.isSafeInteger(answer?.revision)) state.revision = answer.revision;
    if (Array.isArray(answer?.connectors)) state.connectors = answer.connectors;
    // An edit that was made for another destination or another list of tools
    // says nothing about the connector that is there now.
    pruneDirtyChoices();
    const found = answer?.connector ?? null;
    if (!found || !found.id) return;
    // A review that is open is the one the user is looking at: an answer that
    // comes in meanwhile does not replace it.
    if (keepReview && reviewing) return;
    const nextReview = {
      id: found.id,
      reviewId: answer.reviewId ?? found.reviewId ?? '',
      tools: found.tools ?? [],
      listFingerprint: answer.listFingerprint ?? found.listFingerprint ?? '',
    };
    reviewByConnector.set(found.id, nextReview);
    // The answer of another connector never draws its tools under the name of
    // the one the page is on.
    const isFocused = !state.current || found.id === state.current;
    if (!isFocused) return;
    // What the worker says is stored is shown; the edits the user made for
    // this very list stay on top of it until they are saved.
    const dirty = dirtyChoicesOf(found.id, nextReview.tools);
    state.review = nextReview;
    state.choices = { ...choicesOf(nextReview.tools), ...dirty };
    // A review that is open shows the list it was opened with. When the
    // worker now holds another list for the same connector — another review
    // id, or a tool that says another thing about itself — the dialog is
    // drawn again with the list that is there now, so the user never approves
    // a list that is gone. An approval that is on its way owns the dialog and
    // is left alone.
    if (reviewing && !approvingReview && renderedReview && renderedReview.id === found.id
      && (renderedReview.reviewId !== nextReview.reviewId
        || renderedReview.sig !== reviewSignatureOf(found.id, nextReview.tools))) {
      openReview(nextReview);
    }
  }

  /** Switches the active Business Manager tab between Connected and Unconnected. */
  function showCatalogTab(tab) {
    catalogTab = tab === 'unconnected' ? 'unconnected' : 'connected';
    const isConnected = catalogTab === 'connected';
    if (el.tabConnected) {
      el.tabConnected.className = `connectors-bm-tab green${isConnected ? ' active' : ''}`;
      el.tabConnected.setAttribute('aria-selected', String(isConnected));
    }
    if (el.tabUnconnected) {
      el.tabUnconnected.className = `connectors-bm-tab red${!isConnected ? ' active' : ''}`;
      el.tabUnconnected.setAttribute('aria-selected', String(!isConnected));
    }
    if (el.connectedPanel) el.connectedPanel.hidden = !isConnected;
    if (el.unconnectedPanel) el.unconnectedPanel.hidden = isConnected;
  }

  /** Builds an official brand vector image element when a preset defines logoUrl. */
  function brandImgNode(preset) {
    if (!preset?.logoUrl) return null;
    const img = doc.createElement('img');
    img.className = 'connector-brand-img';
    img.alt = '';
    img.setAttribute('src', preset.logoUrl);
    return img;
  }

  /** Creates a compact official brand logo badge for a connector or preset. */
  function logoNode(preset, large = false) {
    const node = doc.createElement('span');
    node.className = large ? 'connector-detail-logo' : 'connector-card-logo';
    node.dataset.brand = preset ? preset.color : 'custom';
    node.setAttribute('aria-hidden', 'true');
    const img = brandImgNode(preset);
    if (img) node.append(img);
    else node.textContent = preset ? preset.badge : '🔌';
    return node;
  }

  /** True when a connector is active and belongs in the green Connected tab. */
  function isConnectedConnector(connector) {
    return connector?.enabled === true;
  }

  /**
   * True when a connector is switched on, signed in and answering with a list
   * the user approved. A connector that is only switched on is not connected.
   */
  function isReadyConnected(connector) {
    return connector?.enabled === true
      && connector?.status !== 'error'
      && connector?.auth?.needsSignIn !== true
      && connector?.auth?.signedOut !== true
      && (connector?.approved === true || connector?.status === 'ready');
  }

  /**
   * True when a connector is an account of a catalog entry.
   *
   * The worker says which entry a connector is, so an address that carries a
   * query — another resource of the same server — is never taken for the entry
   * of the catalog.
   */
  /**
   * The entry of the catalog a connector is, or null when it is not one.
   *
   * The worker says which entry a connector is: `presetId: ''` is a custom
   * connector, even when its address reads like the address of an entry.
   */
  function presetOf(connector) {
    if (!connector || connector.kind === 'local' || connector.addressSecret === true) return null;
    if (typeof connector.presetId === 'string') {
      return connector.presetId ? findRemotePreset(connector.presetId) : null;
    }
    return findRemotePresetByUrl(connector.address);
  }

  /**
   * The account a connector is signed in as, as the page shows it.
   *
   * The label the user typed wins, and an empty label is a label the user
   * cleared: it never falls back to the address the server gave.
   */
  function accountEmailOf(connector) {
    if (typeof connector?.accountEmail === 'string') return connector.accountEmail;
    return connector?.auth?.email || '';
  }

  function matchesPreset(connector, preset) {
    return presetOf(connector)?.id === preset.id;
  }

  function matchesCurrentPresetEndpoint(connector, preset) {
    return matchesPreset(connector, preset)
      && canonicalPresetUrl(connector?.address) === canonicalPresetUrl(preset?.url);
  }

  /** Draws the Business Manager Connected and Unconnected 3-column grids. */
  function renderList() {
    const connected = state.connectors.filter(isConnectedConnector);
    const unconnected = state.connectors.filter((one) => !isConnectedConnector(one));
    if (el.connectedCount) el.connectedCount.textContent = String(connected.length);
    if (el.unconnectedCount) el.unconnectedCount.textContent = String(REMOTE_PRESETS.length + unconnected.length);
    if (el.list) {
      el.list.replaceChildren(...connected.map((connector) => connectorRow(connector)));
    }
    if (el.unconnectedList) {
      const nodes = [
        ...REMOTE_PRESETS.map((preset) => remotePresetCard(preset, connected, unconnected)),
        ...unconnected.map((connector) => connectorRow(connector)),
        customCatalogTile(),
      ];
      el.unconnectedList.replaceChildren(...nodes);
    }
    if (el.empty) el.empty.hidden = connected.length > 0;
    if (el.sum) el.sum.textContent = t('sum.connectors', { n: connected.length });
    showCatalogTab(catalogTab);
  }

  /** Inline name and account email editor inside a Connected catalog card. */
  function cardInlineEditor(connector) {
    const box = doc.createElement('div');
    box.className = 'connector-card-inline-edit';
    const nameField = doc.createElement('input');
    nameField.type = 'text';
    nameField.autocomplete = 'off';
    nameField.dataset.cardEdit = 'name';
    nameField.value = connector.name ?? '';
    nameField.setAttribute('aria-label', t('connector.name'));
    const emailField = doc.createElement('input');
    emailField.type = 'text';
    emailField.dir = 'ltr';
    emailField.autocomplete = 'off';
    emailField.dataset.cardEdit = 'email';
    emailField.placeholder = t('connector.accountEmailHint');
    emailField.value = accountEmailOf(connector);
    emailField.setAttribute('aria-label', t('connector.accountEmail'));
    // The email the field was opened with. The field shows the email of the
    // sign-in when the user typed none, so an untouched field is not a choice
    // of the user and is never written.
    box.dataset.initialEmail = String(accountEmailOf(connector) ?? '').trim();
    const actions = doc.createElement('div');
    actions.className = 'connector-card-inline-actions';
    const save = doc.createElement('button');
    save.type = 'button';
    save.className = 'primary';
    save.dataset.cardAction = 'save';
    save.textContent = t('common.save');
    save.addEventListener('click', () => {
      void saveInlineRename(connector.id, nameField.value, emailField.value, box.dataset.initialEmail ?? '');
    });
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ghost';
    cancel.dataset.cardAction = 'cancel';
    cancel.textContent = t('common.cancel');
    cancel.addEventListener('click', () => {
      editingCardId = '';
      renderList();
    });
    actions.append(save, cancel);
    box.append(nameField, emailField, actions);
    return box;
  }

  /** Saves an updated connector display name and/or account email. */
  async function saveInlineRename(id, rawName, rawEmail, initialEmail = '') {
    hide(el.error);
    hide(el.detailError);
    const patch = {};
    // The field shows the email of the sign-in when the user typed none, so
    // an email the user did not touch is never written: writing it would
    // freeze that fallback as the choice of the user, and the next sign-in
    // would no longer be shown.
    const email = String(rawEmail ?? '').trim();
    if (email !== String(initialEmail ?? '').trim()) patch.accountEmail = email;
    const clean = String(rawName ?? '').trim();
    if (clean) patch.name = clean;
    try {
      const answer = await ask('connectors-update', { id, revision: state.revision, patch });
      take(answer);
      editingCardId = '';
      if (el.inlineEditor) el.inlineEditor.hidden = true;
      renderList();
      renderDetail();
    } catch (error) {
      show(el.error, messageOf(error));
      if (state.current === id) show(el.detailError, messageOf(error));
    }
  }

  /** One compact catalog card for a configured connector (3 per row, no URL path). */
  function connectorRow(connector) {
    const row = doc.createElement('div');
    row.className = `connector-row ${connector.enabled ? 'connected' : 'unconnected'}`;
    row.dataset.connector = connector.id;

    const top = doc.createElement('div');
    top.className = 'connector-card-top';
    const dot = doc.createElement('span');
    dot.className = `connector-dot ${connector.enabled ? 'on' : 'off'}`;
    dot.setAttribute('aria-hidden', 'true');
    const editBtn = doc.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'ghost icon connector-card-edit';
    editBtn.textContent = '✎';
    editBtn.dataset.connector = connector.id;
    editBtn.dataset.action = 'rename';
    editBtn.setAttribute('aria-label', t('connector.renameAction'));
    editBtn.setAttribute('title', t('connector.renameAction'));
    editBtn.addEventListener('click', (event) => {
      event?.stopPropagation?.();
      editingCardId = editingCardId === connector.id ? '' : connector.id;
      renderList();
    });
    const topActions = doc.createElement('span');
    topActions.className = 'connector-card-top-actions';
    topActions.append(editBtn);
    if (!connector.enabled && connector.onboardingActive !== true) {
      // A draft another panel is setting up is not removed from here: the
      // sign-in that is running needs the connector it belongs to.
      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'ghost icon connector-card-remove';
      removeBtn.textContent = '×';
      removeBtn.dataset.connector = connector.id;
      removeBtn.dataset.action = 'remove';
      removeBtn.setAttribute('aria-label', t('connector.remove'));
      removeBtn.setAttribute('title', t('connector.remove'));
      removeBtn.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        openRemove(connector.id, removeBtn);
      });
      topActions.append(removeBtn);
    }
    top.append(dot, topActions);

    const open = doc.createElement('button');
    open.type = 'button';
    open.className = 'connector-row-open';
    open.dataset.connector = connector.id;
    open.addEventListener('click', () => { void openConnector(connector.id, open); });

    const preset = presetOf(connector);
    const logo = logoNode(preset);
    const name = doc.createElement('strong');
    name.textContent = connector.name;
    const emailText = accountEmailOf(connector);
    const email = doc.createElement('span');
    email.className = 'connector-card-email';
    email.dir = 'ltr';
    email.textContent = emailText;
    email.hidden = !emailText;
    const status = doc.createElement('small');
    status.textContent = statusOf(connector);
    open.append(logo, name, email, status);

    const toggle = doc.createElement('label');
    toggle.className = 'check switch connector-card-switch';
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = connector.enabled === true;
    box.dataset.connector = connector.id;
    box.addEventListener('change', () => { void switchConnector(connector.id, box.checked); });
    toggle.append(box);

    row.append(top, open, toggle);
    if (editingCardId === connector.id) row.append(cardInlineEditor(connector));
    return row;
  }

  /** One cloud service card in the Unconnected tab; shows ✓ N badge when accounts are connected. */
  function remotePresetCard(preset, connected, unconnected) {
    const activeCount = connected.filter((one) => isReadyConnected(one) && matchesPreset(one, preset)).length;
    const offExisting = preset.authType === 'oauth'
      ? (unconnected.find((one) => one.onboardingDraft !== true && matchesCurrentPresetEndpoint(one, preset) && one.authType === 'oauth') ?? null)
      : (unconnected.find((one) => one.onboardingDraft !== true && matchesPreset(one, preset)) ?? null);

    const card = doc.createElement('div');
    card.className = `connector-row ${activeCount > 0 ? 'connected' : 'unconnected'}`;
    card.dataset.preset = preset.id;

    const top = doc.createElement('div');
    top.className = 'connector-card-top';
    if (activeCount > 0) {
      const badge = doc.createElement('span');
      badge.className = 'connector-card-count connected';
      badge.textContent = t('connector.connectedCountBadge', { n: activeCount });
      top.append(badge);
    } else {
      const dot = doc.createElement('span');
      dot.className = 'connector-dot off';
      dot.setAttribute('aria-hidden', 'true');
      top.append(dot);
    }

    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.className = 'connector-preset-open';
    trigger.dataset.preset = preset.id;
    trigger.disabled = isOAuthBusy();
    trigger.addEventListener('click', () => {
      void connectPresetCard(preset, activeCount > 0 ? null : offExisting);
    });

    const name = doc.createElement('strong');
    name.textContent = t(preset.labelKey);
    const hint = doc.createElement('small');
    if (connectingPreset === preset.id) {
      hint.textContent = t('connector.connecting');
    } else if (activeCount > 0) {
      hint.textContent = t('connector.addAccount');
    } else {
      hint.textContent = preset.authType === 'oauth' ? t('connector.tapLogin') : t('connector.tapSetup');
    }
    trigger.append(logoNode(preset), name, hint);
    card.append(top, trigger);
    return card;
  }

  /** Custom MCP card at the end of the Unconnected 3-column grid. */
  function customCatalogTile() {
    const card = doc.createElement('div');
    card.className = 'connector-row unconnected';
    card.dataset.preset = 'custom';
    const top = doc.createElement('div');
    top.className = 'connector-card-top';
    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.className = 'connector-preset-open';
    trigger.id = 'connectorsCustomCard';
    trigger.addEventListener('click', () => { openAdd(trigger); });
    const badge = doc.createElement('span');
    badge.className = 'connector-card-logo';
    badge.dataset.brand = 'custom';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = '+';
    const name = doc.createElement('strong');
    name.textContent = t('connector.customTileTitle');
    const hint = doc.createElement('small');
    hint.textContent = t('connector.customTileHint');
    trigger.append(badge, name, hint);
    card.append(top, trigger);
    return card;
  }

  /** Handles clicking a service logo card in the Unconnected catalog. */
  async function connectPresetCard(preset, offExisting = null) {
    if (!preset || isOAuthBusy()) return;
    hide(el.error);
    if (preset.authType !== 'oauth') {
      openPresetSetup(preset);
      return;
    }
    connectingPreset = preset.id;
    renderList();
    let createdId = '';
    let onboardingLease = '';
    const existingOAuth = offExisting && offExisting.onboardingDraft !== true && offExisting.authType === 'oauth' && matchesCurrentPresetEndpoint(offExisting, preset)
      ? offExisting
      : null;
    const addedNew = !existingOAuth;
    let signedIn = false;
    try {
      if (existingOAuth) {
        createdId = existingOAuth.id;
        onboardingId = createdId;
      } else {
        const name = freePresetName(preset.name, state.connectors.map((one) => one.name));
        const added = await ask('connectors-add', {
          connector: {
            name,
            address: preset.url,
            authType: 'oauth',
            secretAddress: false,
            confirmed: false,
            onboardingDraft: true,
          },
        });
        take(added);
        createdId = added?.id
          || state.connectors.find((one) => one.name.toLowerCase() === name.toLowerCase())?.id
          || '';
        onboardingLease = typeof added?.onboardingLease === 'string' ? added.onboardingLease : '';
        onboardingId = createdId;
      }
      if (!createdId) throw new Error(t('connector.errFailed'));
      await openConfirmPort();
      try {
        const signed = await ask('connectors-signin', {
          id: createdId,
          clientId: '',
          ...(onboardingLease ? { onboardingLease } : {}),
        });
        take(signed);
        signedIn = true;
      } finally {
        closeConfirmPort();
      }
      await enableAndApproveDefaults(createdId);
      showCatalogTab('connected');
      renderList();
    } catch (error) {
      if (!signedIn && addedNew && createdId) {
        await removeFailedAttempt(createdId, { allowOnboarding: true, onboardingLease });
      }
      await refresh();
      if (signedIn && createdId && canTakeFocus(createdId)) {
        await openConnector(createdId);
        // The page may have moved on while the connector was opened: the
        // failure belongs to the page only while the page still shows it.
        if (state.current === createdId && canTakeFocus(createdId)) show(el.detailError, messageOf(error));
        else show(el.error, messageOf(error));
      } else if (!signedIn && OAUTH_SETUP_CODES.has(error?.code)) {
        if (!addedNew && createdId && canTakeFocus(createdId)) {
          await openConnector(createdId);
          el.clientIdInput?.focus?.();
          if (state.current === createdId && canTakeFocus(createdId)) show(el.detailError, messageOf(error));
          else show(el.error, messageOf(error));
        } else if (addedNew && canOpenSetupDialog()) {
          const allowAddressEdit = error?.code === 'no-metadata';
          openPresetSetup(preset, { draftMode: true, allowAddressEdit });
          show(el.dialogError, messageOf(error));
          (allowAddressEdit ? el.addressInput : el.dialogClientIdInput)?.focus?.();
        } else {
          show(el.error, messageOf(error));
        }
      } else {
        // The page of another connector, and a review the user is looking
        // at or is approving, are never taken over: the failure is said on
        // the list, and the connector that failed stays saved.
        show(el.error, messageOf(error));
      }
    } finally {
      if (onboardingId === createdId) onboardingId = '';
      connectingPreset = '';
      renderList();
    }
  }

  /**
   * Whether the page may be brought to this connector now.
   *
   * The page of another connector, and a review the user is looking at or
   * is approving, are never taken over.
   */
  function canTakeFocus(id) {
    // An open setup form, or an open question about a removal, keeps the page:
    // async onboarding never retargets it.
    return !approvingReview && !reviewing && !el.dialog?.open && !el.removeDialog?.open && (!state.current || state.current === id);
  }

  /** Whether an async OAuth failure may open the setup dialog without overwriting another form. */
  function canOpenSetupDialog() {
    return canTakeFocus('') && el.dialog?.open !== true;
  }

  /**
   * Enables a newly configured connector and shows its tools.
   *
   * Nothing is approved here and no tool is marked from the hint of the
   * server: the list waits in the review, where the user sees the whole list
   * and says what every tool may do.
   */
  async function enableAndApproveDefaults(id) {
    const enabledAnswer = await ask('connectors-update', { id, revision: state.revision, patch: { enabled: true } });
    take(enabledAnswer);
    const tested = await ask('connectors-test', { id });
    take(tested, { keepReview: true });
    const reviewed = await ask('connectors-review', { id });
    // The list of the connector that was just set up is kept for that
    // connector alone: the connector the user opened in the meantime keeps
    // what it shows.
    take(reviewed);
    const connector = state.connectors.find((one) => one.id === id);
    if (connector?.approved === true) return;
    const entry = reviewByConnector.get(id);
    const tools = entry?.tools ?? [];
    if (!tools.length || !entry?.reviewId) return;
    // The connector that was just set up stays saved with its list waiting,
    // and the user opens it when they are ready. Only a list that waits for
    // the user and has the page to itself brings the page to this connector.
    if (!canTakeFocus(id)) return;
    state.current = id;
    state.review = entry;
    state.choices = { ...choicesOf(tools), ...dirtyChoicesOf(id, tools) };
    onOpenConnector?.(id, null);
    renderDetail();
    openReview(entry);
  }

  /** Completes OAuth sign-in, enables the connector, and approves tools with Claude defaults. */
  async function completeOAuthOnboarding(id, clientId = '', { onboardingLease = '', onSignedIn = null } = {}) {
    onboardingId = id;
    renderList();
    try {
      await openConfirmPort();
      try {
        const signed = await ask('connectors-signin', {
          id,
          clientId,
          ...(onboardingLease ? { onboardingLease } : {}),
        });
        take(signed);
      } finally {
        closeConfirmPort();
      }
      if (typeof onSignedIn === 'function') await onSignedIn();
      await enableAndApproveDefaults(id);
    } finally {
      if (onboardingId === id) {
        onboardingId = '';
        renderList();
      }
    }
  }

  /** The state of a connector, in one line. */
  function statusOf(connector) {
    if (connector.toolsChanged) return t('connector.statusChanged');
    if (connector.status === 'error') return t('connector.statusError');
    if (!connector.enabled) return t('connector.statusOff');
    if (connector.approved) return t('connector.statusReady', { n: connector.toolCount });
    if (connector.status === 'review') return t('connector.statusReview');
    return t('connector.statusIdle');
  }

  // --- the page of one connector --------------------------------------------

  /**
   * Opens the page of a connector.
   *
   * The list of the tools comes with the review id, so the page can show the
   * tools and approve them later. `opener` is the row that was clicked: the
   * focus goes back to it when the user leaves the page.
   */
  async function openConnector(id, opener = null) {
    state.current = typeof id === 'string' ? id : '';
    state.opener = opener;
    state.choices = {};
    detailSubtab = 'permissions';
    readGroupCollapsed = false;
    writeGroupCollapsed = false;
    if (el.inlineEditor) el.inlineEditor.hidden = true;
    // The tools of the connector that was open before are not the tools of
    // this one.
    state.review = null;
    // The client id of another connector is not the client id of this one.
    if (el.clientIdInput) el.clientIdInput.value = '';
    hide(el.detailError);
    const wanted = state.current;
    try {
      const answer = await ask('connectors-review', { id: wanted });
      // A later click on another connector makes this answer stale: it may
      // not draw the tools of one connector under the name of another.
      if (state.current !== wanted) return;
      take(answer);
      renderList();
      renderDetail();
      // @store-strip-start
      // The page of a local connector asks the worker about its program.
      await refreshLocal();
      // @store-strip-end
      onOpenConnector(state.current, opener);
    } catch (error) {
      if (state.current !== wanted) return;
      // A connector that cannot be reached still has a page: it is where the
      // address and the key are fixed, where it is tested and removed.
      renderList();
      renderDetail();
      // @store-strip-start
      await refreshLocal();
      // @store-strip-end
      onOpenConnector(state.current, opener);
      show(el.detailError, messageOf(error));
    }
  }

  /** Normalizes the 4-mode permission string for a tool. */
  function normalizePerm(permission, enabled, access) {
    if (!enabled || permission === 'blocked') return 'blocked';
    if (permission === 'needs-approval') return 'needs-approval';
    if (permission === 'always-allow' || (!permission && access === 'read')) return 'always-allow';
    return 'always-ask';
  }

  /**
   * The group a tool is shown under.
   *
   * The group follows the hint of the server alone, so changing what a tool
   * may do never moves it from one group to the other while the user looks.
   */
  function toolGroupOf(tool) {
    return tool?.hint === true ? 'read' : 'write';
  }

  /** Switches between Overview and Permissions sub-tabs inside #page-connector. */
  function showDetailSubtab(tab) {
    detailSubtab = tab === 'overview' ? 'overview' : 'permissions';
    const isOverview = detailSubtab === 'overview';
    if (el.subtabOverview) {
      el.subtabOverview.className = `connector-u-tab${isOverview ? ' active' : ''}`;
      el.subtabOverview.setAttribute('aria-selected', String(isOverview));
    }
    if (el.subtabPermissions) {
      el.subtabPermissions.className = `connector-u-tab${!isOverview ? ' active' : ''}`;
      el.subtabPermissions.setAttribute('aria-selected', String(!isOverview));
    }
    if (el.overviewPanel) el.overviewPanel.hidden = !isOverview;
    if (el.permissionsPanel) el.permissionsPanel.hidden = isOverview;
  }

  /** Populates a 4-mode permission <select> element cleanly without innerHTML. */
  function populatePermSelect(select, value, includeMixed = false) {
    if (!select) return;
    // The menu of a whole group never offers the cardless "always allow": a
    // group is drawn from the hint the server gives, and one click on it may
    // not turn every tool that claims to only read into a tool that runs
    // without a card. That mark is the user's own, and it is set on the row
    // of the tool.
    const options = includeMixed ? BULK_PERMISSION_OPTIONS : PERMISSION_OPTIONS;
    const nodes = options.map((opt) => {
      const node = doc.createElement('option');
      node.value = opt.value;
      node.textContent = t(opt.key);
      node.selected = opt.value === value;
      return node;
    });
    if (includeMixed && !options.some((opt) => opt.value === value)) {
      const mixed = doc.createElement('option');
      mixed.value = 'mixed';
      mixed.textContent = t('connector.permMixed');
      mixed.disabled = true;
      mixed.selected = true;
      nodes.push(mixed);
    }
    select.replaceChildren(...nodes);
    select.value = options.some((opt) => opt.value === value) ? value : '';
  }

  /** Computes the shared permission across a group of tools, or 'mixed'. */
  function groupPermissionState(tools) {
    if (!tools.length) return 'needs-approval';
    let shared = '';
    for (const tool of tools) {
      const choice = choiceOf(tool);
      const mode = normalizePerm(choice.permission, choice.enabled === true, choice.access);
      if (!shared) shared = mode;
      else if (shared !== mode) return 'mixed';
    }
    return shared || 'needs-approval';
  }

  /** Renders one collapsible permission group header bar and its bulk dropdown. */
  function renderBulkGroup(bar, toggle, countNode, select, count, collapsed, groupMode) {
    if (bar) bar.hidden = count === 0;
    if (countNode) countNode.textContent = String(count);
    if (toggle) toggle.setAttribute('aria-expanded', String(!collapsed));
    if (select && count > 0) populatePermSelect(select, groupMode, true);
  }

  /** Extracts host safely for the Safety and access overview field. */
  function addressHostOf(address) {
    const raw = String(address ?? '').trim();
    if (!raw) return '';
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw;
    }
  }

  /** Populates the Claude-style Overview sub-tab fields. */
  function fillOverview(connector, preset, readTools, writeTools) {
    if (el.copyUrl) el.copyUrl.hidden = !connector.address;
    const email = accountEmailOf(connector);
    if (el.overviewEmail) el.overviewEmail.textContent = email || '—';
    const summarize = (list) => {
      if (!list.length) return '—';
      const head = list.slice(0, 12).map((one) => one.name).join(', ');
      return list.length > 12 ? `${head}, …` : head;
    };
    if (el.overviewRead) el.overviewRead.textContent = summarize(readTools);
    if (el.overviewWrite) el.overviewWrite.textContent = summarize(writeTools);
    if (el.showAllToolsBtn) el.showAllToolsBtn.hidden = (readTools.length + writeTools.length) === 0;
    if (el.overviewFrom) {
      el.overviewFrom.textContent = preset ? t('connector.overviewFromCatalog') : t('connector.overviewFromCustom');
    }
    if (el.overviewSafety) {
      if (connector.kind === 'local') {
        el.overviewSafety.textContent = t('connector.overviewSafetyLocal');
      } else {
        const host = addressHostOf(connector.address);
        el.overviewSafety.textContent = host ? t('connector.overviewSafetyHost', { host }) : '—';
      }
    }
  }

  /** Draws the page of the connector the page is on. */
  function renderDetail() {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector || !el.name) return;
    const preset = presetOf(connector);
    const active = isConnectedConnector(connector);
    el.name.textContent = connector.name;
    if (el.logo) {
      el.logo.className = 'connector-detail-logo';
      el.logo.dataset.brand = preset ? preset.color : 'custom';
      const img = brandImgNode(preset);
      if (img) el.logo.replaceChildren(img);
      else el.logo.textContent = preset ? preset.badge : '🔌';
    }
    const email = accountEmailOf(connector);
    if (el.emailSub) {
      el.emailSub.textContent = email;
      el.emailSub.hidden = !email;
    }
    if (el.connectedBadge) el.connectedBadge.hidden = !isReadyConnected(connector);
    // A Disconnect that failed left a sign-in behind: the button stays, so
    // the user can try to clear it again without switching the connector on.
    const canDisconnect = active
      || (connector.authType === 'oauth' && (connector.auth?.signedIn === true || disconnectFailedIds.has(connector.id)));
    if (el.disconnect) el.disconnect.hidden = !canDisconnect;
    if (el.address) {
      el.address.textContent = connector.address;
      el.address.hidden = !connector.address;
    }
    if (el.status) el.status.textContent = statusOf(connector);
    // The last error of the connector is shown on its own page: it says what
    // the server answered the last time.
    if (el.lastError) {
      if (connector.error) show(el.lastError, connector.error);
      else hide(el.lastError);
    }
    if (el.enabled) el.enabled.checked = active;
    if (el.askEveryCall) el.askEveryCall.checked = connector.askEveryCall === true;
    if (el.signIn) el.signIn.textContent = signInOf(connector);
    if (el.signInRow) el.signInRow.hidden = connector.authType !== 'oauth';
    renderSignIn(connector);
    const tools = state.review?.tools ?? [];
    const readTools = [];
    const writeTools = [];
    for (const one of tools) {
      if (toolGroupOf(one) === 'read') readTools.push(one);
      else writeTools.push(one);
    }
    fillOverview(connector, preset, readTools, writeTools);
    if (el.permGroups) el.permGroups.hidden = tools.length === 0;
    renderBulkGroup(el.allGroupBar, null, null, el.bulkAll, tools.length, false, groupPermissionState(tools));
    renderBulkGroup(el.readGroupBar, el.readGroupToggle, el.readGroupCount, el.bulkRead, readTools.length, readGroupCollapsed, groupPermissionState(readTools));
    renderBulkGroup(el.writeGroupBar, el.writeGroupToggle, el.writeGroupCount, el.bulkWrite, writeTools.length, writeGroupCollapsed, groupPermissionState(writeTools));
    const orderedRows = [
      ...readTools.map((tool) => toolRow(tool, false, 'read', readGroupCollapsed)),
      ...writeTools.map((tool) => toolRow(tool, false, 'write', writeGroupCollapsed)),
    ];
    if (el.tools) el.tools.replaceChildren(...orderedRows);
    if (el.toolsNote) {
      el.toolsNote.textContent = tools.length ? t('connector.readMarkNote') : t('connector.toolsEmpty');
    }
    if (el.review) el.review.hidden = !tools.length;
    showDetailSubtab(detailSubtab);
    // @store-strip-start
    // A local connector has a card of its own: the program, its state and
    // what it wrote to its error output.
    if (local.card) local.card.hidden = connector.kind !== 'local';
    // The test of the connection of a remote connector starts nothing. A
    // local one is started by the button of its own card, and by nothing
    // else.
    if (el.test) el.test.hidden = connector.kind === 'local';
    // @store-strip-end
  }

  /** The sign-in of a connector, as one line. */
  function signInOf(connector) {
    if (connector.authType === 'bearer') return t('connector.authBearer');
    if (connector.authType === 'headers') return t('connector.authHeaders');
    if (connector.authType === 'oauth') {
      return connector.auth?.signedIn === true ? t('connector.overviewAuthSignedIn') : t('connector.authOauth');
    }
    return t('connector.authNone');
  }

  /**
   * The sign-in of a connector, as the page shows it.
   *
   * The page says that there is a sign-in, and who it is with. It never
   * holds a token: the worker sends the state, never the token.
   */
  function renderSignIn(connector) {
    const auth = connector.auth ?? {};
    if (el.signInState) el.signInState.textContent = signInStateOf(auth);
    if (el.signInButton) {
      el.signInButton.disabled = signing === connector.id;
      // A connector that was signed in before asks to sign in again, so the
      // button says so.
      el.signInButton.textContent = auth.signedIn === true || auth.signedOut === true
        ? t('connector.signInAgain')
        : t('connector.signInAction');
    }
    if (el.signOutButton) el.signOutButton.hidden = auth.signedIn !== true;
    if (el.clientIdField) el.clientIdField.hidden = connector.authType !== 'oauth';
    // The client id that was used is shown, so the user does not type it
    // again. What the user typed is never taken away.
    if (el.clientIdInput && !el.clientIdInput.value && auth.clientId) el.clientIdInput.value = auth.clientId;
  }

  /** The state of the sign-in, in one line. */
  function signInStateOf(auth) {
    if (auth.signedIn === true) {
      const host = String(auth.issuerHost ?? '');
      const line = host ? t('connector.signInStateSignedIn', { host }) : t('connector.signInStateSignedInNoHost');
      const until = timeOf(auth.expiresAt);
      return until ? `${line} ${t('connector.signInUntil', { time: until })}` : line;
    }
    if (auth.signedOut === true) return t('connector.signInStateAgain');
    return t('connector.signInStateNeeds');
  }

  /** The time a sign-in ends, as the page shows it. */
  function timeOf(value) {
    const at = Number(value);
    if (!Number.isFinite(at) || at <= 0) return '';
    try {
      // The language of the page, so the time reads like the rest of it.
      const language = doc.documentElement?.lang ?? '';
      return new Date(at).toLocaleString(language || undefined);
    } catch {
      return '';
    }
  }

  /**
   * One tool of the list: its name, its 4-mode Claude permission select, its
   * switch, the mark that it only reads and the hint the server gave about it.
   *
   * The hint is a suggestion: the mark is the user's own, and it is never set
   * by the hint alone.
   */
  function toolRow(tool, inReview, group = 'write', collapsed = false) {
    const row = doc.createElement('div');
    row.className = inReview ? 'connector-tool review' : 'connector-tool';
    row.dataset.tool = keyOf(tool);
    row.dataset.group = group;
    if (!inReview && collapsed) row.hidden = true;
    const choice = choiceOf(tool);
    const permMode = normalizePerm(choice.permission, choice.enabled === true, choice.access);

    const head = doc.createElement('div');
    head.className = 'row between';
    const name = doc.createElement('strong');
    name.textContent = tool.name;
    const controls = doc.createElement('div');
    controls.className = 'row connector-tool-controls';
    const permSelect = doc.createElement('select');
    permSelect.className = 'connector-perm-select';
    permSelect.dataset.tool = keyOf(tool);
    permSelect.dataset.field = 'permission';
    permSelect.setAttribute('aria-label', tool.name);
    populatePermSelect(permSelect, permMode);
    const toggle = doc.createElement('label');
    toggle.className = 'check switch';
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = choice.enabled === true;
    box.dataset.tool = keyOf(tool);
    box.dataset.field = 'enabled';
    toggle.append(box);
    controls.append(permSelect, toggle);
    head.append(name, controls);

    const description = doc.createElement('p');
    description.className = 'muted connector-tool-desc';
    description.textContent = tool.description ?? '';

    const foot = doc.createElement('div');
    foot.className = 'row connector-tool-foot';
    const mark = doc.createElement('label');
    mark.className = 'check';
    const markBox = doc.createElement('input');
    markBox.type = 'checkbox';
    markBox.checked = choice.access === 'read';
    markBox.dataset.tool = keyOf(tool);
    markBox.dataset.field = 'access';
    const markText = doc.createElement('span');
    markText.textContent = t('connector.readsOnly');
    mark.append(markBox, markText);
    foot.append(mark);
    if (tool.hint === true) {
      const hint = doc.createElement('small');
      hint.className = 'muted connector-tool-hint';
      hint.textContent = t('connector.hintReadsOnly');
      foot.append(hint);
    }

    const syncUi = (next) => {
      box.checked = next.enabled === true;
      markBox.checked = next.access === 'read';
      permSelect.value = normalizePerm(next.permission, next.enabled === true, next.access);
    };
    box.addEventListener('change', () => {
      choose(tool, 'enabled', box.checked);
      syncUi(choiceOf(tool));
    });
    markBox.addEventListener('change', () => {
      choose(tool, 'access', markBox.checked);
      syncUi(choiceOf(tool));
    });
    permSelect.addEventListener('change', () => {
      choose(tool, 'permission', permSelect.value);
      syncUi(choiceOf(tool));
    });

    row.append(head, description, foot);
    return row;
  }

  /** The name a tool is known by: the one the server gave it. */
  function keyOf(tool) {
    const key = typeof tool?.protocolName === 'string' && tool.protocolName ? tool.protocolName : String(tool?.name ?? '');
    return key;
  }

  /**
   * The choices of the tools, as they are now.
   *
   * A tool the user never touched is not in the map: the worker keeps the
   * choice that is stored, or the default of a tool that was never chosen.
   */
  function choicesOf(tools) {
    const choices = {};
    for (const tool of tools) {
      if (tool.chosen !== true) continue;
      const enabled = tool.enabled === true;
      const access = tool.access === 'read' ? 'read' : 'write';
      const entry = { enabled, access };
      if (tool.permission) entry.permission = normalizePerm(tool.permission, enabled, access);
      choices[keyOf(tool)] = entry;
    }
    return choices;
  }

  /**
   * The choice of one tool: what the user chose, or what is stored, or the
   * default of the worker when nothing was chosen yet.
   */
  function choiceOf(tool) {
    const key = keyOf(tool);
    const chosen = state.choices[key];
    if (chosen) return chosen;
    if (tool?.chosen === true) {
      const enabled = tool.enabled === true;
      const access = tool.access === 'read' ? 'read' : 'write';
      const entry = { enabled, access };
      if (tool.permission) entry.permission = normalizePerm(tool.permission, enabled, access);
      return entry;
    }
    return { enabled: true, access: 'write' };
  }

  /**
   * The choice of one tool after a change of one of its controls.
   *
   * A tool that carries a permission keeps one: the two boxes move it between
   * the modes a box can reach — never to "needs approval", which only the
   * menu of the modes sets. A tool of an older list that carries neither a
   * permission nor a read mark keeps the plain shape it had.
   */
  function nextChoice(current, field, value) {
    if (field === 'permission') {
      const mode = normalizePerm(value, value !== 'blocked', value === 'always-allow' ? 'read' : 'write');
      return {
        enabled: mode !== 'blocked',
        access: mode === 'always-allow' ? 'read' : 'write',
        permission: mode,
      };
    }
    const next = {
      enabled: field === 'enabled' ? value === true : current.enabled === true,
      access: field === 'access' ? (value ? 'read' : 'write') : (current.access === 'read' ? 'read' : 'write'),
    };
    if (!current.permission && current.access !== 'read') return next;
    if (field === 'access') next.permission = next.access === 'read' ? 'always-allow' : 'always-ask';
    else if (!next.enabled) next.permission = 'blocked';
    else if (current.permission === 'blocked') next.permission = next.access === 'read' ? 'always-allow' : 'always-ask';
    else next.permission = current.permission;
    return next;
  }

  /**
   * Whether the review of the list the page is on may be opened now.
   *
   * A list that was not approved is approved only in the review, where the
   * user sees the whole list. The review is opened only when the page really
   * holds that list: while the list is still coming from the worker there is
   * nothing to show, and an empty dialog would ask the user to approve
   * nothing.
   */
  function canOpenReview(id, tools) {
    return state.current === id
      && !reviewing
      && !approvingReview
      && state.review?.id === id
      && tools.length > 0
      && Boolean(state.review?.reviewId);
  }

  /**
   * One choice of the user.
   *
   * On the page of the connector the choice is saved at once, with the review
   * id of the list that is on the screen. In the review the choice waits for
   * the button that approves the list.
   */
  function choose(tool, field, value) {
    // An approval that is on its way sends the choices it read: a choice made
    // now would be neither sent nor kept.
    if (reviewing && approvingReview) return;
    const key = keyOf(tool);
    const id = state.current || state.review?.id || '';
    const tools = state.review?.tools ?? [];
    // A new object every time, so a save that is on its way can tell the
    // choices it sent from the ones the user made after it.
    const updated = { [key]: nextChoice(choiceOf(tool), field, value) };
    rememberDirtyChoices(id, tools, updated);
    state.choices = { ...state.choices, ...updated };
    if (reviewing) return;
    // A list that was not approved is approved only in the review, where the
    // user sees the whole list: one switch never approves the others.
    const connector = state.connectors.find((one) => one.id === id);
    if (!connector?.approved) {
      if (canOpenReview(id, tools)) openReview(state.review);
      return;
    }
    saveChoices(id);
  }

  /** Applies one permission mode to every tool of the connector. */
  function bulkSetAllPermission(mode) {
    if (!mode || mode === 'mixed') return;
    // An approval that is on its way sends the choices it read.
    if (reviewing && approvingReview) return;
    const id = state.current || state.review?.id || '';
    const tools = state.review?.tools ?? [];
    const updated = {};
    let touched = 0;
    for (const tool of tools) {
      const current = choiceOf(tool);
      // The cardless "always allow" is never given to a tool the user did not
      // mark as reading: the hint of a server may not let a tool run without
      // a card. A tool that already carries the mark of the user keeps it.
      if (mode === 'always-allow' && current.access !== 'read') continue;
      updated[keyOf(tool)] = nextChoice(current, 'permission', mode);
      touched += 1;
    }
    if (!touched) return;
    rememberDirtyChoices(id, tools, updated);
    state.choices = { ...state.choices, ...updated };
    // In the review the choice waits for the button that approves the list,
    // exactly as a choice made on one row does.
    if (reviewing) return;
    const connector = state.connectors.find((one) => one.id === id);
    if (!connector?.approved) {
      if (canOpenReview(id, tools)) openReview(state.review);
      return;
    }
    saveChoices(id);
  }

  /** Applies one permission mode to every tool in the Read-only or Write/delete group. */
  function bulkSetGroupPermission(group, mode) {
    if (!mode || mode === 'mixed') return;
    // An approval that is on its way sends the choices it read.
    if (reviewing && approvingReview) return;
    const id = state.current || state.review?.id || '';
    const tools = state.review?.tools ?? [];
    const updated = {};
    let touched = 0;
    for (const tool of tools) {
      if (toolGroupOf(tool) !== group) continue;
      const current = choiceOf(tool);
      // The cardless "always allow" is never given to a tool the user did not
      // mark as reading: the group is drawn from the hint of the server, and
      // that hint alone may not let a tool run without a card. A tool that
      // already carries the mark of the user keeps it.
      if (mode === 'always-allow' && current.access !== 'read') continue;
      updated[keyOf(tool)] = nextChoice(current, 'permission', mode);
      touched += 1;
    }
    if (!touched) return;
    rememberDirtyChoices(id, tools, updated);
    state.choices = { ...state.choices, ...updated };
    // In the review the choice waits for the button that approves the list,
    // exactly as a choice made on one row does.
    if (reviewing) return;
    const connector = state.connectors.find((one) => one.id === id);
    if (!connector?.approved) {
      if (canOpenReview(id, tools)) openReview(state.review);
      return;
    }
    saveChoices(id);
  }

  /**
   * Saves the choices of the tools of one connector, with the review id of
   * its list.
   *
   * One save at a time: a choice made while a save is on its way waits for it
   * to end, and goes out after it — with the review id and the tools of its
   * own connector, whatever the page shows in the meantime.
   */
  async function saveChoices(id = state.current) {
    if (!id) return;
    queuedSaveIds.add(id);
    if (savingChoices) return;
    savingChoices = true;
    hide(el.detailError);
    try {
      while (queuedSaveIds.size > 0) {
        const [nextId] = queuedSaveIds;
        queuedSaveIds.delete(nextId);
        await sendChoices(nextId);
      }
    } finally {
      savingChoices = false;
    }
  }

  /** Sends the choices of one connector that are not saved yet, and reads its list again. */
  async function sendChoices(id) {
    if (!id) return;
    const reviewEntry = state.review?.id === id ? state.review : reviewByConnector.get(id);
    // A connector the page holds no list of has nothing to save: a connector
    // that was switched off while its save waited is one of them.
    if (!reviewEntry) {
      dirtyByConnector.delete(id);
      return;
    }
    const connector = state.connectors.find((one) => one.id === id);
    const tools = reviewEntry.tools ?? [];
    const sentSig = reviewSignatureOf(id, tools);
    const sentDirty = dirtyChoicesOf(id, tools);
    // If edits were discarded (for instance because the tool list changed while
    // this save waited) or the connector is no longer approved, never auto-approve.
    if (Object.keys(sentDirty).length === 0) return;
    if (connector?.approved !== true) {
      // A list that is not approved is only ever approved in the review. The
      // review is opened only when the page really holds the list of this
      // connector: while the list is still coming from the worker there is
      // nothing to show, and an empty dialog would ask the user to approve
      // nothing.
      if (state.current === id && !reviewing && !approvingReview
        && state.review?.id === id && Array.isArray(state.review?.tools)
        && state.review.tools.length > 0 && state.review.reviewId) {
        openReview(state.review);
      }
      return;
    }
    const sentChoices = { ...choicesOf(tools), ...sentDirty };
    try {
      const answer = await ask('connectors-approve', {
        id,
        reviewId: reviewEntry.reviewId ?? '',
        choices: sentChoices,
      });
      // Choices the user made while the answer was on its way stay for the
      // next round; the ones that were sent are saved.
      const currentDirty = dirtyByConnector.get(id);
      if (currentDirty && currentDirty.sig === sentSig) {
        const remaining = {};
        for (const [key, value] of Object.entries(currentDirty.choices)) {
          if (value !== sentDirty[key]) remaining[key] = value;
        }
        if (Object.keys(remaining).length > 0) {
          dirtyByConnector.set(id, { sig: sentSig, choices: remaining });
          queuedSaveIds.add(id);
        } else {
          dirtyByConnector.delete(id);
        }
      }
      take(answer);
      renderList();
      if (state.current === id) renderDetail();
      // The list is asked for again, so the page holds a review id of its own
      // for the next change.
      await openReviewData(id);
    } catch (error) {
      if (state.current === id) show(el.detailError, messageOf(error));
      else show(el.error, messageOf(error));
      // The list may have changed: the page asks for it again, so the user
      // sees what is there now.
      await openReviewData(id);
    }
  }

  /** Asks the worker for the list of the tools of one connector again. */
  async function openReviewData(id = state.current) {
    if (!id) return;
    try {
      const answer = await ask('connectors-review', { id });
      take(answer);
      if (state.current === id) renderDetail();
    } catch {
      // The page keeps what it has; the error above says what went wrong.
    }
  }

  // --- the switches ---------------------------------------------------------

  /** Switches a connector on or off. The change is saved at once. */
  async function switchConnector(id, enabled) {
    hide(el.error);
    try {
      const answer = await ask('connectors-update', { id, revision: state.revision, patch: { enabled } });
      take(answer);
      // A connector that was switched off holds no list in the worker, so the
      // tools the page showed are gone with it, and so are its edits.
      if (!enabled) {
        dirtyByConnector.delete(id);
        queuedSaveIds.delete(id);
        reviewByConnector.delete(id);
        if (state.review?.id === id) {
          state.review = null;
          state.choices = {};
        }
      }
      // A connector that is on again is disconnected like any other one that
      // is on: the retry of a Disconnect that failed is over.
      if (enabled) disconnectFailedIds.delete(id);
      if (enabled && !state.current) catalogTab = 'connected';
      renderList();
      renderDetail();
    } catch (error) {
      // The list is read again, so the switch shows what is stored now; the
      // failure is said after that, not before.
      await refresh();
      show(el.error, messageOf(error));
    }
  }

  /** Disconnects the open connector, clears OAuth credentials, and returns to Unconnected. */
  async function disconnectConnector() {
    const id = state.current;
    if (!id) return;
    hide(el.detailError);
    try {
      const answer = await ask('connectors-update', {
        id,
        revision: state.revision,
        patch: { enabled: false, disconnect: true },
      });
      take(answer);
      disconnectFailedIds.delete(id);
      dirtyByConnector.delete(id);
      queuedSaveIds.delete(id);
      reviewByConnector.delete(id);
      state.current = '';
      state.review = null;
      state.choices = {};
      catalogTab = 'unconnected';
      renderList();
      onCloseConnector();
    } catch (error) {
      // The connector may be off already, and still hold a sign-in: the
      // button stays, so the user can try to clear it again.
      disconnectFailedIds.add(id);
      await refresh();
      show(el.detailError, messageOf(error));
    }
  }

  /** The "ask before every call" choice of a connector. */
  async function setAskEveryCall(enabled) {
    if (!state.current) return;
    hide(el.detailError);
    try {
      const answer = await ask('connectors-update', { id: state.current, revision: state.revision, patch: { askEveryCall: enabled } });
      take(answer);
      renderList();
      renderDetail();
    } catch (error) {
      await refresh();
      show(el.detailError, messageOf(error));
    }
  }

  // --- the sign-in with the server -------------------------------------------
  //
  // A sign-in is started by the click of the user and by nothing else. The
  // worker asks its questions through a port the panel opens for the
  // sign-in; the questions are shown in a dialog, and no answer is a refusal.

  /**
   * Signs the connector in.
   *
   * The button that starts it is the only thing that starts it: the page
   * never signs a connector in on its own.
   */
  async function signInConnector() {
    if (!state.current || isOAuthBusy()) return;
    const id = state.current;
    hide(el.detailError);
    const clientId = (el.clientIdInput?.value ?? '').trim();
    signing = id;
    renderList();
    renderDetail();
    try {
      // The port comes first: the worker has to be able to ask the user
      // before it starts the flow.
      await openConfirmPort();
      const answer = await ask('connectors-signin', { id, clientId });
      take(answer);
      renderList();
      renderDetail();
      // The connection is tested, so the user sees the tools of the server.
      await testConnector();
    } catch (error) {
      // The list is read again, so the page shows what is stored now; the
      // failure is said after that, not before.
      await refresh();
      show(el.detailError, messageOf(error));
    } finally {
      closeConfirmPort();
      signing = '';
      renderList();
      renderDetail();
    }
  }

  /** Signs the connector out: the token goes with it. */
  async function signOutConnector() {
    if (!state.current) return;
    hide(el.detailError);
    try {
      const answer = await ask('connectors-signout', { id: state.current });
      take(answer);
      renderList();
      renderDetail();
    } catch (error) {
      show(el.detailError, messageOf(error));
    }
  }

  /**
   * Opens the port the worker asks its questions on.
   *
   * The page waits until the worker says it has the port: a sign-in that
   * starts before that may not be able to ask anything.
   */
  function openConfirmPort() {
    if (confirmPort) return Promise.resolve(confirmPort);
    const port = typeof connectConfirmPort === 'function' ? connectConfirmPort() : null;
    if (!port) return Promise.reject(new Error(t('connector.errFailed')));
    confirmPort = port;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        closeConfirmPort(port);
        reject(new Error(t('connector.errFailed')));
      }, CONFIRM_PORT_TIMEOUT_MS);
      timer?.unref?.();
      port.onMessage?.addListener?.((msg) => {
        if (msg?.type === CONFIRM_READY) {
          clearTimeout(timer);
          resolve(port);
          return;
        }
        if (msg?.type === CONFIRM_QUESTION) void answerQuestion(msg);
      });
    });
  }

  /** Closes the port of the questions. */
  function closeConfirmPort(port = confirmPort) {
    if (!port) return;
    if (confirmPort === port) confirmPort = null;
    try {
      port.disconnect?.();
    } catch {
      // The port is gone already.
    }
  }

  /**
   * The question of the worker: the user answers it, and the answer goes
   * back on the same port.
   */
  async function answerQuestion(question) {
    // The port is the one the question came on: the answer goes back there,
    // even when the sign-in is over by then.
    const port = confirmPort;
    const allowed = await showConfirm(question);
    if (!port) return;
    try {
      port.postMessage({ type: CONFIRM_ANSWER, id: String(question?.id ?? ''), allowed });
    } catch {
      // The worker is gone: the question stays unanswered, and no answer is
      // a refusal.
    }
  }

  /**
   * The dialog of the question.
   *
   * The address is shown as it is, and the server that would get it is named,
   * so the user knows what they are agreeing to.
   */
  function showConfirm(question) {
    if (!el.confirmDialog) return Promise.resolve(false);
    const kind = String(question?.kind ?? '');
    if (el.confirmText) {
      el.confirmText.textContent = kind === 'secret-resource'
        ? t('connector.confirmSecret')
        : t('connector.confirmPrivate');
    }
    if (el.confirmReason) {
      const reason = reasonOf(question?.reason);
      el.confirmReason.textContent = reason ? t('connector.confirmReason', { reason }) : '';
      el.confirmReason.hidden = !reason;
    }
    if (el.confirmAddress) el.confirmAddress.textContent = String(question?.url ?? '');
    if (el.confirmRecipient) {
      const recipient = String(question?.recipient ?? '');
      el.confirmRecipient.hidden = !recipient;
      el.confirmRecipient.textContent = recipient ? t('connector.confirmRecipient', { recipient }) : '';
    }
    confirmOpener = doc.activeElement ?? el.signInButton;
    return new Promise((resolve) => {
      let answered = false;
      const finish = (allowed) => {
        if (answered) return;
        answered = true;
        el.confirmAllow?.removeEventListener?.('click', onAllow);
        el.confirmDeny?.removeEventListener?.('click', onDeny);
        el.confirmDialog?.removeEventListener?.('close', onClose);
        resolve(allowed);
      };
      const onAllow = () => { finish(true); closeConfirmDialog(); };
      const onDeny = () => { finish(false); closeConfirmDialog(); };
      // A dialog that is closed without an answer is a refusal.
      const onClose = () => { finish(false); confirmOpener?.focus?.(); };
      el.confirmAllow?.addEventListener?.('click', onAllow);
      el.confirmDeny?.addEventListener?.('click', onDeny);
      el.confirmDialog?.addEventListener?.('close', onClose);
      openDialog(el.confirmDialog, el.confirmAllow);
    });
  }

  /** Closes the dialog of the question and gives the focus back. */
  function closeConfirmDialog() {
    if (!el.confirmDialog) return;
    el.confirmDialog.close?.();
    confirmOpener?.focus?.();
    confirmOpener = null;
  }

  /** The reason of a question, in the words of the page. */
  function reasonOf(reason) {
    const text = String(reason ?? '');
    if (!text) return '';
    const key = REASON_WORDS[text];
    return key ? t(key) : text;
  }

  // --- the dialog that adds and changes a connector --------------------------

  function resetPresetDialogLocks() {
    if (el.addressInput) el.addressInput.readOnly = false;
    if (el.authType) el.authType.disabled = false;
    if (el.secretAddress) el.secretAddress.disabled = false;
    if (el.dialogSave) el.dialogSave.hidden = false;
  }

  /** Opens the dialog that adds a connector. */
  function openAdd(opener = el.add) {
    state.current = '';
    state.opener = opener ?? el.add;
    activePreset = null;
    presetDraftMode = false;
    resetPresetDialogLocks();
    dialogInitialEmail = '';
    if (el.dialogTitle) el.dialogTitle.textContent = t('connector.addTitle');
    if (el.nameInput) el.nameInput.value = '';
    if (el.addressInput) el.addressInput.value = '';
    if (el.emailInput) el.emailInput.value = '';
    if (el.authType) el.authType.value = 'none';
    if (el.tokenInput) el.tokenInput.value = '';
    if (el.headerName) el.headerName.value = '';
    if (el.headerValue) el.headerValue.value = '';
    if (el.dialogClientIdInput) el.dialogClientIdInput.value = '';
    if (el.secretAddress) el.secretAddress.checked = false;
    if (el.confirm) el.confirm.checked = false;
    if (el.getKeyLink) {
      el.getKeyLink.href = '';
      el.getKeyLink.hidden = true;
    }
    if (el.dialogDocsLink) {
      el.dialogDocsLink.href = '';
      el.dialogDocsLink.hidden = true;
    }
    // A key of another connector is not in this dialog.
    showSaved(el.tokenInput, false);
    showSaved(el.headerValue, false);
    showConfirmation();
    showKeyFields(false);
    showOauthNote(false);
    hide(el.dialogError);
    // @store-strip-start
    showTab('website');
    clearLocalForm();
    // @store-strip-end
    openDialog(el.dialog, el.nameInput);
  }

  /** Opens the dialog pre-filled for a catalog service setup or OAuth client-id retry. */
  function openPresetSetup(preset, { draftMode = false, allowAddressEdit = false } = {}) {
    openAdd(el.unconnectedList);
    activePreset = preset;
    presetDraftMode = draftMode === true;
    if (el.nameInput) el.nameInput.value = freePresetName(preset.name, state.connectors.map((one) => one.name));
    if (el.addressInput) el.addressInput.value = preset.url;
    if (el.authType) el.authType.value = preset.authType || 'bearer';
    if (presetDraftMode) {
      if (el.addressInput) el.addressInput.readOnly = !allowAddressEdit;
      if (el.secretAddress) el.secretAddress.disabled = !allowAddressEdit;
    }
    if (preset.docsUrl) {
      if (el.getKeyLink) {
        el.getKeyLink.href = preset.docsUrl;
        el.getKeyLink.hidden = false;
      }
      if (el.dialogDocsLink) {
        el.dialogDocsLink.href = preset.docsUrl;
        el.dialogDocsLink.hidden = false;
      }
    }
    showConfirmation();
    showKeyFields(preset.authType === 'bearer' || preset.authType === 'headers');
    showOauthNote(preset.authType === 'oauth');
  }

  /** Opens the dialog that changes a connector. */
  function openEdit() {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector) return;
    activePreset = null;
    presetDraftMode = false;
    resetPresetDialogLocks();
    state.opener = el.edit;
    if (el.dialogTitle) el.dialogTitle.textContent = t('connector.editTitle');
    if (el.nameInput) el.nameInput.value = connector.name;
    if (el.addressInput) el.addressInput.value = connector.address;
    if (el.emailInput) el.emailInput.value = accountEmailOf(connector);
    dialogInitialEmail = String(accountEmailOf(connector) ?? '').trim();
    if (el.authType) el.authType.value = connector.authType;
    if (el.tokenInput) el.tokenInput.value = '';
    if (el.headerName) el.headerName.value = '';
    if (el.headerValue) el.headerValue.value = '';
    if (el.dialogClientIdInput) el.dialogClientIdInput.value = '';
    if (el.secretAddress) el.secretAddress.checked = connector.addressSecret === true;
    const preset = presetOf(connector);
    if (el.getKeyLink) {
      if (preset?.docsUrl && connector.authType === 'bearer') {
        el.getKeyLink.href = preset.docsUrl;
        el.getKeyLink.hidden = false;
      } else {
        el.getKeyLink.href = '';
        el.getKeyLink.hidden = true;
      }
    }
    if (el.dialogDocsLink) {
      if (preset?.docsUrl && connector.authType === 'oauth') {
        el.dialogDocsLink.href = preset.docsUrl;
        el.dialogDocsLink.hidden = false;
      } else {
        el.dialogDocsLink.href = '';
        el.dialogDocsLink.hidden = true;
      }
    }
    showKeyFields(connector.authType === 'bearer' || connector.authType === 'headers');
    showOauthNote(connector.authType === 'oauth');
    // A key that is stored is never shown: the field says that there is one
    // and offers to replace it.
    showSaved(el.tokenInput, connector.hasKey);
    showSaved(el.headerValue, connector.hasHeaders);
    hide(el.dialogError);
    // @store-strip-start
    // A local connector is changed with its program, so the tab of the local
    // one opens with what is stored.
    if (connector.kind === 'local') {
      showTab('local');
      fillLocalForm(connector.local ?? {});
    } else {
      showTab('website');
    }
    // @store-strip-end
    openDialog(el.dialog, el.nameInput);
  }

  /** Saves what the dialog holds: a new connector or a change of one. */
  async function saveDialog(signInAfter = false) {
    const editing = Boolean(state.current);
    const name = (el.nameInput?.value ?? '').trim();
    const address = (el.addressInput?.value ?? '').trim();
    const accountEmail = (el.emailInput?.value ?? '').trim();
    const authType = el.authType?.value ?? 'none';
    const token = (el.tokenInput?.value ?? '').trim();
    const headerName = (el.headerName?.value ?? '').trim();
    const headerValue = (el.headerValue?.value ?? '').trim();
    const dialogClientId = (el.dialogClientIdInput?.value ?? '').trim();
    const secretAddressChecked = el.secretAddress?.checked === true;
    const confirmChecked = el.confirm?.checked === true;
    const presetSetup = activePreset;
    const stageDraft = Boolean(!editing && signInAfter && authType === 'oauth' && presetDraftMode);
    hide(el.dialogError);
    // A submit already in flight owns the dialog: no second submit, of any kind.
    if (dialogSubmitting) return;
    const submitOwner = Symbol('dialog-submit');
    const releaseSubmit = () => { if (dialogSubmitting === submitOwner) dialogSubmitting = null; };
    // @store-strip-start
    // A local connector is saved with its program: it is saved off, and with
    // no approval. The program starts later, from its own page.
    if (dialogTab === 'local') {
      dialogSubmitting = submitOwner;
      try {
        await saveLocalDialog();
      } finally {
        releaseSubmit();
      }
      return;
    }
    // @store-strip-end
    const willSignInOAuth = Boolean(!editing && signInAfter && authType === 'oauth');
    if (willSignInOAuth && isOAuthBusy()) return;
    dialogSubmitting = submitOwner;
    if (willSignInOAuth) {
      dialogSigningIn = true;
      renderList();
    }
    let createdId = '';
    let onboardingLease = '';
    try {
      if (editing) {
        const patch = {};
        // An email the user did not touch is not written: the field shows the
        // email of the sign-in when the user typed none, and writing it would
        // freeze that fallback as the choice of the user.
        if (accountEmail !== dialogInitialEmail) patch.accountEmail = accountEmail;
        if (name) patch.name = name;
        // The address the page shows has no query: an address that changed is
        // sent whole, and one that did not change is left alone.
        const known = state.connectors.find((one) => one.id === state.current);
        if (address && address !== (known?.address ?? '')) {
          patch.address = address;
          patch.secretAddress = secretAddressChecked;
          // An address that is not protected is used only when the user said
          // so, here as when the connector is added.
          patch.confirmed = confirmChecked;
        }
        if (authType) patch.authType = authType;
        if (token) patch.token = token;
        if (headerName && headerValue) patch.headers = { [headerName]: headerValue };
        const answer = await ask('connectors-update', { id: state.current, revision: state.revision, patch });
        take(answer);
      } else {
        const connector = { name, address, authType, secretAddress: secretAddressChecked };
        if (accountEmail && !stageDraft) connector.accountEmail = accountEmail;
        if (token) connector.token = token;
        if (headerName && headerValue) connector.headers = { [headerName]: headerValue };
        // An address that is not protected is used only when the user said so.
        connector.confirmed = confirmChecked;
        if (stageDraft) connector.onboardingDraft = true;
        const answer = await ask('connectors-add', { connector });
        take(answer);
        createdId = answer?.id
          || state.connectors.find((one) => one.name.toLowerCase() === name.toLowerCase())?.id
          || '';
        onboardingLease = typeof answer?.onboardingLease === 'string' ? answer.onboardingLease : '';
      }
      activePreset = null;
      presetDraftMode = false;
      resetPresetDialogLocks();
      closeDialog(el.dialog);
      releaseSubmit();
      // Nothing the user typed stays in the page: not the key, and not an
      // address that may hold a secret.
      if (el.tokenInput) el.tokenInput.value = '';
      if (el.headerValue) el.headerValue.value = '';
      if (el.headerName) el.headerName.value = '';
      if (el.addressInput) el.addressInput.value = '';
      if (el.emailInput) el.emailInput.value = '';
      if (el.dialogClientIdInput) el.dialogClientIdInput.value = '';
      if (el.confirm) el.confirm.checked = false;
      if (el.secretAddress) el.secretAddress.checked = false;
      if (!editing && createdId && signInAfter && authType === 'oauth') {
        let signedIn = false;
        try {
          await completeOAuthOnboarding(createdId, dialogClientId, {
            onboardingLease,
            onSignedIn: async () => {
              signedIn = true;
              if (stageDraft && accountEmail) {
                const patched = await ask('connectors-update', {
                  id: createdId,
                  revision: state.revision,
                  patch: { accountEmail },
                });
                take(patched);
              }
            },
          });
          showCatalogTab('connected');
        } catch (error) {
          if (stageDraft && !signedIn) {
            await removeFailedAttempt(createdId, { allowOnboarding: true, onboardingLease });
            await refresh();
            if (canOpenSetupDialog() && presetSetup) {
              const allowAddressEdit = error?.code === 'no-metadata' || address !== presetSetup.url;
              openPresetSetup(presetSetup, { draftMode: true, allowAddressEdit });
              if (el.nameInput) el.nameInput.value = name;
              if (el.addressInput) el.addressInput.value = address;
              if (el.emailInput) el.emailInput.value = accountEmail;
              if (el.secretAddress) el.secretAddress.checked = secretAddressChecked;
              showConfirmation();
              if (el.confirm) el.confirm.checked = confirmChecked;
              if (el.dialogClientIdInput) el.dialogClientIdInput.value = dialogClientId;
              show(el.dialogError, messageOf(error));
              (allowAddressEdit ? el.addressInput : el.dialogClientIdInput)?.focus?.();
            } else {
              show(el.error, messageOf(error));
            }
            return;
          }
          await refresh();
          if (canTakeFocus(createdId)) {
            await openConnector(createdId);
            // The page may have moved on while the connector was opened:
            // the failure belongs to the page only while the page still
            // shows it.
            if (state.current === createdId && canTakeFocus(createdId)) show(el.detailError, messageOf(error));
            else show(el.error, messageOf(error));
          } else {
            // The page of another connector, and a review the user is
            // looking at or is approving, are never taken over: the
            // failure is said on the list, and the connector that failed
            // stays saved.
            show(el.error, messageOf(error));
          }
          return;
        }
      } else if (!editing && createdId && presetSetup && (token || (headerName && headerValue))) {
        try {
          await enableAndApproveDefaults(createdId);
          showCatalogTab('connected');
        } catch (error) {
          await refresh();
          if (canTakeFocus(createdId)) {
            await openConnector(createdId);
            // The page may have moved on while the connector was opened:
            // the failure belongs to the page only while the page still
            // shows it.
            if (state.current === createdId && canTakeFocus(createdId)) show(el.detailError, messageOf(error));
            else show(el.error, messageOf(error));
          } else {
            // The page of another connector, and a review the user is
            // looking at or is approving, are never taken over: the
            // failure is said on the list, and the connector that failed
            // stays saved.
            show(el.error, messageOf(error));
          }
          return;
        }
      }
      renderList();
      renderDetail();
    } catch (error) {
      show(el.dialogError, messageOf(error));
    } finally {
      releaseSubmit();
      if (willSignInOAuth) {
        dialogSigningIn = false;
        renderList();
      }
    }
  }

  /**
   * Asks about an address that is not protected, or that points into a
   * network of the user's own.
   *
   * The address is shown with the question, so the user knows what they are
   * agreeing to.
   */
  function showConfirmation() {
    const address = (el.addressInput?.value ?? '').trim();
    const needed = addressNeedsConfirmation(address);
    // The confirmation is for the address that is typed now: another address
    // asks again.
    if (address !== confirmedFor) {
      confirmedFor = address;
      if (el.confirm) el.confirm.checked = false;
    }
    if (el.confirmField) el.confirmField.hidden = !needed;
    if (el.confirmNote) {
      el.confirmNote.hidden = !needed;
      el.confirmNote.textContent = needed ? t('connector.confirmAddressNote', { address }) : '';
    }
    if (!needed && el.confirm) el.confirm.checked = false;
  }

  /** Shows the fields of the sign-in that is chosen. */
  function showKeyFields(bearer) {
    if (el.tokenField) el.tokenField.hidden = !bearer;
    if (el.headersField) el.headersField.hidden = !bearer;
  }

  /**
   * The sign-in with the server is not made in the dialog: the note says
   * where it is asked, so the dialog does not look like a dead end.
   */
  function showOauthNote(oauth) {
    if (el.oauthNote) el.oauthNote.hidden = !oauth;
    if (el.dialogSignIn) el.dialogSignIn.hidden = !oauth || Boolean(state.current);
    if (el.dialogClientIdField) el.dialogClientIdField.hidden = !oauth || Boolean(state.current);
    if (el.dialogSave) el.dialogSave.hidden = Boolean(oauth && presetDraftMode && !state.current);
  }

  /**
   * Says that a key is stored, without showing it.
   *
   * The field itself is hidden and the button replaces it: the key is in the
   * storage of the worker, and the page never holds it.
   */
  function showSaved(input, saved) {
    if (!input) return;
    const field = input.parentNode;
    if (!field) return;
    let line = savedLines.get(input);
    if (!line) {
      line = doc.createElement('span');
      line.className = 'key-saved';
      const mark = doc.createElement('span');
      mark.className = 'key-mark';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '✓';
      const text = doc.createElement('span');
      text.className = 'key-saved-text';
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'ghost key-replace';
      button.addEventListener('click', () => {
        input.hidden = false;
        line.hidden = true;
        input.value = '';
        input.focus();
      });
      line.append(mark, text, button);
      field.append(line);
      savedLines.set(input, { line, text, button });
    }
    const parts = savedLines.get(input);
    parts.text.textContent = t('connector.saved');
    parts.button.textContent = t('connector.replace');
    parts.line.hidden = !saved;
    input.hidden = saved === true;
    input.value = '';
  }

  // --- the local tab of the add dialog ---------------------------------------
  //
  // The ready list offers the well-known servers with the exact version of
  // their package, and a custom command takes anything else. The keys of the
  // variables go in the value fields and never in the arguments: an argument
  // is shown in the card of the user and in the line that runs.
  //
  // The store build has no native host, so it has no local tab at all.
  // @store-strip-start

  /**
   * The tab of the dialog that is open.
   *
   * The import tab is still disabled: it says so instead of pretending.
   */
  function showTab(tab) {
    dialogTab = tab === 'local' ? 'local' : 'website';
    el.tabWebsite?.setAttribute('aria-selected', dialogTab === 'website' ? 'true' : 'false');
    el.tabLocal?.setAttribute('aria-selected', dialogTab === 'local' ? 'true' : 'false');
    if (el.panelWebsite) el.panelWebsite.hidden = dialogTab !== 'website';
    if (local.panel) local.panel.hidden = dialogTab !== 'local';
  }

  /**
   * The ready list, drawn again.
   *
   * Every entry names the exact version of its package: the host never runs
   * an unpinned name.
   */
  function renderPresets() {
    if (!local.presets) return;
    local.presets.replaceChildren(...LOCAL_PRESETS.map((preset) => presetRow(preset)));
  }

  /** One entry of the ready list: its name, its version and its package. */
  function presetRow(preset) {
    const row = doc.createElement('div');
    row.className = 'connector-local-preset';
    const pick = doc.createElement('button');
    pick.type = 'button';
    pick.className = 'connector-local-pick';
    pick.dataset.preset = preset.id;
    const text = doc.createElement('span');
    text.className = 'grow';
    const name = doc.createElement('strong');
    name.textContent = t(preset.labelKey);
    const version = doc.createElement('small');
    version.className = 'muted';
    version.textContent = t('connector.localVersion', { version: preset.version });
    const packageName = doc.createElement('small');
    packageName.className = 'muted';
    packageName.dir = 'ltr';
    packageName.textContent = preset.package;
    const description = doc.createElement('small');
    description.className = 'muted';
    description.textContent = t(`${preset.labelKey}.desc`);
    text.append(name, version, packageName, description);
    pick.append(text);
    pick.addEventListener('click', () => { choosePreset(preset.id); });
    row.append(pick);
    return row;
  }

  /** The user chose an entry of the ready list. */
  function choosePreset(id) {
    chosen = presetById(id);
    fieldValues.clear();
    if (local.custom) local.custom.hidden = true;
    renderPresetFields();
    drawLocalLine();
  }

  /** The fields the chosen entry needs: a folder, a file, a value. */
  function renderPresetFields() {
    if (!local.fields) return;
    if (!chosen) {
      local.fields.replaceChildren();
      return;
    }
    const rows = (chosen.fields ?? []).map((field) => {
      const label = doc.createElement('label');
      label.className = 'field';
      const span = doc.createElement('span');
      span.textContent = fieldLabel(field);
      const input = doc.createElement('input');
      input.type = 'text';
      input.dir = 'ltr';
      input.autocomplete = 'off';
      input.dataset.field = field.name;
      input.value = fieldValues.get(field.name) ?? '';
      input.addEventListener('input', () => {
        fieldValues.set(field.name, input.value);
        drawLocalLine();
      });
      label.append(span, input);
      return label;
    });
    local.fields.replaceChildren(...rows);
  }

  /** The label of a field of the ready list. */
  function fieldLabel(field) {
    if (field?.kind === 'folder') return t('connector.localFolder');
    if (field?.kind === 'file') return t('connector.localFile');
    return t('connector.localValue');
  }

  /** The variables of the custom command, drawn again. */
  function renderVars() {
    if (!local.vars) return;
    local.vars.replaceChildren(...varRows.map((row) => varRow(row)));
  }

  /**
   * One variable of the custom command: its name and its value.
   *
   * The value is a key of the program: it is a field of its own, and it is
   * never shown again.
   */
  function varRow(row) {
    const line = doc.createElement('div');
    line.className = 'connector-local-var';
    const name = doc.createElement('input');
    name.type = 'text';
    name.dir = 'ltr';
    name.autocomplete = 'off';
    name.dataset.var = 'name';
    name.placeholder = t('connector.localVarName');
    name.setAttribute('aria-label', t('connector.localVarName'));
    name.value = row.name ?? '';
    name.addEventListener('input', () => { row.name = name.value; drawLocalLine(); });
    const value = doc.createElement('input');
    value.type = 'password';
    value.dir = 'ltr';
    value.autocomplete = 'off';
    value.dataset.var = 'value';
    value.placeholder = t('connector.localVarValue');
    value.setAttribute('aria-label', t('connector.localVarValue'));
    value.value = row.value ?? '';
    value.addEventListener('input', () => { row.value = value.value; drawLocalLine(); });
    const remove = doc.createElement('button');
    remove.type = 'button';
    remove.className = 'ghost';
    remove.dataset.var = 'remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', t('connector.localVarRemove'));
    remove.addEventListener('click', () => {
      const at = varRows.indexOf(row);
      if (at >= 0) varRows.splice(at, 1);
      renderVars();
      drawLocalLine();
    });
    line.append(name, value, remove);
    // A value that is stored is not shown again: the field says that there is
    // one and offers to replace it.
    showSaved(value, row.saved === true);
    return line;
  }

  /**
   * The program of the local tab, as the user wrote it.
   *
   * A ready entry brings its own command and arguments; a custom command is
   * what the user typed.
   */
  function localDraft() {
    const custom = local.custom ? !local.custom.hidden : false;
    if (!custom) {
      const values = {};
      for (const [name, value] of fieldValues) values[name] = value;
      const command = presetCommand(chosen, values);
      return {
        preset: chosen?.id ?? '',
        command: command.command,
        args: command.args,
        cwd: '',
        envNames: [],
        env: {},
      };
    }
    const envNames = [];
    const env = {};
    for (const row of varRows) {
      const name = String(row.name ?? '').trim();
      // A name without a value is not a variable of the program, unless a
      // value is already stored for it: the worker keeps that value.
      if (!name || (!row.value && !row.saved)) continue;
      envNames.push(name);
      if (row.value) env[name] = row.value;
    }
    return {
      preset: '',
      command: String(local.command?.value ?? '').trim(),
      args: argLines(local.args?.value ?? ''),
      cwd: String(local.cwd?.value ?? '').trim(),
      envNames,
      env,
    };
  }

  /** The arguments of the custom command: one per line. */
  function argLines(text) {
    return String(text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  /**
   * The line that would run, as the user sees it.
   *
   * It is the command and its arguments, in the order the program gets them.
   */
  function drawLocalLine() {
    if (!local.line) return;
    local.line.textContent = commandLine(localDraft());
  }

  /** The line of the command, as a person would write it. */
  function commandLine(draft) {
    return [draft.command, ...draft.args].filter((part) => part !== '').join(' ');
  }

  /**
   * Throws the local form away.
   *
   * The values of the variables are keys of the program: they leave the page
   * with the form.
   */
  function clearLocalForm() {
    chosen = null;
    fieldValues.clear();
    varRows.length = 0;
    if (local.command) local.command.value = '';
    if (local.args) local.args.value = '';
    if (local.cwd) local.cwd.value = '';
    if (local.custom) local.custom.hidden = true;
    renderPresets();
    renderPresetFields();
    renderVars();
    drawLocalLine();
  }

  /** The stored program of a local connector, in the local form. */
  function fillLocalForm(saved) {
    chosen = null;
    fieldValues.clear();
    varRows.length = 0;
    if (local.command) local.command.value = String(saved?.command ?? '');
    if (local.args) local.args.value = (saved?.args ?? []).join('\n');
    if (local.cwd) local.cwd.value = String(saved?.cwd ?? '');
    // The names of the variables are not secrets; their values are, and they
    // are never shown again.
    for (const name of saved?.envNames ?? []) varRows.push({ name: String(name), value: '', saved: true });
    if (local.custom) local.custom.hidden = false;
    renderPresetFields();
    renderVars();
    drawLocalLine();
  }

  /**
   * Saves the local connector the dialog holds.
   *
   * It is saved off and with no approval: the program starts only from the
   * page of the connector, behind the card of the user.
   */
  async function saveLocalDialog() {
    const editing = Boolean(state.current);
    const name = (el.nameInput?.value ?? '').trim();
    const draft = localDraft();
    hide(el.dialogError);
    try {
      if (editing) {
        const answer = await ask('connectors-update', { id: state.current, revision: state.revision, patch: { local: draft } });
        take(answer);
      } else {
        const answer = await ask('connectors-add', { connector: { kind: 'local', name, local: draft } });
        take(answer);
      }
      closeDialog(el.dialog);
      clearLocalForm();
      renderList();
      renderDetail();
    } catch (error) {
      show(el.dialogError, messageOf(error));
    }
  }

  // --- the page of a local connector -----------------------------------------

  /**
   * The state of the program of a local connector, as the worker knows it.
   *
   * The worker holds the program: what it is, whether it runs, and what it
   * wrote to its error output.
   */
  async function refreshLocal() {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector || connector.kind !== 'local') return;
    try {
      const localState = await ask('connectors-local-state', { id: connector.id, sessionId: getSessionId() });
      drawLocal(localState);
    } catch (error) {
      show(local.error, messageOf(error));
    }
  }

  /** Draws what the worker says about the program of a local connector. */
  function drawLocal(localState) {
    if (!localState) return;
    if (local.status) local.status.textContent = localStatusOf(localState);
    if (local.approval) {
      const needs = localState.needsApproval === true;
      local.approval.hidden = !needs;
      local.approval.textContent = needs ? t('connector.localNeedsApproval') : '';
    }
    if (local.start) local.start.hidden = localState.running === true;
    if (local.stop) local.stop.hidden = localState.running !== true;
    if (local.program) {
      const program = String(localState.program ?? '');
      local.program.hidden = !program;
      local.program.textContent = program;
    }
    if (local.hashes) {
      const hashes = hashSummary(localState);
      local.hashes.hidden = !hashes;
      local.hashes.textContent = hashes;
    }
    // The output of the program is text and nothing else: it is shown in a
    // box that cannot be written in.
    if (local.output) local.output.value = String(localState.stderr ?? '');
    if (localState.error) show(local.error, String(localState.error));
    else hide(local.error);
  }

  /** The state of the program, in one line. */
  function localStatusOf(localState) {
    if (localState.running === true) return t('connector.localRunning');
    if (localState.status === 'error') return t('connector.localFailed');
    if (localState.needsApproval === true) return t('connector.localNeedsApproval');
    return t('connector.localNotRunning');
  }

  /** The two hashes of the program, short: a few characters tell two apart. */
  function hashSummary(localState) {
    const program = shortHash(localState.programHash);
    const command = shortHash(localState.commandHash);
    if (!program && !command) return '';
    return t('connector.localHashes', { program, command });
  }

  /** A hash, short. */
  function shortHash(hash) {
    const text = String(hash ?? '');
    if (!text) return '';
    return text.length > 19 ? `${text.slice(0, 19)}…` : text;
  }

  /**
   * Starts the program of a local connector.
   *
   * The click of the user is the only thing that starts it: the worker asks
   * the user in a card of its own, and the program runs only after the
   * answer. A refusal is said in the words of the page.
   */
  async function startLocal() {
    if (!state.current) return;
    hide(local.error);
    if (local.start) local.start.disabled = true;
    try {
      await ask('connectors-local-start', { id: state.current, sessionId: getSessionId() });
      // The list is read again, so the page shows the state of the connector
      // as the worker has it.
      await refresh();
    } catch (error) {
      show(local.error, localMessageOf(error));
    } finally {
      if (local.start) local.start.disabled = false;
      await refreshLocal();
    }
  }

  /** Stops the program of a local connector. */
  async function stopLocal() {
    if (!state.current) return;
    hide(local.error);
    if (local.stop) local.stop.disabled = true;
    try {
      await ask('connectors-local-stop', { id: state.current, sessionId: getSessionId() });
      await refresh();
    } catch (error) {
      show(local.error, localMessageOf(error));
    } finally {
      if (local.stop) local.stop.disabled = false;
      await refreshLocal();
    }
  }

  /** The words of a failure of a local connector. */
  function localMessageOf(error) {
    const key = LOCAL_ERROR_WORDS[error?.code ?? ''];
    if (key) return t(key);
    return error?.message ?? t('connector.errFailed');
  }
  // @store-strip-end

  // --- the review of the list of the tools ----------------------------------

  /** Locks or unlocks the controls of the review while an approval is on its way. */
  function setReviewControlsDisabled(disabled) {
    if (el.reviewApprove) el.reviewApprove.disabled = disabled;
    for (const control of el.reviewTools?.querySelectorAll?.('input, select') ?? []) {
      control.disabled = disabled;
    }
  }

  /**
   * The review of the list of the tools, as the dialog shows it.
   *
   * The dialog holds the list it was opened with, the review id of that list
   * and the signature of it. An approval is sent from this snapshot alone, so
   * a list that comes from the worker in the meantime can never be approved
   * by a click the user made for another one.
   */
  let renderedReview = null;

  /** Opens the review of the list of the tools. */
  function openReview(reviewEntry = state.review) {
    // An approval that is on its way owns the dialog: a list that arrives
    // meanwhile may not redraw what the user is approving, and may not unlock
    // it either.
    if (approvingReview && renderedReview) return;
    const tools = Array.isArray(reviewEntry?.tools) ? reviewEntry.tools : [];
    renderedReview = {
      id: reviewEntry?.id ?? '',
      reviewId: reviewEntry?.reviewId ?? '',
      tools: structuredClone(tools),
      sig: reviewSignatureOf(reviewEntry?.id ?? '', tools),
    };
    reviewing = true;
    approvingReview = false;
    setReviewControlsDisabled(false);
    if (el.reviewTools) el.reviewTools.replaceChildren(...renderedReview.tools.map((tool) => toolRow(tool, true)));
    hide(el.reviewError);
    // A dialog that is open already stays open: drawing the review again is
    // about its tools, and nothing else.
    if (el.reviewDialog?.open === true) el.reviewTitle?.focus?.();
    else openDialog(el.reviewDialog, el.reviewTitle);
  }

  /**
   * The choices the review sends: one for every tool the dialog shows.
   *
   * A tool the user never touched is sent as well, with the mode the dialog
   * drew for it. The worker then never has to guess a mode for a tool of a
   * list that changed, so a mode chosen for an older list cannot come back.
   */
  function reviewChoicesOf(id, tools) {
    const base = { ...choicesOf(tools), ...dirtyChoicesOf(id, tools) };
    const choices = {};
    for (const tool of tools) {
      const key = keyOf(tool);
      const choice = base[key] ?? { enabled: true, access: 'write' };
      const mode = normalizePerm(choice.permission, choice.enabled === true, choice.access);
      choices[key] = {
        enabled: mode !== 'blocked',
        access: mode === 'always-allow' ? 'read' : 'write',
        permission: mode,
      };
    }
    return choices;
  }

  /** Approves the list of the tools that was reviewed. */
  async function approve() {
    if (approvingReview) return;
    // The approval is sent from the list the dialog was opened with, and from
    // nothing else: a list without a review id, or with no tool in it, is not
    // a list the user looked at.
    const snap = renderedReview;
    if (!snap || !snap.id || !snap.reviewId || !Array.isArray(snap.tools) || snap.tools.length === 0) return;
    hide(el.reviewError);
    const id = snap.id;
    const sentChoices = reviewChoicesOf(id, snap.tools);
    // The controls of the review are locked while the answer is on its way:
    // a choice made now would be neither sent nor kept.
    approvingReview = true;
    setReviewControlsDisabled(true);
    try {
      const answer = await ask('connectors-approve', {
        id,
        reviewId: snap.reviewId,
        choices: sentChoices,
      });
      if (renderedReview === snap) {
        reviewing = false;
        renderedReview = null;
        closeDialog(el.reviewDialog);
      }
      dirtyByConnector.delete(id);
      take(answer);
      state.choices = {};
      renderList();
      renderDetail();
      // The list of the tools is asked for again, so the page shows the tools
      // that are approved now.
      await openReviewData(id);
    } catch (error) {
      // The review stays a review: a switch changed now waits for the button.
      if (renderedReview === snap) {
        reviewing = true;
        show(el.reviewError, messageOf(error));
      }
      // The list changed: the tools are asked for again, so the user reviews
      // the list that is there now.
      try {
        const answer = await ask('connectors-review', { id });
        take(answer);
        const tools = reviewByConnector.get(id)?.tools ?? [];
        // The choices the user made for the list that is still there stay for
        // another try; a list that changed takes the choices of the worker.
        const kept = dirtyChoicesOf(id, tools);
        if (renderedReview === snap && state.current === id) {
          state.choices = { ...choicesOf(tools), ...kept };
          renderedReview = {
            id,
            reviewId: reviewByConnector.get(id)?.reviewId ?? '',
            tools: structuredClone(tools),
            sig: reviewSignatureOf(id, tools),
          };
          if (el.reviewTools) el.reviewTools.replaceChildren(...renderedReview.tools.map((tool) => toolRow(tool, true)));
        }
      } catch {
        // The error above says what went wrong.
      }
    } finally {
      approvingReview = false;
      setReviewControlsDisabled(false);
    }
  }

  // --- the removal ----------------------------------------------------------

  /** Asks before a connector is removed. */
  function openRemove(targetId = state.current, opener = el.remove) {
    const id = typeof targetId === 'string' && targetId ? targetId : state.current;
    const connector = state.connectors.find((one) => one.id === id);
    if (!connector) return;
    removeTargetId = connector.id;
    state.opener = opener ?? el.remove;
    if (el.removeText) el.removeText.textContent = t('connector.removeText', { name: connector.name });
    openDialog(el.removeDialog, el.removeConfirm);
  }

  /** Removes the chosen connector (detail page or Unconnected card). */
  async function removeConnector() {
    const id = removeTargetId || state.current;
    if (!id) return;
    try {
      const answer = await ask('connectors-remove', { id, revision: state.revision });
      take(answer);
      removeTargetId = '';
      closeDialog(el.removeDialog);
      disconnectFailedIds.delete(id);
      dirtyByConnector.delete(id);
      queuedSaveIds.delete(id);
      reviewByConnector.delete(id);
      if (state.current === id) {
        state.current = '';
        state.review = null;
        state.choices = {};
        renderList();
        onCloseConnector();
      } else {
        renderList();
      }
    } catch (error) {
      await refresh();
      if (state.current === id) show(el.detailError, messageOf(error));
      else {
        removeTargetId = '';
        closeDialog(el.removeDialog);
        show(el.error, messageOf(error));
      }
    }
  }

  // --- the import of an mcp.json file ---------------------------------------
  //
  // This block stands on its own on purpose: the + menu of the composer
  // (another task) has a file of its own, and the two do not touch each other.
  //
  // The file is read by the worker, which sends back the entries without any
  // secret. The page shows them for review, the user chooses the ones to
  // keep, and the worker saves them: inactive, un-pinned, and with a name no
  // other connector has.
  //
  // The text of the file never stays in the page: it is thrown away when the
  // dialog closes.

  const importButton = $('connectorsImport');
  const importDialog = $('connectorImportDialog');
  const importText = $('connectorImportText');
  const importFile = $('connectorImportFile');
  const importPreviewButton = $('connectorImportPreview');
  const importList = $('connectorImportList');
  const importError = $('connectorImportError');
  const importCancel = $('connectorImportCancel');
  const importCommitButton = $('connectorImportCommit');
  /** The text of the file, while the dialog is open. */
  let importSource = '';
  /** The entries the worker sent, and the ones that may not be saved. */
  let importEntries = [];
  let importRefused = [];
  /** The entries the user chose, by their number in the list. */
  const importChosen = new Set();
  /** The number of the current import: an older answer is dropped. */
  let importRun = 0;
  /** True while the entries are being saved. */
  let importing = false;

  /** The words of a failure of the import. */
  const IMPORT_ERROR_WORDS = {
    empty: 'connector.import.empty',
    'not-json': 'connector.import.notJson',
    'not-object': 'connector.import.notObject',
    'no-servers': 'connector.import.noServers',
    'too-large': 'connector.import.tooLarge',
    'too-many': 'connector.import.tooMany',
    'prototype-key': 'connector.import.prototypeKey',
  };

  /** Opens the dialog of the import. */
  function openImport() {
    state.opener = importButton;
    clearImport();
    hide(importError);
    openDialog(importDialog, importText);
  }

  /** Throws the file away: nothing of it stays in the page. */
  function clearImport() {
    importRun += 1;
    importSource = '';
    importEntries = [];
    importRefused = [];
    importChosen.clear();
    if (importText) importText.value = '';
    if (importFile) importFile.value = '';
    if (importList) importList.replaceChildren();
    if (importCommitButton) importCommitButton.disabled = true;
  }

  /** Asks the worker what the file holds, and draws the entries. */
  async function previewImport() {
    hide(importError);
    const text = importText?.value ?? importSource;
    if (!text.trim()) {
      show(importError, t('connector.import.empty'));
      return;
    }
    importSource = text;
    const run = ++importRun;
    try {
      const answer = await ask('connectors-import-preview', { text: importSource });
      if (run !== importRun) return;
      importEntries = Array.isArray(answer?.entries) ? answer.entries : [];
      importRefused = Array.isArray(answer?.refused) ? answer.refused : [];
      importChosen.clear();
      renderImport();
    } catch (error) {
      if (run !== importRun) return;
      show(importError, importMessageOf(error));
    }
  }

  /** Draws the entries of the file: a box for each, and its problems. */
  function renderImport() {
    if (!importList) return;
    const rows = importEntries.map((entry, index) => importRow(entry, index));
    for (const entry of importRefused) rows.push(refusedRow(entry));
    importList.replaceChildren(...rows);
    if (importCommitButton) importCommitButton.disabled = importing || importChosen.size === 0;
  }

  /**
   * One entry of the file: the box, the name, the address and the problems.
   *
   * The box of an address that needs the user's yes starts unticked: the box
   * is the confirmation the design asks for.
   */
  function importRow(entry, index) {
    const row = doc.createElement('div');
    row.className = 'connector-import-row';
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.dataset.index = String(index);
    box.checked = !hasProblem(entry, 'connector.import.needsConfirmation');
    if (box.checked) importChosen.add(index);
    box.addEventListener('change', () => {
      if (box.checked) importChosen.add(index);
      else importChosen.delete(index);
      if (importCommitButton) importCommitButton.disabled = importing || importChosen.size === 0;
    });
    // The box is named by the connector it chooses.
    box.setAttribute('aria-label', entry.name ?? '');
    const text = doc.createElement('span');
    text.className = 'grow';
    const name = doc.createElement('strong');
    name.textContent = entry.name;
    const meta = doc.createElement('small');
    meta.className = 'muted';
    meta.textContent = `${kindWord(entry.kind)} · ${kindWord(entry.authKind)}`;
    const address = doc.createElement('small');
    address.className = 'muted';
    address.dir = 'ltr';
    address.textContent = entry.address ?? '';
    text.append(name, meta, address);
    for (const problem of entry.problems ?? []) text.append(problemLine(problem));
    row.append(box, text);
    return row;
  }

  /** An entry that may not be saved: its name and the reason. */
  function refusedRow(entry) {
    const row = doc.createElement('div');
    row.className = 'connector-import-row refused';
    const text = doc.createElement('span');
    text.className = 'grow';
    const name = doc.createElement('strong');
    name.textContent = entry.name ?? '';
    text.append(name);
    for (const problem of entry.problems ?? []) text.append(problemLine(problem));
    row.append(text);
    return row;
  }

  /** One problem of an entry, in the language of the page. */
  function problemLine(problem) {
    const line = doc.createElement('small');
    line.className = 'muted connector-import-problem';
    line.textContent = t(problem);
    return line;
  }

  /** The word of a kind of connector, or of a sign-in. */
  function kindWord(kind) {
    if (kind === 'remote') return t('connector.kindRemote');
    if (kind === 'local') return t('connector.kindLocal');
    if (kind === 'bearer') return t('connector.authBearer');
    if (kind === 'headers') return t('connector.authHeaders');
    return t('connector.authNone');
  }

  /** Whether an entry of the file has a problem. */
  function hasProblem(entry, problem) {
    return (entry?.problems ?? []).includes(problem);
  }

  /** Saves the entries the user chose. */
  async function commitImport() {
    hide(importError);
    if (!importSource) {
      show(importError, t('connector.import.empty'));
      return;
    }
    if (importing) return;
    importing = true;
    if (importCommitButton) importCommitButton.disabled = true;
    try {
      const answer = await ask('connectors-import-commit', { text: importSource, keys: [...importChosen] });
      take(answer);
      renderList();
      renderDetail();
      // An entry the store could not save is said, and the file stays so the
      // user can try again.
      const failed = (Array.isArray(answer?.imported) ? answer.imported : []).filter((one) => one?.saved === false);
      if (failed.length) {
        show(importError, `${t('connector.errFailed')} ${failed.map((one) => one.name).join(', ')}`);
        // What was saved is not offered again: only the entries that failed
        // stay selected, so a retry never saves a connector twice.
        const saved = new Set((answer.imported ?? []).map((one, position) => (one?.saved === true ? position : -1)).filter((n) => n >= 0));
        const keys = [...importChosen];
        keys.forEach((key, position) => { if (saved.has(position)) importChosen.delete(key); });
        renderImport();
        return;
      }
      clearImport();
      closeDialog(importDialog);
    } catch (error) {
      show(importError, importMessageOf(error));
    } finally {
      importing = false;
      if (importCommitButton) importCommitButton.disabled = importChosen.size === 0;
    }
  }

  /** The words of a failure of the import. */
  function importMessageOf(error) {
    const key = IMPORT_ERROR_WORDS[error?.code ?? ''];
    if (key) return t(key);
    return messageOf(error);
  }

  importButton?.addEventListener('click', () => { openImport(); });
  importCancel?.addEventListener('click', () => { clearImport(); closeDialog(importDialog); });
  importPreviewButton?.addEventListener('click', () => { previewImport(); });
  importCommitButton?.addEventListener('click', () => { commitImport(); });
  importText?.addEventListener('input', () => {
    importSource = importText.value ?? '';
    // The entries on the screen belong to the text that was read: a new text
    // has to be read again before anything is saved.
    importRun += 1;
    importEntries = [];
    importRefused = [];
    importChosen.clear();
    if (importList) importList.replaceChildren();
    if (importCommitButton) importCommitButton.disabled = true;
  });
  // The dialog may also be closed with the Escape key: the text of the file
  // goes with it.
  importDialog?.addEventListener('close', () => { clearImport(); });
  importFile?.addEventListener('change', async () => {
    const file = importFile.files?.[0];
    if (!file) return;
    // The entries on the screen belong to the file before: they go at once,
    // and an older read that ends later is dropped.
    importRun += 1;
    importEntries = [];
    importRefused = [];
    importChosen.clear();
    if (importList) importList.replaceChildren();
    if (importCommitButton) importCommitButton.disabled = true;
    if (file.size > MAX_IMPORT_BYTES) {
      show(importError, t('connector.import.tooLarge'));
      return;
    }
    try {
      const run = importRun;
      const text = await file.text();
      if (run !== importRun) return;
      importSource = text;
      if (importText) importText.value = text;
      await previewImport();
    } catch {
      show(importError, t('connector.errFailed'));
    }
  });

  // --- the wiring -----------------------------------------------------------

  el.tabConnected?.addEventListener('click', () => { showCatalogTab('connected'); });
  el.tabUnconnected?.addEventListener('click', () => { showCatalogTab('unconnected'); });
  el.add?.addEventListener('click', () => { openAdd(el.add); });
  el.edit?.addEventListener('click', () => { openEdit(); });
  el.disconnect?.addEventListener('click', () => { void disconnectConnector(); });
  el.nameEditBtn?.addEventListener('click', () => {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector || !el.inlineEditor) return;
    const willOpen = el.inlineEditor.hidden !== false;
    el.inlineEditor.hidden = !willOpen;
    if (willOpen) {
      if (el.inlineNameInput) el.inlineNameInput.value = connector.name ?? '';
      if (el.inlineEmailInput) el.inlineEmailInput.value = accountEmailOf(connector);
      // The email the field was opened with, so an untouched field is not
      // written as a choice of the user.
      el.inlineEditor.dataset.initialEmail = String(accountEmailOf(connector) ?? '').trim();
      el.inlineNameInput?.focus?.();
    }
  });
  el.inlineCancel?.addEventListener('click', () => {
    if (el.inlineEditor) el.inlineEditor.hidden = true;
  });
  el.inlineSave?.addEventListener('click', () => {
    if (!state.current) return;
    void saveInlineRename(state.current, el.inlineNameInput?.value ?? '', el.inlineEmailInput?.value ?? '', el.inlineEditor?.dataset?.initialEmail ?? '');
  });
  el.subtabOverview?.addEventListener('click', () => { showDetailSubtab('overview'); });
  el.subtabPermissions?.addEventListener('click', () => { showDetailSubtab('permissions'); });
  el.showAllToolsBtn?.addEventListener('click', () => { showDetailSubtab('permissions'); });
  el.copyUrl?.addEventListener('click', () => {
    const text = el.address?.textContent ?? '';
    if (!text) return;
    void globalThis.navigator?.clipboard?.writeText?.(text)?.then?.(() => {
      if (!el.copyUrl) return;
      el.copyUrl.textContent = t('connector.copied');
      if (copyUrlTimer) clearTimeout(copyUrlTimer);
      copyUrlTimer = setTimeout(() => { if (el.copyUrl) el.copyUrl.textContent = t('connector.copyUrl'); }, 1500);
      copyUrlTimer?.unref?.();
    })?.catch?.(() => {});
  });
  el.readGroupToggle?.addEventListener('click', () => {
    readGroupCollapsed = !readGroupCollapsed;
    renderDetail();
  });
  el.writeGroupToggle?.addEventListener('click', () => {
    writeGroupCollapsed = !writeGroupCollapsed;
    renderDetail();
  });
  el.bulkAll?.addEventListener('change', () => {
    bulkSetAllPermission(el.bulkAll.value);
  });
  el.bulkRead?.addEventListener('change', () => {
    bulkSetGroupPermission('read', el.bulkRead.value);
  });
  el.bulkWrite?.addEventListener('change', () => {
    bulkSetGroupPermission('write', el.bulkWrite.value);
  });
  el.remove?.addEventListener('click', () => { openRemove(); });
  el.removeCancel?.addEventListener('click', () => {
    removeTargetId = '';
    closeDialog(el.removeDialog);
  });
  el.removeDialog?.addEventListener('close', () => { removeTargetId = ''; });
  el.removeConfirm?.addEventListener('click', () => { removeConnector(); });
  el.dialog?.addEventListener('cancel', (event) => {
    // Escape does not dismiss a form whose submit is still in flight.
    if (dialogSubmitting) event.preventDefault();
  });
  el.dialogCancel?.addEventListener('click', () => {
    if (dialogSubmitting) return;
    activePreset = null;
    presetDraftMode = false;
    resetPresetDialogLocks();
    if (el.dialogClientIdInput) el.dialogClientIdInput.value = '';
    closeDialog(el.dialog);
  });
  el.dialog?.addEventListener('close', () => {
    // The event is delivered after the code that closed the dialog has
    // finished. A form that opened again in between - the setup reopened
    // after a sign-in that failed - owns the state now: the cleanup of the
    // form that closed is skipped.
    if (el.dialog?.open === true) return;
    activePreset = null;
    presetDraftMode = false;
    resetPresetDialogLocks();
    if (el.dialogClientIdInput) el.dialogClientIdInput.value = '';
  });
  el.dialogSignIn?.addEventListener('click', () => { void saveDialog(true); });
  el.dialogSave?.addEventListener('click', () => { void saveDialog(false); });
  el.test?.addEventListener('click', () => { testConnector(); });
  el.review?.addEventListener('click', () => { openReview(); });
  el.reviewCancel?.addEventListener('click', () => { reviewing = false; renderedReview = null; closeDialog(el.reviewDialog); });
  // The review may also be closed with the Escape key: the choices of the
  // tools then wait for the next review, and the list the dialog held is gone
  // with it.
  el.reviewDialog?.addEventListener('close', () => { reviewing = false; renderedReview = null; });
  el.reviewApprove?.addEventListener('click', () => { approve(); });
  el.enabled?.addEventListener('change', () => { switchConnector(state.current, el.enabled.checked); });
  el.askEveryCall?.addEventListener('change', () => { setAskEveryCall(el.askEveryCall.checked); });
  el.authType?.addEventListener('change', () => {
    const type = el.authType.value;
    showKeyFields(type === 'bearer' || type === 'headers');
    showOauthNote(type === 'oauth');
  });
  el.addressInput?.addEventListener('input', () => { showConfirmation(); });
  el.signInButton?.addEventListener('click', () => { signInConnector(); });
  el.signOutButton?.addEventListener('click', () => { signOutConnector(); });
  // @store-strip-start
  // The local tab and the page of a local connector.
  el.tabLocal?.addEventListener('click', () => { showTab('local'); drawLocalLine(); });
  local.customBtn?.addEventListener('click', () => {
    chosen = null;
    if (local.custom) local.custom.hidden = false;
    renderPresetFields();
    drawLocalLine();
  });
  local.varAdd?.addEventListener('click', () => {
    varRows.push({ name: '', value: '' });
    renderVars();
  });
  local.command?.addEventListener('input', () => { drawLocalLine(); });
  local.args?.addEventListener('input', () => { drawLocalLine(); });
  local.start?.addEventListener('click', () => { startLocal(); });
  local.stop?.addEventListener('click', () => { stopLocal(); });
  // @store-strip-end

  /** Tests the connection of the connector the page is on. */
  async function testConnector() {
    if (!state.current) return;
    hide(el.detailError);
    if (el.test) el.test.disabled = true;
    try {
      const answer = await ask('connectors-test', { id: state.current });
      take(answer, { keepReview: true });
      renderList();
      renderDetail();
    } catch (error) {
      show(el.detailError, messageOf(error));
    } finally {
      if (el.test) el.test.disabled = false;
    }
  }

  // --- the little helpers ----------------------------------------------------

  /** The words of a failure of the worker. */
  function messageOf(error) {
    const key = ERROR_WORDS[error?.code ?? ''];
    if (key) return t(key);
    return error?.message ?? t('connector.errFailed');
  }

  /** Shows a line of text and keeps it visible. */
  function show(node, text) {
    if (!node) return;
    node.textContent = text;
    node.hidden = false;
  }

  /** Hides a line of text. */
  function hide(node) {
    if (!node) return;
    node.hidden = true;
    node.textContent = '';
  }

  /** Opens a dialog and puts the focus in it. */
  function openDialog(dialog, focus) {
    if (!dialog) return;
    dialog.showModal?.();
    focus?.focus?.();
  }

  /** Closes a dialog and gives the focus back to the button that opened it. */
  function closeDialog(dialog) {
    if (!dialog) return;
    dialog.close?.();
    state.opener?.focus?.();
  }

  return {
    /** Reads the list again: the page shows it when it comes up. */
    refresh,
    /** Opens the page of one connector. */
    openConnector,
    /** Switches the Business Manager catalog tab (connected / unconnected). */
    showCatalogTab,
    /** Switches the detail sub-tab (overview / permissions). */
    showDetailSubtab,
    /** The list as the page knows it. */
    state,
  };
}
