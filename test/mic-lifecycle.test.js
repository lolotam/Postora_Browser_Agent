import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { heardText, MIC_PANEL, MIC_WINDOW, speechLang, voiceErrorKey } from '../src/sidepanel/voice.js';
import { createConfiguredRecognition } from '../src/voice/recognition-factory.js';
import { isSidePanelSender } from '../src/permissions/panel-sender.js';

// Run the actual microphone page with a small browser boundary. No recognizer
// or relay logic is duplicated in the test.
const source = fs.readFileSync(new URL('../src/sidepanel/mic.js', import.meta.url), 'utf8').replace(/^import .*;\r?\n/gm, '');

async function microphone({ continuous = true, delayRestart = false, delayStop = false } = {}) {
  const messages = [];
  const created = [];
  const opened = [];
  const scheduled = [];
  let relay;
  let pagehide;
  let click;
  let closes = 0;
  const elements = {
    allow: { addEventListener: (_name, handler) => { click = handler; } },
    live: {},
  };
  class Recognition {
    constructor() { created.push(this); }
    start() { if (!delayRestart || created.length === 1) this.onstart?.(); }
    abort() { this.aborted = true; this.onend?.(); }
    stop() { this.stopped = true; if (!delayStop) this.onend?.(); }
    final(text) {
      this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    }
  }
  const search = continuous ? '?epoch=42&continuous=1' : '?epoch=42&tab=1';
  const location = { search, href: 'chrome-extension://test/src/sidepanel/mic.html' + search };
  await vm.runInNewContext(`(async () => { ${source}\n })()`, {
    loadSettings: async () => ({ transcription: { mode: 'browser' } }),
    createConfiguredRecognition,
    heardText, MIC_PANEL, MIC_WINDOW, speechLang, voiceErrorKey,
    isSidePanelSender: (sender) => isSidePanelSender(sender, { id: 'ext', getURL: (path) => `chrome-extension://ext/${path}` }),
    setLanguage() {}, t: (key) => key,
    URL, URLSearchParams, location,
    document: { getElementById: (id) => elements[id] },
    navigator: { permissions: { query: async () => ({ state: 'prompt' }) } },
    setTimeout: (fn) => { scheduled.push(fn); return scheduled.length; },
    window: {
      SpeechRecognition: Recognition,
      close: () => { closes += 1; pagehide?.(); },
      addEventListener: (_name, handler) => { pagehide = handler; },
    },
    chrome: {
      runtime: {
        id: 'ext',
        getURL: (path) => `chrome-extension://ext/${path}`,
        sendMessage: async (message) => { messages.push(message); },
        onMessage: { addListener: (handler) => { relay = handler; } },
      },
      tabs: { create: async (tab) => { opened.push(tab); } },
    },
  });
  return {
    messages, created, opened, scheduled, button: elements.allow,
    start: () => click(), click: () => click(),
    relay: (kind, epoch = 42, sender = { id: 'ext', url: 'chrome-extension://ext/src/sidepanel/index.html' }) => relay({ source: MIC_PANEL, kind, epoch }, sender),
    closes: () => closes,
  };
}

test('a failed recognizer cannot be retried or stopped while it is tearing down', async () => {
  const mic = await microphone();
  mic.start();
  const rec = mic.created[0];
  rec.onerror({ error: 'transcription-failed', message: 'Native stream failed' });
  assert.equal(mic.button.disabled, true);
  rec.onend();
  mic.click();
  assert.equal(mic.created.length, 1);
  assert.equal(mic.messages.filter((m) => m.kind === 'error').length, 1);
});

test('a silent permission tab retires the capture and a spoken one sends its final once', async () => {
  for (const text of ['', 'spoken words']) {
    const mic = await microphone({ continuous: false });
    mic.start();
    if (text) mic.created[0].final(text);
    mic.click();
    const terminal = mic.messages.filter((m) => ['end', 'ended'].includes(m.kind));
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].kind, text ? 'end' : 'ended');
    if (text) assert.equal(terminal[0].text, text);
    else assert.equal(terminal[0].empty, true);
  }
});

test('Stop aborts a pending hands-free restart and ignores its late start and words', async () => {
  const mic = await microphone({ delayRestart: true });
  mic.start();
  mic.created[0].onend();
  const next = mic.created[1];
  mic.click();
  assert.equal(next.aborted, true);
  assert.equal(next.stopped, undefined);
  next.onstart();
  next.final('late');
  mic.relay('resume');
  assert.equal(mic.created.length, 2);
  assert.equal(mic.messages.at(-1).kind, 'ended');
});

test('playback aborts a pending Stop without sending its transcript or resuming', async () => {
  const mic = await microphone({ delayStop: true });
  mic.start();
  const rec = mic.created[0];
  mic.click();
  assert.equal(rec.stopped, true);
  mic.relay('pause');
  assert.equal(rec.aborted, true);
  rec.final('late');
  mic.relay('resume');
  assert.equal(mic.created.length, 1);
  assert.equal(mic.messages.at(-1).kind, 'ended');
});

test('the popup stop button ends continuous recording without restarting it', async () => {
  const mic = await microphone();
  mic.start();
  assert.equal(mic.button.disabled, false);
  mic.click();
  assert.equal(mic.created.length, 1);
  assert.equal(mic.messages.filter((m) => m.kind === 'ended').length, 1);
});

test('stopping while speech playback holds the mic prevents an automatic resume', async () => {
  const mic = await microphone();
  mic.start();
  mic.relay('pause');
  mic.click();
  mic.relay('resume');
  assert.equal(mic.created.length, 1);
  assert.equal(mic.messages.filter((m) => m.kind === 'ended').length, 1);
});

test('microphone pause and replacement retire late results from the old capture', async () => {
  const mic = await microphone();
  mic.start();
  const old = mic.created[0];
  mic.relay('pause');
  old.final('speaker feedback during pause');
  mic.relay('resume');
  assert.equal(mic.created.length, 2);
  old.final('late feedback after resume');
  mic.created[1].final('real command');
  assert.deepEqual(mic.messages.filter((m) => m.kind === 'final').map((m) => m.text), ['real command']);
  mic.relay('cancel');
});

test('a permission popup moving into a tab does not finish the new capture', async () => {
  const mic = await microphone();
  mic.start();
  const rec = mic.created[0];
  rec.onerror({ error: 'not-allowed' });
  rec.onend(); // Chrome ends capture before the asynchronous permission lookup finishes.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mic.opened.length, 1);
  assert.ok(mic.opened[0].url.includes('tab=1'));
  assert.ok(mic.opened[0].url.includes('epoch=42'));
  assert.deepEqual(mic.messages.filter((m) => ['moved', 'ended', 'end'].includes(m.kind)).map((m) => m.kind), ['moved']);
  assert.equal(mic.closes(), 1, 'only the obsolete popup closes');
});

test('a different microphone epoch cannot pause, cancel or restart this window', async () => {
  const mic = await microphone();
  mic.start();
  // A page's content script cannot control the window either, even with the right epoch.
  mic.relay('cancel', 42, { id: 'ext', tab: { id: 5 }, url: 'https://evil.test/' });
  mic.relay('pause', 99);
  mic.created[0].final('still listening');
  mic.relay('cancel', 99);
  mic.relay('resume', 99);
  assert.equal(mic.closes(), 0);
  assert.equal(mic.created.length, 1);
  assert.equal(mic.messages.some((m) => m.kind === 'final' && m.text === 'still listening'), true);
  mic.relay('cancel');
});

test('a microphone that keeps hearing something is not given up on', async () => {
  const mic = await microphone();
  mic.start();
  // Chrome ends the recognizer after every phrase: the window starts it again
  // and again, and it is not a broken microphone.
  for (let i = 0; i < 8; i += 1) {
    const rec = mic.created[mic.created.length - 1];
    rec.final('a command');
    rec.onend();
  }
  assert.ok(mic.created.length > 6, `the microphone kept going (${mic.created.length} recognizers)`);
  assert.equal(mic.messages.some((m) => m.kind === 'error' && m.code === 'restart-limit'), false);
});

test('a microphone that keeps failing is stopped, and the panel is told why', async () => {
  const mic = await microphone();
  mic.start();
  for (let i = 0; i < 8; i += 1) mic.created[mic.created.length - 1].onend();
  const errors = mic.messages.filter((m) => m.kind === 'error');
  assert.equal(errors.some((m) => m.code === 'restart-limit'), true, 'the panel is told why the listening stopped');
  assert.ok(mic.created.length <= 7, 'the broken microphone was not started for ever');
});
