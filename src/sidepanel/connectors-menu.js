// The Connectors part of the `+` menu of the composer.
//
// The menu shows the connectors the user configured: the name, the kind and the
// state of each one. Every row carries two controls, and they are two
// different things:
//
//   - the checkbox attaches the connector to this chat. It is a hint and
//     nothing more: the agent may call any active connector, attached or not.
//   - the switch turns the connector on or off, everywhere. It is the same
//     state as the switch of the Settings page and the same write: it goes
//     through the worker with the revision the menu read, so a panel that
//     holds an old revision is refused instead of undoing another panel.
//
// The attached set belongs to the chat it was made in: it is kept with that
// chat's draft and it is never copied to another chat. The chips above the
// text box show it, and every chip can be removed with the keyboard alone.
//
// An off connector cannot be attached, so attaching one asks first whether it
// should be turned on.
//
// The words it asks for, so both languages can be written once:
//
//   composer.connectors        the row of the menu
//   composer.connectorsTitle   the heading of the list
//   composer.connectorsEmpty   the line when there is no connector
//   composer.connectorsHint    the line that says what attaching is
//   composer.connectorsManage  the row that opens the Settings page
//   composer.connectorRemote   the kind of a remote connector
//   composer.connectorLocal    the kind of a local connector
//   composer.connectorAttach   the checkbox that attaches a connector
//   composer.connectorActive   the switch that turns a connector on
//   composer.connectorRemove   the button that removes a chip
//   composer.connectorAskTitle the question of an off connector
//   composer.connectorAskText  what the question says
//   composer.connectorAskOn    the button that turns it on
//   composer.connectorAskNo    the button that cancels
//
// The words of the state of a connector are the ones of the Settings page, so
// both places say the same thing about the same connector.

/** The failures of the worker, and the words the menu says for them. */
const ERROR_WORDS = {
  conflict: 'connector.errConflict',
  'not-found': 'connector.errFailed',
  incomplete: 'connector.errFailed',
  inert: 'connector.errFailed',
  'duplicate-name': 'connector.errDuplicateName',
};

/**
 * The Connectors list of the `+` menu.
 *
 * The panel hands it the document, the way it asks the worker and the way it
 * says things; the menu decides nothing about the connectors themselves.
 */
export function createConnectorsMenu({
  document: doc = globalThis.document,
  request,
  t = (key) => key,
  getSessionId = () => '',
  onManage = () => {},
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const ask = typeof request === 'function' ? request : async () => { throw new Error('no worker'); };

  const el = {
    // The list inside the `+` menu.
    panel: $('connectorsMenu'),
    main: $('composerPlusMain'),
    list: $('connectorsMenuList'),
    empty: $('connectorsMenuEmpty'),
    hint: $('connectorsMenuHint'),
    error: $('connectorsMenuError'),
    manage: $('connectorsMenuManage'),
    // The question that asks to turn an off connector on.
    ask: $('connectorsMenuAsk'),
    askTitle: $('connectorsMenuAskTitle'),
    askText: $('connectorsMenuAskText'),
    askOn: $('connectorsMenuAskOn'),
    askNo: $('connectorsMenuAskNo'),
    // The chips above the text box.
    chips: $('connectorChips'),
    sum: $('sumConnectors'),
  };

  /** What the menu knows now. */
  const state = {
    /** The revision of the list the menu read. */
    revision: 0,
    /** The connectors as the worker shows them. */
    connectors: [],
    /** The connector the menu is asking to turn on, if any. */
    asking: '',
    // The chat the question was asked in: the answer attaches there.
    askingChat: '',
    /** The list has been read at least once. */
    loaded: false,
  };

  /**
   * The ids attached to each chat.
   *
   * A set belongs to one chat and to no other: it is kept with the chat's
   * draft, and a new chat starts without it.
   */
  const attachedByChat = new Map();

  // --- the list of the connectors -------------------------------------------

  /** Reads the list of the worker and draws it. */
  async function refresh() {
    try {
      const answer = await ask('connectors-list');
      take(answer);
      hide(el.error);
    } catch (error) {
      show(el.error, messageOf(error));
    }
    render();
    renderChips();
    return state.connectors;
  }

  /** Takes what the worker answered: the revision and the list. */
  function take(answer) {
    // An answer older than what the menu already has is not taken: a late
    // reply never undoes a newer broadcast.
    if (Number.isSafeInteger(answer?.revision) && answer.revision < state.revision) return;
    if (Number.isSafeInteger(answer?.revision)) state.revision = answer.revision;
    if (Array.isArray(answer?.connectors)) {
      state.connectors = answer.connectors.filter((one) => !isUnconnectedOAuthDraft(one));
    }
    state.loaded = true;
    pruneAttached();
  }

  /** A saved OAuth connector that never signed in is a draft, not a choice for the menu. */
  function isUnconnectedOAuthDraft(connector) {
    return connector?.enabled !== true
      && connector?.authType === 'oauth'
      && connector?.auth?.signedIn !== true
      && connector?.auth?.signedOut !== true
      && connector?.pinned !== true
      && connector?.approved !== true;
  }

  /**
   * Takes a state the worker broadcast: a connector that was switched
   * somewhere else is drawn as it is now, and one that was removed is not
   * attached any more.
   */
  function applyState(answer) {
    if (!answer || !Array.isArray(answer.connectors)) return;
    take(answer);
    render();
    renderChips();
  }

  /**
   * Forgets the ids of the connectors that are gone, and of the ones that are
   * off: an off connector cannot be attached.
   */
  function pruneAttached() {
    const known = new Map(state.connectors.map((one) => [one.id, one]));
    for (const set of attachedByChat.values()) {
      for (const id of [...set]) {
        const connector = known.get(id);
        if (!connector || connector.enabled !== true) set.delete(id);
      }
    }
  }

  /** Draws the rows of the connectors. */
  function render() {
    // The group is named for the screen reader, and the name follows the
    // language of the panel.
    el.panel?.setAttribute('aria-label', t('composer.connectorsTitle'));
    if (el.sum && state.loaded) {
      const activeCount = state.connectors.filter((one) => one.enabled === true).length;
      el.sum.textContent = t('sum.connectors', { n: activeCount });
    }
    if (!el.list) return;
    el.list.replaceChildren(...state.connectors.map(row));
    if (el.empty) el.empty.hidden = !state.loaded || state.connectors.length > 0;
    if (el.hint) el.hint.hidden = state.connectors.length === 0;
  }

  /**
   * One row of the list: the name, the kind, the state, the checkbox that
   * attaches it and the switch that turns it on.
   *
   * The name is text, never markup: it is the user's own label, and it may
   * hold anything a file brought with it.
   */
  function row(connector) {
    const li = doc.createElement('li');
    li.className = 'connector-menu-row';
    // The list is a menu: the row itself is nothing, the checkbox and the
    // switch inside it are the controls.
    li.setAttribute('role', 'none');
    li.dataset.connector = connector.id;

    const attach = doc.createElement('button');
    attach.type = 'button';
    attach.className = 'connector-menu-attach grow';
    attach.setAttribute('role', 'menuitemcheckbox');
    attach.setAttribute('aria-checked', String(isAttached(connector.id)));
    attach.setAttribute('aria-label', t('composer.connectorAttach', { name: connector.name }));
    attach.dataset.connector = connector.id;

    const check = doc.createElement('span');
    check.className = 'connector-menu-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = '✓';

    const text = doc.createElement('span');
    text.className = 'grow';
    const name = doc.createElement('strong');
    name.textContent = connector.name;
    const status = doc.createElement('small');
    status.textContent = statusOf(connector);
    text.append(name, status);

    attach.append(check, text);
    attach.addEventListener('click', () => { toggleAttach(connector.id); });

    const toggle = doc.createElement('label');
    toggle.className = 'check switch';
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = connector.enabled === true;
    box.dataset.connector = connector.id;
    box.setAttribute('aria-label', t('composer.connectorActive', { name: connector.name }));
    box.addEventListener('change', () => { switchConnector(connector.id, box.checked); });
    toggle.append(box);

    li.append(attach, toggle);
    return li;
  }

  /** The state of a connector, in one line: its kind and where it stands. */
  function statusOf(connector) {
    const kind = connector.kind === 'local' ? t('composer.connectorLocal') : t('composer.connectorRemote');
    return `${kind} · ${stateWord(connector)}`;
  }

  /** Where a connector stands, in the words of the Settings page. */
  function stateWord(connector) {
    if (connector.toolsChanged) return t('connector.statusChanged');
    if (connector.status === 'error') return t('connector.statusError');
    if (!connector.enabled) return t('connector.statusOff');
    if (connector.approved) return t('connector.statusReady', { n: connector.toolCount });
    if (connector.status === 'review') return t('connector.statusReview');
    return t('connector.statusIdle');
  }

  // --- attaching ------------------------------------------------------------

  /** The ids attached to this chat. */
  function attachedIds() {
    return [...setOf(chatId())];
  }

  /** The set of one chat, made when it is asked for. */
  function setOf(chat) {
    const key = chat || '';
    let set = attachedByChat.get(key);
    if (!set) {
      set = new Set();
      attachedByChat.set(key, set);
    }
    return set;
  }

  /** The chat the menu is about. */
  function chatId() {
    const id = getSessionId();
    return typeof id === 'string' ? id : '';
  }

  /** Whether a connector is attached to this chat. */
  function isAttached(id) {
    return setOf(chatId()).has(id);
  }

  /**
   * Attaches a connector to this chat, or detaches it.
   *
   * An off connector cannot be attached: the user is asked first whether it
   * should be turned on, and nothing is written before the answer.
   */
  function toggleAttach(id) {
    const connector = state.connectors.find((one) => one.id === id);
    if (!connector) return;
    if (isAttached(id)) {
      setOf(chatId()).delete(id);
      render();
      renderChips();
      return;
    }
    if (connector.enabled !== true) {
      askToTurnOn(connector);
      return;
    }
    setOf(chatId()).add(id);
    render();
    renderChips();
  }

  /** Attaches a connector to this chat. */
  function attach(id) {
    attachTo(chatId(), id);
  }

  /** Attaches a connector to a chat; one that is gone or off is not attached. */
  function attachTo(chat, id) {
    const connector = state.connectors.find((one) => one.id === id);
    if (!connector || connector.enabled !== true) return;
    const set = setOf(chat);
    if (set.has(id)) return;
    set.add(id);
    render();
    renderChips();
  }

  /** Detaches a connector from this chat. */
  function detach(id) {
    if (!isAttached(id)) return;
    setOf(chatId()).delete(id);
    render();
    renderChips();
  }

  /** Asks whether an off connector should be turned on. */
  function askToTurnOn(connector) {
    state.asking = connector.id;
    state.askingChat = chatId();
    if (el.ask) el.ask.hidden = false;
    if (el.askTitle) el.askTitle.textContent = t('composer.connectorAskTitle', { name: connector.name });
    if (el.askText) el.askText.textContent = t('composer.connectorAskText');
    el.askOn?.focus?.();
  }

  /** Closes the question without changing anything. */
  function closeAsk() {
    state.asking = '';
    if (el.ask) el.ask.hidden = true;
  }

  /**
   * Turns the connector on and attaches it.
   *
   * The switch goes through the worker like every other change, so the
   * revision the menu read is the one that is written against.
   */
  async function turnOnAndAttach() {
    const id = state.asking;
    const chat = state.askingChat;
    if (!id) return;
    closeAsk();
    const answer = await switchConnector(id, true);
    // The connector is attached to the chat the question was asked in, even if
    // the user moved to another chat meanwhile.
    if (answer) attachTo(chat, id);
  }

  // --- the switch -----------------------------------------------------------

  /**
   * Turns a connector on or off, everywhere.
   *
   * The write is the one of the Settings page: the same message, the same
   * store write and the same revision check, so both places show the same
   * state and neither undoes the other.
   */
  async function switchConnector(id, enabled) {
    hide(el.error);
    try {
      const answer = await ask('connectors-update', { id, revision: state.revision, patch: { enabled: enabled === true } });
      take(answer);
      render();
      renderChips();
      return answer;
    } catch (error) {
      // The list is read again, so the switch shows what is stored now; the
      // failure is said after that, not before.
      await refresh();
      show(el.error, messageOf(error));
      return null;
    }
  }

  // --- the chips ------------------------------------------------------------

  /** Draws the chips of the connectors attached to this chat. */
  function renderChips() {
    if (!el.chips) return;
    const ids = attachedIds();
    const known = new Map(state.connectors.map((one) => [one.id, one]));
    el.chips.replaceChildren(...ids.map((id) => {
      const connector = known.get(id);
      const name = connector?.name ?? id;
      const li = doc.createElement('li');
      const label = doc.createElement('span');
      label.className = 'text';
      label.textContent = name;
      const remove = doc.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      const words = t('composer.connectorRemove', { name });
      remove.title = words;
      remove.setAttribute('aria-label', words);
      remove.addEventListener('click', () => { detach(id); });
      li.append(label, remove);
      return li;
    }));
    el.chips.hidden = ids.length === 0;
  }

  // --- the list inside the menu ---------------------------------------------

  /** Shows the list of the connectors and puts the focus on its first row. */
  function openList() {
    if (el.main) el.main.hidden = true;
    if (el.panel) el.panel.hidden = false;
    focusables()[0]?.focus?.();
  }

  /** Shows the rows of the menu again. */
  function closeList() {
    closeAsk();
    if (el.panel) el.panel.hidden = true;
    if (el.main) el.main.hidden = false;
  }

  /** The rows of the list that can take the focus. */
  function focusables() {
    if (!el.list) return [];
    return [...el.list.querySelectorAll('button, input')].filter((node) => !node.disabled);
  }

  /**
   * Moves the focus inside the list, so the whole list is reachable with the
   * keyboard alone.
   */
  function moveFocus(step) {
    const rows = focusables();
    if (!rows.length) return;
    const at = rows.indexOf(doc.activeElement);
    const next = at === -1 ? (step > 0 ? 0 : rows.length - 1) : (at + step + rows.length) % rows.length;
    rows[next]?.focus?.();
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

  // --- the wiring -----------------------------------------------------------

  el.askOn?.addEventListener?.('click', () => { turnOnAndAttach(); });
  el.askNo?.addEventListener?.('click', () => { closeAsk(); });
  el.manage?.addEventListener?.('click', () => { onManage(); });

  return {
    /** Reads the list again and draws it. */
    refresh,
    /** Takes a state the worker broadcast. */
    applyState,
    /** Draws the list and the chips again. */
    render,
    /** Draws the chips of this chat again. */
    renderChips,
    /** Shows the list of the connectors inside the menu. */
    openList,
    /** Shows the rows of the menu again. */
    closeList,
    /** The ids attached to this chat. */
    attachedIds,
    /** Attaches a connector to this chat. */
    attach,
    /** Detaches a connector from this chat. */
    detach,
    /** The connectors that are on: the names the `@` offers. */
    activeConnectors: () => state.connectors.filter((one) => one.enabled === true),
    /** Whether any connector is on: the `@` then has something to offer. */
    hasActiveConnectors: () => state.connectors.some((one) => one.enabled === true),
    /** The connectors as the menu knows them. */
    connectors: () => [...state.connectors],
    /** The revision the menu read. */
    revision: () => state.revision,
    /** Moves the focus inside the list. */
    moveFocus,
  };
}
