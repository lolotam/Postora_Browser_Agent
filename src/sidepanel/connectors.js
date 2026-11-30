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
import { MAX_IMPORT_BYTES } from '../connectors/import.js';
import { CONFIRM_ANSWER, CONFIRM_QUESTION, CONFIRM_READY } from '../background/connector-confirm.js';
// @store-strip-start
import { LOCAL_PRESETS, presetById, presetCommand } from '../connectors/presets.js';
// @store-strip-end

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
  'needs-approval': 'connector.errNeedsApproval',
  'not-oauth': 'connector.errNotOauth',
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
    empty: $('connectorsEmpty'),
    error: $('connectorsError'),
    add: $('connectorsAdd'),
    sum: $('sumConnectors'),
    // The page of one connector.
    name: $('connectorName'),
    address: $('connectorAddress'),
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
    tools: $('connectorTools'),
    toolsNote: $('connectorToolsNote'),
    review: $('connectorReview'),
    // The dialog that adds and changes a connector.
    dialog: $('connectorDialog'),
    dialogTitle: $('connectorDialogTitle'),
    dialogError: $('connectorDialogError'),
    dialogCancel: $('connectorDialogCancel'),
    dialogSave: $('connectorDialogSave'),
    nameInput: $('connectorNameInput'),
    addressInput: $('connectorAddressInput'),
    authType: $('connectorAuthType'),
    tokenField: $('connectorTokenField'),
    tokenInput: $('connectorTokenInput'),
    headersField: $('connectorHeadersField'),
    headerName: $('connectorHeaderName'),
    headerValue: $('connectorHeaderValue'),
    secretAddress: $('connectorSecretAddress'),
    confirmField: $('connectorConfirmField'),
    confirm: $('connectorConfirm'),
    confirmNote: $('connectorConfirmNote'),
    oauthNote: $('connectorOauthNote'),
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
  // The address the confirmation box was last asked about.
  let confirmedFor = '';
  // The connector a sign-in is running for. A sign-in is started by the user
  // and runs until the worker answers.
  let signing = '';
  // The port the worker asks its questions on. It is opened for a sign-in and
  // closed when the sign-in is over.
  let confirmPort = null;
  // The button the question was asked from, so the focus goes back to it.
  let confirmOpener = null;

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

  /** Reads the list of the worker and draws it. */
  async function refresh() {
    try {
      const answer = await ask('connectors-list');
      take(answer);
      renderList();
      renderDetail();
      hide(el.error);
    } catch (error) {
      show(el.error, messageOf(error));
    }
  }

  /** Takes what the worker answered: the revision and the list. */
  function take(answer, { keepReview = false } = {}) {
    if (Number.isSafeInteger(answer?.revision)) state.revision = answer.revision;
    if (Array.isArray(answer?.connectors)) state.connectors = answer.connectors;
    const found = answer?.connector ?? null;
    // A review that is open is the one the user is looking at: an answer that
    // comes in meanwhile does not replace it.
    if (found && found.id && !(keepReview && reviewing)) {
      state.review = { id: found.id, reviewId: answer.reviewId ?? found.reviewId ?? '', tools: found.tools ?? [] };
      state.choices = choicesOf(found.tools ?? []);
    }
  }

  /** Draws the rows of the connectors. */
  function renderList() {
    if (!el.list) return;
    const rows = state.connectors.map((connector) => connectorRow(connector));
    el.list.replaceChildren(...rows);
    if (el.empty) el.empty.hidden = state.connectors.length > 0;
    if (el.sum) el.sum.textContent = t('sum.connectors', { n: state.connectors.length });
  }

  /** One row of the list: the name, the state and the switch. */
  function connectorRow(connector) {
    const row = doc.createElement('div');
    row.className = 'connector-row';
    row.dataset.connector = connector.id;

    const open = doc.createElement('button');
    open.type = 'button';
    open.className = 'connector-row-open grow';
    open.dataset.connector = connector.id;
    open.addEventListener('click', () => { openConnector(connector.id, open); });

    const dot = doc.createElement('span');
    dot.className = `connector-dot ${connector.enabled ? 'on' : 'off'}`;
    dot.setAttribute('aria-hidden', 'true');

    const text = doc.createElement('span');
    text.className = 'grow';
    const name = doc.createElement('strong');
    name.textContent = connector.name;
    const status = doc.createElement('small');
    status.textContent = statusOf(connector);
    text.append(name, status);

    open.append(dot, text);

    const toggle = doc.createElement('label');
    toggle.className = 'check switch';
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = connector.enabled === true;
    box.dataset.connector = connector.id;
    box.addEventListener('change', () => { switchConnector(connector.id, box.checked); });
    toggle.append(box);

    row.append(open, toggle);
    return row;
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

  /** Draws the page of the connector the page is on. */
  function renderDetail() {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector || !el.name) return;
    el.name.textContent = connector.name;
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
    if (el.enabled) el.enabled.checked = connector.enabled === true;
    if (el.askEveryCall) el.askEveryCall.checked = connector.askEveryCall === true;
    if (el.signIn) el.signIn.textContent = signInOf(connector);
    if (el.signInRow) el.signInRow.hidden = connector.authType !== 'oauth';
    renderSignIn(connector);
    const tools = state.review?.tools ?? [];
    if (el.tools) el.tools.replaceChildren(...tools.map((tool) => toolRow(tool, false)));
    if (el.toolsNote) {
      el.toolsNote.textContent = tools.length ? t('connector.readMarkNote') : t('connector.toolsEmpty');
    }
    if (el.review) el.review.hidden = !tools.length;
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
    if (connector.authType === 'oauth') return t('connector.authOauth');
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
   * One tool of the list: its name, its switch, the mark that it only reads
   * and the hint the server gave about it.
   *
   * The hint is a suggestion: the mark is the user's own, and it is never set
   * by the hint alone.
   */
  function toolRow(tool, inReview) {
    const row = doc.createElement('div');
    row.className = 'connector-tool';
    row.dataset.tool = keyOf(tool);
    const choice = choiceOf(tool);

    const head = doc.createElement('div');
    head.className = 'row between';
    const name = doc.createElement('strong');
    name.textContent = tool.name;
    const toggle = doc.createElement('label');
    toggle.className = 'check switch';
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = choice.enabled === true;
    box.dataset.tool = keyOf(tool);
    box.dataset.field = 'enabled';
    box.addEventListener('change', () => { choose(tool, 'enabled', box.checked); });
    toggle.append(box);
    head.append(name, toggle);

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
    markBox.addEventListener('change', () => { choose(tool, 'access', markBox.checked); });
    const markText = doc.createElement('span');
    markText.textContent = t('connector.readsOnly');
    mark.append(markBox, markText);
    foot.append(mark);
    if (tool.hint === true) {
      const hint = doc.createElement('small');
      hint.className = 'muted';
      hint.textContent = t('connector.hintReadsOnly');
      foot.append(hint);
    }

    row.append(head, description, foot);
    if (inReview) row.className = 'connector-tool review';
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
      choices[keyOf(tool)] = { enabled: tool.enabled === true, access: tool.access === 'read' ? 'read' : 'write' };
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
      return { enabled: tool.enabled === true, access: tool.access === 'read' ? 'read' : 'write' };
    }
    return { enabled: true, access: 'write' };
  }

  /**
   * One choice of the user.
   *
   * On the page of the connector the choice is saved at once, with the review
   * id of the list that is on the screen. In the review the choice waits for
   * the button that approves the list.
   */
  function choose(tool, field, value) {
    const key = keyOf(tool);
    const current = choiceOf(tool);
    state.choices[key] = { ...current, [field]: field === 'access' ? (value ? 'read' : 'write') : value === true };
    if (reviewing) return;
    // A list that was not approved is approved only in the review, where the
    // user sees the whole list: one switch never approves the others.
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector?.approved) {
      openReview();
      return;
    }
    saveChoices();
  }

  /** Saves the choices of the tools, with the review id of the list. */
  async function saveChoices() {
    if (!state.current) return;
    hide(el.detailError);
    try {
      const answer = await ask('connectors-approve', {
        id: state.current,
        reviewId: state.review?.reviewId ?? '',
        choices: state.choices,
      });
      take(answer);
      state.choices = {};
      renderList();
      renderDetail();
      // The list is asked for again, so the page holds a review id of its own
      // for the next change.
      await openReviewData();
    } catch (error) {
      show(el.detailError, messageOf(error));
      // The list may have changed: the page asks for it again, so the user
      // sees what is there now.
      await openReviewData();
    }
  }

  /** Asks the worker for the list of the tools again. */
  async function openReviewData() {
    try {
      const answer = await ask('connectors-review', { id: state.current });
      take(answer);
      renderDetail();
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
      // tools the page showed are gone with it.
      if (!enabled && state.review?.id === id) {
        state.review = null;
        state.choices = {};
      }
      renderList();
      renderDetail();
    } catch (error) {
      // The list is read again, so the switch shows what is stored now; the
      // failure is said after that, not before.
      await refresh();
      show(el.error, messageOf(error));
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
    if (!state.current) return;
    const id = state.current;
    hide(el.detailError);
    const clientId = (el.clientIdInput?.value ?? '').trim();
    signing = id;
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

  /** Opens the dialog that adds a connector. */
  function openAdd() {
    state.current = '';
    state.opener = el.add;
    if (el.dialogTitle) el.dialogTitle.textContent = t('connector.addTitle');
    if (el.nameInput) el.nameInput.value = '';
    if (el.addressInput) el.addressInput.value = '';
    if (el.authType) el.authType.value = 'none';
    if (el.tokenInput) el.tokenInput.value = '';
    if (el.headerName) el.headerName.value = '';
    if (el.headerValue) el.headerValue.value = '';
    if (el.secretAddress) el.secretAddress.checked = false;
    if (el.confirm) el.confirm.checked = false;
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

  /** Opens the dialog that changes a connector. */
  function openEdit() {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector) return;
    state.opener = el.edit;
    if (el.dialogTitle) el.dialogTitle.textContent = t('connector.editTitle');
    if (el.nameInput) el.nameInput.value = connector.name;
    if (el.addressInput) el.addressInput.value = connector.address;
    if (el.authType) el.authType.value = connector.authType;
    if (el.tokenInput) el.tokenInput.value = '';
    if (el.headerName) el.headerName.value = '';
    if (el.headerValue) el.headerValue.value = '';
    if (el.secretAddress) el.secretAddress.checked = connector.addressSecret === true;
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
  async function saveDialog() {
    const editing = Boolean(state.current);
    const name = (el.nameInput?.value ?? '').trim();
    const address = (el.addressInput?.value ?? '').trim();
    const authType = el.authType?.value ?? 'none';
    const token = (el.tokenInput?.value ?? '').trim();
    const headerName = (el.headerName?.value ?? '').trim();
    const headerValue = (el.headerValue?.value ?? '').trim();
    hide(el.dialogError);
    // @store-strip-start
    // A local connector is saved with its program: it is saved off, and with
    // no approval. The program starts later, from its own page.
    if (dialogTab === 'local') {
      await saveLocalDialog();
      return;
    }
    // @store-strip-end
    try {
      if (editing) {
        const patch = {};
        if (name) patch.name = name;
        // The address the page shows has no query: an address that changed is
        // sent whole, and one that did not change is left alone.
        const known = state.connectors.find((one) => one.id === state.current);
        if (address && address !== (known?.address ?? '')) {
          patch.address = address;
          patch.secretAddress = el.secretAddress?.checked === true;
          // An address that is not protected is used only when the user said
          // so, here as when the connector is added.
          patch.confirmed = el.confirm?.checked === true;
        }
        if (authType) patch.authType = authType;
        if (token) patch.token = token;
        if (headerName && headerValue) patch.headers = { [headerName]: headerValue };
        const answer = await ask('connectors-update', { id: state.current, revision: state.revision, patch });
        take(answer);
      } else {
        const connector = { name, address, authType, secretAddress: el.secretAddress?.checked === true };
        if (token) connector.token = token;
        if (headerName && headerValue) connector.headers = { [headerName]: headerValue };
        // An address that is not protected is used only when the user said so.
        connector.confirmed = el.confirm?.checked === true;
        const answer = await ask('connectors-add', { connector });
        take(answer);
      }
      closeDialog(el.dialog);
      // Nothing the user typed stays in the page: not the key, and not an
      // address that may hold a secret.
      if (el.tokenInput) el.tokenInput.value = '';
      if (el.headerValue) el.headerValue.value = '';
      if (el.headerName) el.headerName.value = '';
      if (el.addressInput) el.addressInput.value = '';
      if (el.confirm) el.confirm.checked = false;
      if (el.secretAddress) el.secretAddress.checked = false;
      renderList();
      renderDetail();
    } catch (error) {
      show(el.dialogError, messageOf(error));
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

  /** Opens the review of the list of the tools. */
  function openReview() {
    const tools = state.review?.tools ?? [];
    reviewing = true;
    if (el.reviewTools) el.reviewTools.replaceChildren(...tools.map((tool) => toolRow(tool, true)));
    hide(el.reviewError);
    openDialog(el.reviewDialog, el.reviewTitle);
  }

  /** Approves the list of the tools that was reviewed. */
  async function approve() {
    hide(el.reviewError);
    const id = state.current;
    try {
      const answer = await ask('connectors-approve', {
        id,
        reviewId: state.review?.reviewId ?? '',
        choices: state.choices,
      });
      reviewing = false;
      take(answer);
      state.choices = {};
      closeDialog(el.reviewDialog);
      renderList();
      renderDetail();
      // The list of the tools is asked for again, so the page shows the tools
      // that are approved now.
      await openReviewData();
    } catch (error) {
      // The review stays a review: a switch changed now waits for the button.
      reviewing = true;
      show(el.reviewError, messageOf(error));
      // The list changed: the tools are asked for again, so the user reviews
      // the list that is there now.
      try {
        const answer = await ask('connectors-review', { id });
        take(answer);
        state.choices = choicesOf(state.review?.tools ?? []);
        if (el.reviewTools) el.reviewTools.replaceChildren(...(state.review?.tools ?? []).map((tool) => toolRow(tool, true)));
      } catch {
        // The error above says what went wrong.
      }
    }
  }

  // --- the removal ----------------------------------------------------------

  /** Asks before a connector is removed. */
  function openRemove() {
    const connector = state.connectors.find((one) => one.id === state.current);
    if (!connector) return;
    state.opener = el.remove;
    if (el.removeText) el.removeText.textContent = t('connector.removeText', { name: connector.name });
    openDialog(el.removeDialog, el.removeConfirm);
  }

  /** Removes the connector the page is on. */
  async function removeConnector() {
    if (!state.current) return;
    try {
      const answer = await ask('connectors-remove', { id: state.current, revision: state.revision });
      take(answer);
      closeDialog(el.removeDialog);
      state.current = '';
      state.review = null;
      state.choices = {};
      renderList();
      onCloseConnector();
    } catch (error) {
      await refresh();
      show(el.detailError, messageOf(error));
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

  el.add?.addEventListener('click', () => { openAdd(); });
  el.edit?.addEventListener('click', () => { openEdit(); });
  el.remove?.addEventListener('click', () => { openRemove(); });
  el.removeCancel?.addEventListener('click', () => { closeDialog(el.removeDialog); });
  el.removeConfirm?.addEventListener('click', () => { removeConnector(); });
  el.dialogCancel?.addEventListener('click', () => { closeDialog(el.dialog); });
  el.dialogSave?.addEventListener('click', () => { saveDialog(); });
  el.test?.addEventListener('click', () => { testConnector(); });
  el.review?.addEventListener('click', () => { openReview(); });
  el.reviewCancel?.addEventListener('click', () => { reviewing = false; closeDialog(el.reviewDialog); });
  // The review may also be closed with the Escape key: the choices of the
  // tools then wait for the next review.
  el.reviewDialog?.addEventListener('close', () => { reviewing = false; });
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
    /** The list as the page knows it. */
    state,
  };
}
