import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { speechLocale } from '../src/voice/transcription.js';
import { translateFor } from '../src/sidepanel/i18n.js';

// Execute the actual panel send functions with a mocked port boundary. This
// verifies returned promises and session/cancellation behavior, not source text.
const source = fs.readFileSync(new URL('../src/sidepanel/panel.js', import.meta.url), 'utf8');
// The approvals have their own section between the send and the event handler.
const send = source.slice(source.indexOf('async function send('), source.indexOf('\n// ---------- approvals ----------'));
const composer = source.slice(source.indexOf('function submitComposer('), source.indexOf("\n$('composer').addEventListener"));
const voiceMessage = source.slice(source.indexOf('function sendVoiceMessage('), source.indexOf("\n$('composer').addEventListener"));
const voiceCommand = source.slice(source.indexOf('async function runVoiceCommand('), source.indexOf('\n/** The fast layer runs the command itself'));
const fastCommand = source.slice(source.indexOf('async function runFastVoiceCommand('), source.indexOf("\n/** The name of a step, in the panel"));
const questionSource = source.slice(source.indexOf('function showPendingQuestion('), source.indexOf('\nfunction setRunning('));
const optionSource = source.slice(source.indexOf('function answerWithOption('), source.indexOf('\nfunction showPendingQuestion('));
const chatSource = source.slice(source.indexOf('function closeVoice('), source.indexOf('\n// ---------- the commands ----------'));
const finishTaskSource = source.slice(source.indexOf('function finishVoiceTask('), source.indexOf('\nfunction cancelVoiceTask('));
const connectSource = source.slice(source.indexOf('function connect('), source.indexOf('\n// Picking the session'));

function panel({ postMessage = () => {}, picking = null, attached = [] } = {}) {
  const elements = new Map();
  const context = vm.createContext({
    Promise, DOMException, speechLocale,
    picking, sessionId: 'original', port: { postMessage },
    attachments: [], settings: {}, ui: { running: false, question: null, questionId: 0, answering: null },
    voiceViewToken: 0, voiceController: null, voiceApproval: null,
    syncHeaderContext() {}, placeApprovals() {},
    $: (id) => {
      if (!elements.has(id)) elements.set(id, { hidden: false, textContent: '', value: '', querySelectorAll: () => [] });
      return elements.get(id);
    },
    t: (key) => key, renderFiles() {}, resizeComposer() {}, connect() {}, showTabSession: async () => {},
    packFiles: (text) => ({ task: text, display: text, images: [] }),
    // The connectors the user attached to this chat travel with the task.
    connectorsMenu: { attachedIds: () => attached },
  });
  vm.runInContext(`${send}\n${composer}\n${questionSource}\n${chatSource}`, context);
  return context;
}

/** The question card of the panel, with the port boundary mocked. */
function optionPanel({ send = () => Promise.resolve() } = {}) {
  const created = [];
  const elements = new Map();
  const context = vm.createContext({
    Promise,
    ui: { running: false, question: null, questionId: 0, answering: null },
    connectorsMenu: { attachedIds: () => [] },
    send,
    t: (key) => key,
    document: {
      createElement: () => {
        const node = {
          className: '',
          textContent: '',
          disabled: false,
          dataset: {},
          children: [],
          append(...nodes) { this.children.push(...nodes); },
          addEventListener(type, handler) { if (type === 'click') this.click = handler; },
        };
        created.push(node);
        return node;
      },
    },
    add: (className, text) => ({ className, textContent: text, children: [], append(...nodes) { this.children.push(...nodes); } }),
    $: (id) => {
      if (!elements.has(id)) {
        elements.set(id, {
          hidden: false,
          textContent: '',
          value: '',
          focus() {},
          // The cards of older questions stay in the chat, as they do in the panel.
          querySelectorAll: (selector) => created.filter((node) => node.className.split(' ').includes(selector.replace('.', ''))),
        });
      }
      return elements.get(id);
    },
  });
  vm.runInContext(`${optionSource}\n${questionSource}`, context);
  return { context, buttons: () => context.$('messages').querySelectorAll('.ask-option-btn') };
}

test('an option that could not be sent may be clicked again', async () => {
  const sent = [];
  let fail = true;
  const { context, buttons } = optionPanel({
    send: (message) => {
      sent.push(message);
      return fail ? Promise.reject(new Error('port disconnected')) : Promise.resolve();
    },
  });
  context.setQuestion('Pick an account', ['Work', 'Personal']);
  const pills = buttons();
  assert.deepEqual(pills.map((button) => button.textContent), ['Work', 'Personal']);
  assert.deepEqual(pills.map((button) => button.disabled), [false, false], 'the options of a new question are ready');
  assert.deepEqual(pills.map((button) => button.dataset.questionId), ['1', '1'], 'every option knows its question');

  pills[0].click();
  assert.deepEqual(pills.map((button) => button.disabled), [true, true], 'the options are spent while the answer is on its way');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(context.ui.question, 'Pick an account', 'the question still waits for an answer');
  assert.deepEqual(pills.map((button) => button.disabled), [false, false], 'both options may be tried again');

  fail = false;
  pills[1].click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent.map((message) => message.text), ['Work', 'Personal']);
  assert.equal(context.ui.question, null, 'the question is cleared once the answer went out');
});

test('a failed option of an older question does not wake its pills, and leaves the newer question alone', async () => {
  let rejectOld;
  const { context, buttons } = optionPanel({
    send: () => new Promise((resolve, reject) => { rejectOld = reject; }),
  });
  context.setQuestion('Pick an account', ['Work', 'Personal']);
  const older = buttons();
  older[0].click();
  assert.deepEqual(older.map((button) => button.disabled), [true, true]);

  // A newer question arrives while the answer of the older one is on its way.
  context.setQuestion('Newer', ['Yes']);
  const newer = buttons().slice(older.length);
  assert.equal(newer.length, 1);
  assert.equal(newer[0].dataset.questionId, '2');
  assert.equal(newer[0].disabled, false, 'the newer question has its own options');

  rejectOld(new Error('port disconnected'));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(context.ui.question, 'Newer');
  assert.deepEqual(older.map((button) => button.disabled), [true, true], 'the options of the older question stay spent');
  assert.equal(newer[0].disabled, false, 'the newer question may still be answered');
});

test('composer submission returns the real send failure instead of claiming success', async () => {
  const app = panel({ postMessage: () => { throw new Error('port disconnected'); } });
  await assert.rejects(app.submitComposer('voice task'), /port disconnected/);
});

test('the task carries the connectors the user attached to this chat', async () => {
  const posted = [];
  const app = panel({ postMessage: (message) => posted.push(message), attached: ['c_1', 'c_2'] });
  await app.submitComposer('a task');
  assert.deepEqual(posted[0].attachedConnectors, ['c_1', 'c_2']);
  const none = [];
  const other = panel({ postMessage: (message) => none.push(message) });
  await other.submitComposer('a task');
  assert.equal(none[0].attachedConnectors, undefined, 'a chat without attached connectors names none');
});

test('a voice submission cancelled while picking a session never reaches the port', async () => {
  let done;
  const picking = new Promise((resolve) => { done = resolve; });
  const posted = [];
  const app = panel({ picking, postMessage: (message) => posted.push(message) });
  const abort = new AbortController();
  const pending = app.submitComposer('voice task', { signal: abort.signal });
  abort.abort();
  app.picking = null;
  done();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(posted, []);
});

test('a voice submission cannot cross into a newly selected session', async () => {
  let done;
  const picking = new Promise((resolve) => { done = resolve; });
  const posted = [];
  const app = panel({ picking, postMessage: (message) => posted.push(message) });
  const pending = app.submitComposer('voice task', { expectedSessionId: 'original' });
  app.sessionId = 'different';
  app.picking = null;
  done();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(posted, []);
});

const requestAccessSource = source.slice(source.indexOf('async function requestAccess('), source.indexOf('\n/** The reason the last mode request'));

test('an acknowledged mode request is bound to its live connection while session picking waits', async () => {
  let done;
  const picking = new Promise((resolve) => { done = resolve; });
  const posted = [];
  const app = panel({ picking, postMessage: (message) => posted.push(message) });
  app.renderAccessError = () => {};
  vm.runInContext(requestAccessSource, app);
  const message = { type: 'access-mode', sessionId: 'original', mode: 'full-access', acknowledged: true, expectedRevision: 1 };
  const pending = app.requestAccess(message);
  // The restarted worker can have the same numeric revision: only the old
  // connection read that warning, so the request must not cross to this one.
  app.port = { postMessage: (value) => posted.push(value) };
  app.picking = null;
  done();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(posted, []);
});

test('consent does not reconnect and resend after its connection disappears', async () => {
  let done;
  const picking = new Promise((resolve) => { done = resolve; });
  const posted = [];
  const app = panel({ picking, postMessage: (message) => posted.push(message) });
  let reconnects = 0;
  app.connect = () => { reconnects += 1; };
  app.renderAccessError = () => {};
  vm.runInContext(requestAccessSource, app);
  const pending = app.requestAccess({ type: 'access-mode', sessionId: 'original', mode: 'full-access', acknowledged: true, expectedRevision: 1 });
  app.port = null;
  app.picking = null;
  done();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(reconnects, 0);
  assert.deepEqual(posted, []);
});

test('consent sends normally on the connection that confirmed the warning state', async () => {
  const posted = [];
  const app = panel({ postMessage: (message) => posted.push(message) });
  app.renderAccessError = () => {};
  vm.runInContext(requestAccessSource, app);
  const message = { type: 'access-mode', sessionId: 'original', mode: 'full-access', acknowledged: true, expectedRevision: 1 };
  assert.equal(await app.requestAccess(message), true);
  assert.deepEqual(posted, [message]);
});

/** The panel's own voice command, with the port and the settings mocked. */
function voicePanel({ question = null, engine = 'postora', running = false } = {}) {
  const posted = [];
  const elements = new Map();
  const context = vm.createContext({
    Promise, DOMException, speechLocale,
    ui: { running, question, questionId: question ? 1 : 0, answering: null },
    settings: { voiceEngine: engine },
    sessionId: 'session-a',
    voiceTask: null,
    voiceViewToken: 0, voiceController: null, voiceApproval: null,
    syncHeaderContext() {}, placeApprovals() {},
    t: (key) => key,
    voiceTarget: async () => ({ id: 5, windowId: 1, url: 'https://example.test/', title: 'Example' }),
    runFastVoiceCommand: async () => {},
    send: (message) => { posted.push(message); return Promise.resolve(); },
    $: (id) => {
      if (!elements.has(id)) elements.set(id, { hidden: false, textContent: '', value: '', querySelectorAll: () => [] });
      return elements.get(id);
    },
  });
  vm.runInContext(`${voiceMessage}\n${voiceCommand}\n${questionSource}\n${finishTaskSource}\n${chatSource}`, context);
  return { context, posted };
}

const entry = { setErr() {}, setOk() {}, addNote() {} };

test('a live question restores waiting activity after the voice screen closes; replay does not', () => {
  let status = '';
  let settled = 0;
  const app = vm.createContext({
    replaying: false,
    closeThread() {}, add() {},
    showChat: () => { status = 'Cancelled'; },
    setQuestion() {},
    expireQuestion() {},
    ui: { currentSessionId: '' },
    settleVoiceCommand: () => { settled += 1; },
    voiceEntryFor: () => ({ setStatus: (text, state) => { status = `${text}:${state}`; } }),
    t: (key) => key,
  });
  const handler = source.slice(source.indexOf('function onEvent('), source.indexOf('\nfunction threadPart('));
  vm.runInContext(handler, app);
  app.onEvent({ type: 'ask', question: 'Which one?' });
  assert.equal(status, 'status.waiting:thinking');
  assert.equal(settled, 1);
  app.replaying = true;
  status = 'unchanged';
  app.onEvent({ type: 'ask', question: 'Historical question' });
  assert.equal(status, 'unchanged');
  assert.equal(settled, 1);
});

test('a voice command is a message of its own: the files and the draft are left alone', async () => {
  const { context, posted } = voicePanel();
  context.runVoiceCommand('scroll down', { signal: new AbortController().signal, entry });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{
    type: 'run',
    text: 'scroll down',
    display: 'scroll down',
    images: [],
    voiceLanguage: 'en',
    tabId: 5,
  }], 'the message carries the voice text and nothing else');
});

test('a voice command is sent even when a file of the composer is still being read', async () => {
  const { context, posted } = voicePanel();
  context.runVoiceCommand('scroll down', { signal: new AbortController().signal, entry });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(posted.length, 1, 'the voice command is not held back by the composer');
  assert.equal(posted[0].type, 'run');
});

test('a voice command answers the question that is waiting, and the question stays in the chat', async () => {
  const { context, posted } = voicePanel({ question: 'Which one do you mean?' });
  context.runVoiceCommand('the first one', { signal: new AbortController().signal, entry });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{
    type: 'answer',
    text: 'the first one',
    display: 'the first one',
    images: [],
  }], 'the answer carries the voice text and nothing else');
});

test('a voice answer completed after cancellation does not publish late success or change screens', async () => {
  const { context } = voicePanel({ question: 'Which one do you mean?', running: true });
  let delivered;
  context.send = () => new Promise((resolve) => { delivered = resolve; });
  const updates = [];
  context.showChat = () => updates.push('screen');
  const abort = new AbortController();
  const pending = context.runVoiceCommand('the first one', {
    signal: abort.signal,
    entry: { setErr: () => updates.push('error'), setOk: () => updates.push('success') },
  });
  abort.abort();
  delivered();
  await pending;
  assert.deepEqual(updates, [], 'a delivered answer does not resurrect a cancelled command');
});

test('a voice command answers a question that waits while the task is still running', async () => {
  const errors = [];
  const ok = [];
  const { context, posted } = voicePanel({ question: 'Which one do you mean?', running: true });
  await context.runVoiceCommand('the first one', {
    signal: new AbortController().signal,
    entry: { setErr: (text) => errors.push(text), setOk: (text) => ok.push(text), addNote() {} },
  });

  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{
    type: 'answer',
    text: 'the first one',
    display: 'the first one',
    images: [],
  }], 'the answer goes to the question that waits');
  assert.deepEqual(errors, [], 'the answer is not refused as busy');
  assert.equal(context.voiceTask, null, 'no fresh task is started for an answer');
});

test('a voice answer hands the screen back to the chat, where the task and its report are', async () => {
  const { context } = voicePanel({ question: 'Which one do you mean?', running: true });
  await context.runVoiceCommand('the first one', { signal: new AbortController().signal, entry });

  assert.equal(context.$('voiceView').hidden, true, 'the voice screen is left');
  assert.equal(context.$('chatView').hidden, false, 'the chat is shown');
});

test('a voice command is refused while the task works and no question waits', async () => {
  const errors = [];
  const { context, posted } = voicePanel({ running: true });
  await context.runVoiceCommand('scroll down', {
    signal: new AbortController().signal,
    entry: { setErr: (text) => errors.push(text), setOk() {}, addNote() {} },
  });

  assert.deepEqual(errors, ['voice.busy'], 'the command is refused while the session is busy');
  assert.deepEqual(posted, [], 'nothing was sent');
});

test('a voice command does not start a task that arrived while its target was being read', async () => {
  const errors = [];
  const { context, posted } = voicePanel();
  let releaseTarget;
  const target = new Promise((resolve) => { releaseTarget = resolve; });
  context.voiceTarget = () => target;
  const pending = context.runVoiceCommand('scroll down', {
    signal: new AbortController().signal,
    entry: { setErr: (text) => errors.push(text), setOk() {}, addNote() {} },
  });

  // The session starts working while the target is still being read.
  context.ui.running = true;
  releaseTarget({ id: 5, windowId: 1, url: 'https://example.test/', title: 'Example' });
  await pending;

  assert.deepEqual(errors, ['voice.busy'], 'the command is refused as busy');
  assert.deepEqual(posted, [], 'nothing was sent');
  assert.equal(context.voiceTask, null, 'and the command does not keep the screen busy');
});

test('a voice command that was cancelled never reaches the port', async () => {
  const { context, posted } = voicePanel();
  const controller = new AbortController();
  controller.abort();
  context.runVoiceCommand('scroll down', { signal: controller.signal, entry });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(posted, []);
});

test('a voice command that was cancelled finishes its task', async () => {
  const { context } = voicePanel();
  const controller = new AbortController();
  controller.abort();
  context.runVoiceCommand('scroll down', { signal: controller.signal, entry });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(context.voiceTask, null, 'the task does not keep the screen busy for ever');
});

test('the port carries the panel, so the worker can give its tabs back', () => {
  const names = [];
  const context = vm.createContext({
    Promise, DOMException,
    sessionId: 'session-a',
    voicePanelId: 'panel-a',
    reconnected: false,
    t: (key) => key,
    cancelVoiceTask() {},
    releaseVoiceClaims() {},
    refreshAuthStates() {},
    onEvent() {},
    // The access control of the chat: a new connection knows nothing of it.
    accessUi: { reset() {}, reconnect() {} },
    // The approvals of the chat: they belong to the connection that is gone.
    resetApprovals() {},
    chrome: { runtime: { connect: ({ name }) => { names.push(name); return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }; } } },
  });
  vm.runInContext(connectSource, context);
  context.connect();

  assert.deepEqual(names, ['panel:session-a:panel-a']);
});

test('the question that was answered is cleared only after the answer went out', async () => {
  const sent = [];
  const app = panel({ postMessage: (message) => sent.push(message) });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  const pending = app.sendVoiceMessage('the first one');
  assert.equal(app.ui.question, 'Which one do you mean?', 'the question waits until the answer is delivered');
  await pending;

  assert.equal(app.ui.question, null, 'the question is cleared once the answer went out');
  assert.equal(app.$('voicePending').hidden, true, 'the pending card is hidden too');
  assert.equal(sent[0].type, 'answer');
});

test('a question that could not be answered stays', async () => {
  const app = panel({ postMessage: () => { throw new Error('port disconnected'); } });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  await assert.rejects(app.sendVoiceMessage('the first one'), /port disconnected/);

  assert.equal(app.ui.question, 'Which one do you mean?', 'the question is still waiting for an answer');
  assert.equal(app.$('voicePending').hidden, false, 'the pending card is still shown');
});

test('a question that arrived while the answer was on its way is not cleared', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const app = panel({ postMessage: () => gate });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  const pending = app.sendVoiceMessage('the first one');
  // A newer question arrives while the answer is still on its way.
  app.ui.question = 'And now, which one?';
  app.ui.questionId = 2;
  release();
  await pending;

  assert.equal(app.ui.question, 'And now, which one?', 'the newer question is still waiting');
  assert.equal(app.$('voicePending').hidden, false, 'the pending card is still shown');
});

test('a newer question keeps the button and the hint of a question that waits', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const app = panel({ postMessage: () => gate });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  const pending = app.sendVoiceMessage('the first one');
  // A newer question arrives while the answer is still on its way. It shows
  // its own controls: the hint that says that an answer is waited for, and
  // the button to answer it.
  app.ui.question = 'And now, which one?';
  app.ui.questionId = 2;
  app.$('hint').textContent = 'status.waiting';
  app.$('sendBtn').hidden = false;
  release();
  await pending;

  assert.equal(app.$('hint').textContent, 'status.waiting', 'the hint of the newer question is kept');
  assert.equal(app.$('sendBtn').hidden, false, 'the button of the newer question is kept');
});

test('a question that was answered in the composer is cleared after the answer went out and restores the send button', async () => {
  const app = panel();
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 3;
  app.$('sendBtn').hidden = true;

  await app.submitComposer('the first one');

  assert.equal(app.ui.question, null, 'the question is cleared once the answer went out');
  assert.equal(app.$('sendBtn').hidden, false, 'the send button is visible again after answering');
});

test('closeMicWindow removes only the extension microphone tab and leaves unrelated or foreign ones alone', async () => {
  const closeMicSource = source.slice(source.indexOf('function isMicTabOfEpoch('), source.indexOf('\n/** What the microphone window heard.'));
  const removed = [];
  const context = vm.createContext({
    URL,
    micEpoch: 4,
    micWindowId: null,
    micCaptureOpen: true,
    MIC_PANEL: 'postora-mic-panel',
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://ext-id/${p}`,
        sendMessage: () => Promise.resolve(),
      },
      windows: {
        remove: () => Promise.resolve(),
      },
      tabs: {
        query: () => Promise.resolve([
          { id: 10, url: 'chrome-extension://ext-id/src/sidepanel/mic.html?epoch=4' },
          { id: 11, url: 'https://example.com/docs/mic.html' },
          { id: 12, url: 'chrome-extension://other-id/src/sidepanel/mic.html' },
          { id: 13, url: 'chrome-extension://ext-id/src/sidepanel/mic.html?epoch=9' }, // the microphone of another panel's capture
          { id: 14, url: 'chrome-extension://ext-id/src/sidepanel/mic.html?epoch=4&tab=1' }, // this capture moved into a tab
        ]),
        remove: (id) => {
          removed.push(id);
          return Promise.resolve();
        },
      },
    },
  });
  vm.runInContext(closeMicSource, context);
  context.closeMicWindow();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(removed, [10, 14]);
});

test('showStartupError writes visible notices on the chat screen as well as settingsError', () => {
  const noticesSource = source.slice(source.indexOf('const NOTICE_TEXT ='), source.indexOf('\nconst PENDING_CHIP ='));
  const startupSource = source.slice(source.indexOf('function showSettingsError('), source.indexOf('\npick(startSessions)'));
  const elements = new Map();
  const context = vm.createContext({
    MAX_NOTICES: 3,
    ui: { notices: [] },
    t: (k) => k,
    send: () => {},
    document: {
      createElement: (tag) => ({
        tag,
        className: '',
        title: '',
        dir: '',
        textContent: '',
        children: [],
        setAttribute() {},
        addEventListener() {},
        append(...nodes) { this.children.push(...nodes); },
      }),
    },
    $: (id) => {
      if (!elements.has(id)) {
        elements.set(id, {
          hidden: true,
          textContent: '',
          children: [],
          scrollIntoView() {},
          replaceChildren(...nodes) { this.children = nodes; },
        });
      }
      return elements.get(id);
    },
  });
  vm.runInContext(`${noticesSource}\n${startupSource}`, context);
  context.showStartupError('Worker failed to start');
  assert.equal(context.$('settingsError').textContent, 'Worker failed to start');
  assert.equal(context.$('settingsError').hidden, false);
  assert.equal(context.$('notices').children.length, 1);
  assert.equal(context.$('notices').children[0].children[0].textContent, '⚠ Worker failed to start');
});

test('a question is answered once: a second answer is refused and the draft is kept', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const app = panel({ postMessage: (message) => { sent.push(message); return gate; } });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;
  app.$('input').value = 'the first one';

  // The answer of the voice is on its way, and the user types the same answer.
  const spoken = app.sendVoiceMessage('the first one');
  const typed = await app.submitComposer('the first one');

  assert.equal(typed, false, 'the second answer to the same question is refused');
  assert.equal(sent.length, 1, 'only one answer went out');
  assert.equal(app.$('input').value, 'the first one', 'the draft of the user is left alone');

  release();
  assert.equal(await spoken, true);
});

test('a question whose answer could not be sent may be answered again', async () => {
  const sent = [];
  let fail = true;
  const app = panel({
    postMessage: (message) => {
      sent.push(message);
      if (fail) {
        fail = false;
        throw new Error('port disconnected');
      }
      return Promise.resolve();
    },
  });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  await assert.rejects(app.sendVoiceMessage('the first one'), /port disconnected/);
  assert.equal(app.ui.question, 'Which one do you mean?', 'the question still waits for an answer');

  const again = await app.sendVoiceMessage('the second try');
  assert.equal(again, true, 'the question may be answered again');
  assert.equal(sent.length, 2);
});

test('a newer question may be answered while the answer of the older one is on its way', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const app = panel({ postMessage: (message) => { sent.push(message); return gate; } });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  const older = app.sendVoiceMessage('the first one');
  // A newer question arrives while the answer is still on its way.
  app.ui.question = 'And now, which one?';
  app.ui.questionId = 2;
  const newer = app.sendVoiceMessage('the second one');

  assert.equal(sent.length, 2, 'the newer question has its own answer');
  release();
  await older;
  assert.equal(await newer, true);
});
test('a question the worker closed spends its options and leaves nothing waiting', async () => {
  const { context, buttons } = optionPanel({ send: () => Promise.resolve() });
  context.setQuestion('Pick an account', ['Work', 'Personal'], 'ask_1', 'session-a');
  const pills = buttons();
  assert.deepEqual(pills.map((button) => button.disabled), [false, false], 'the options of the question are ready');

  // The worker closed another question: this one still waits.
  assert.equal(context.expireQuestion('ask_0'), false, 'an expiry of another question changes nothing');
  assert.equal(context.ui.question, 'Pick an account');
  assert.deepEqual(pills.map((button) => button.disabled), [false, false]);

  assert.equal(context.expireQuestion('ask_1'), true);
  assert.equal(context.ui.question, null, 'the question is gone');
  assert.equal(context.ui.workerAskId, '', 'and so is the id of the question it was drawn for');
  assert.deepEqual(pills.map((button) => button.disabled), [true, true], 'the options of a question that is over are spent');
});

test('an option carries the chat and the id of the question it was drawn for', async () => {
  const sent = [];
  const { context, buttons } = optionPanel({ send: (message) => { sent.push(message); return Promise.resolve(); } });
  context.ui.currentSessionId = 'session-a';
  context.setQuestion('Pick an account', ['Work'], 'ask_7', 'session-a');
  buttons()[0].click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'answer');
  assert.equal(sent[0].text, 'Work');
  assert.equal(sent[0].expectedSessionId, 'session-a', 'the answer names the chat it belongs to');
  assert.equal(sent[0].askId, 'ask_7', 'and the question it was drawn for');
});

test('an option of a chat the user moved on from answers nothing', async () => {
  const sent = [];
  const { context, buttons } = optionPanel({ send: (message) => { sent.push(message); return Promise.resolve(); } });
  context.ui.currentSessionId = 'session-b';
  context.setQuestion('Pick an account', ['Work'], 'ask_7', 'session-a');
  buttons()[0].click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(sent, [], 'the option of another chat is not sent');
  assert.equal(context.ui.question, 'Pick an account', 'and the question it was drawn for stays');
});

test('an answer written in the composer names the question of the worker it answers', async () => {
  const posted = [];
  const app = panel({ postMessage: (message) => posted.push(message) });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;
  app.ui.workerAskId = 'ask_9';

  await app.submitComposer('the first one');

  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'answer');
  assert.equal(posted[0].text, 'the first one');
  assert.equal(posted[0].askId, 'ask_9', 'the answer names the question it was written for');
});

test('an answer written for a question the worker did not number carries no id', async () => {
  const posted = [];
  const app = panel({ postMessage: (message) => posted.push(message) });
  app.ui.question = 'Which one do you mean?';
  app.ui.questionId = 1;

  await app.submitComposer('the first one');

  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'answer');
  assert.equal('askId' in posted[0], false, 'a question without an id of the worker is answered without one');
});

// The question and its answer of the worker session, with the runner mocked.
const runnerSource = fs.readFileSync(new URL('../src/background/session-runner.js', import.meta.url), 'utf8');
// The two methods are put side by side in one object literal, so they need a
// comma between them: a slice of the class body keeps no separator.
const askSlice = [
  runnerSource.slice(
    runnerSource.indexOf('  askUser(question, signal, options = []) {'),
    runnerSource.indexOf('\n  answer(text, display'),
  ),
  runnerSource.slice(
    runnerSource.indexOf('  answer(text, display'),
    runnerSource.indexOf('\n  /** A desktop notification for a task transition'),
  ),
].join(',\n');

/** A runner that holds only what a question and its answer need. */
function askRunner() {
  const events = [];
  const context = vm.createContext({ Promise, DOMException, setTimeout, clearTimeout });
  vm.runInContext(`const ASK_USER_TIMEOUT_MS = 300000;\nvar methods = {${askSlice}\n};`, context);
  const runner = {
    ...context.methods,
    pendingQuestion: null,
    askSeq: 0,
    askNotices: [],
    emit: (event) => events.push(event),
    clearAskNotices() {},
  };
  return { runner, events };
}

test('an answer that names another question answers nothing, and only the question that waits is resolved', async () => {
  const { runner, events } = askRunner();
  const asked = runner.askUser('Which account?', null, ['Work', 'Personal']);
  assert.equal(events.at(-1).type, 'ask');
  assert.equal(events.at(-1).askId, 'ask_1', 'the question is announced with an id of its own');

  // An answer that was made for a question that is over answers nothing.
  runner.answer('Work', 'Work', 'ask_0');
  assert.equal(runner.pendingQuestion.askId, 'ask_1', 'the question that waits is still there');
  assert.equal(events.some((one) => one.type === 'user'), false, 'and no answer was published');

  // The answer of the question that waits resolves it.
  runner.answer('Personal', 'Personal', 'ask_1');
  assert.equal(await asked, 'Personal');
  assert.equal(runner.pendingQuestion, null);
  assert.equal(events.at(-1).type, 'user');

  // A later question gets an id of its own.
  const second = runner.askUser('Which one?', null, ['A']);
  assert.equal(events.at(-1).askId, 'ask_2');
  runner.answer('A', 'A', 'ask_1');
  assert.equal(runner.pendingQuestion.askId, 'ask_2', 'an answer of the first question does not answer the second');
  runner.answer('A', 'A', 'ask_2');
  assert.equal(await second, 'A');
});

/** The fast command of the panel, with the browser and the provider mocked. */
function fastPanel({ fail = null, result = { ok: true, say: 'voice.success' } } = {}) {
  const errors = [];
  const spoken = [];
  const context = vm.createContext({
    Promise, DOMException, speechLocale, translateFor,
    settings: { voiceEngine: 'fast_only', fast: { apiKey: 'k', baseUrl: 'https://provider.test' } },
    sessionId: 'session-a',
    voicePanelId: 'panel-a',
    voiceOrigin: null,
    voiceTarget: async () => ({ id: 5, windowId: 1, url: 'https://example.test/', title: 'Example' }),
    t: (key) => key,
    createFastAsk: () => async () => ({}),
    createChromeBrowser: () => ({}),
    SECRET_TOKENS: ['password'],
    runFastCommand: async () => { if (fail) throw fail; return result; },
    askVoiceApproval: async () => true,
    voiceController: { speak: (text) => spoken.push(text), stopListening() {} },
    $: (id) => ({ hidden: false, textContent: '', value: '' }),
  });
  vm.runInContext(fastCommand, context);
  return { context, errors, spoken };
}

const fastEntry = (errors) => ({
  setErr: (message) => errors.push(message),
  setOk: () => {},
  addNote: () => {},
  addDecision: () => {},
});

test('a cancelled fast command writes nothing into the screen', async () => {
  const errors = [];
  const app = fastPanel({ fail: new DOMException('The operation was aborted.', 'AbortError') });
  const controller = new AbortController();
  controller.abort();

  await app.context.runFastVoiceCommand('scroll down', { signal: controller.signal, entry: fastEntry(errors) });

  assert.deepEqual(errors, [], 'the raw error is not written into the screen');
  assert.deepEqual(app.spoken, [], 'nothing is spoken after the cancellation');
});

test('a fast command that failed with an abort it did not ask for says so', async () => {
  const errors = [];
  const app = fastPanel({ fail: new DOMException('The operation was aborted.', 'AbortError') });

  await app.context.runFastVoiceCommand('scroll down', { signal: new AbortController().signal, entry: fastEntry(errors) });

  assert.deepEqual(errors, ['The operation was aborted.'], 'an abort that this command did not ask for is a failure');
  assert.deepEqual(app.spoken, [], 'nothing is spoken for a failed command');
});

test('a fast command that was cancelled while it ran writes nothing into the screen', async () => {
  const errors = [];
  const app = fastPanel({ fail: new Error('the worker is gone') });
  const controller = new AbortController();
  controller.abort();

  await app.context.runFastVoiceCommand('scroll down', { signal: controller.signal, entry: fastEntry(errors) });

  assert.deepEqual(errors, [], 'the raw error is not written into the screen');
});

test('a fast command that failed for another reason says so', async () => {
  const errors = [];
  const app = fastPanel({ fail: new Error('the worker is gone') });

  await app.context.runFastVoiceCommand('scroll down', { signal: new AbortController().signal, entry: fastEntry(errors) });

  assert.deepEqual(errors, ['the worker is gone'], 'the failure is shown');
});

test('a fast command that worked says so and speaks the answer', async () => {
  const errors = [];
  const app = fastPanel();

  await app.context.runFastVoiceCommand('scroll down', { signal: new AbortController().signal, entry: fastEntry(errors) });

  assert.deepEqual(errors, []);
  assert.deepEqual(app.spoken, ['voice.success']);
});
