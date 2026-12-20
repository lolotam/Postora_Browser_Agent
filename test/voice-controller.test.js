import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceController, decodeVoicePrefs, isVoiceStopWord } from '../src/voice/voice-controller.js';

// A recognizer that behaves like Chrome's: it ends when it is told to, and it
// hands the words it heard to the controller.
class FakeRecognition {
  constructor() {
    this.started = false;
    this.continuous = false;
    this.interimResults = false;
    this.maxAlternatives = 1;
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    this.onstart = null;
  }

  start() {
    if (this.started) throw new Error('already started');
    this.started = true;
    this.onstart?.();
  }

  abort() {
    this.started = false;
    this.onend?.();
  }

  stop() {
    this.started = false;
    this.onend?.();
  }

  /** What the microphone heard. */
  hear(text, isFinal = true) {
    const result = Object.assign([{ transcript: text }], { isFinal });
    this.onresult?.({ resultIndex: 0, results: [result] });
  }

  /** What the microphone heard in one go: several finished phrases. */
  batch(texts) {
    const results = texts.map((text) => Object.assign([{ transcript: text }], { isFinal: true }));
    this.onresult?.({ resultIndex: 0, results });
  }
}

function setup({ handsFree = true, speakReplies = false, panel = true, prefs, failMic = false, failCommand = null, delayStart = false } = {}) {
  const created = [];
  const commands = [];
  const states = [];
  const transcripts = [];
  const failures = [];
  const failureDetails = [];
  const windows = [];
  const pauses = [];
  const resumes = [];
  const logs = [];
  const stateUpdates = [];
  const saved = { handsFree, speakReplies };
  let clock = 1000;
  let spoken = null;
  let blocked = false;
  let release = null;
  let stopped = 0;

  const controller = createVoiceController({
    createRecognition: () => {
      const rec = new FakeRecognition();
      if (delayStart) rec.start = () => {};
      created.push(rec);
      return rec;
    },
    canListenInPanel: () => panel,
    openMicWindow: async (options) => {
      if (failMic) throw new Error('the window did not open');
      windows.push(options);
    },
    closeMicWindow: () => { windows.push('closed'); },
    pauseCapture: () => { pauses.push(true); },
    resumeCapture: () => { resumes.push(true); },
    say: (text, { onEnd }) => { spoken = { text, onEnd }; },
    stopSpeech: () => { spoken = null; },
    speaking: () => Boolean(spoken),
    onState: (state, meta) => {
      states.push(state);
      stateUpdates.push({ state, listening: Boolean(meta?.listening) });
    },
    onTranscript: (text, options) => transcripts.push({ text, ...options }),
    onCommand: async (text, { signal }) => {
      commands.push({ text, signal });
      if (failCommand) throw failCommand;
      await new Promise((resolve) => { release = resolve; });
    },
    onLog: (command) => {
      const record = { command, status: null };
      logs.push(record);
      return {
        command,
        isTerminal() {
          return record.status?.state === 'err' || record.status?.state === 'ok' || record.status?.state === 'thinking';
        },
        setStatus(text, state) { record.status = { text, state }; },
        setOk(text) { record.status = { text, state: 'ok' }; },
        setErr(text) { record.status = { text, state: 'err' }; },
      };
    },
    loadPrefs: async () => (prefs ?? { ...saved }),
    savePrefs: async (next) => { Object.assign(saved, next); },
    onFailure: (code, detail) => { failures.push(code); failureDetails.push(detail); },
    onMicBlocked: () => { blocked = true; },
    onStop: () => { stopped += 1; },
    cancelledText: () => 'Cancelled',
    heardNotRunText: () => 'heard, not run',
    now: () => clock,
  });

  return {
    controller,
    created,
    commands,
    states,
    stateUpdates,
    transcripts,
    failures,
    failureDetails,
    windows,
    pauses,
    resumes,
    logs,
    saved,
    stopped: () => stopped,
    blocked: () => blocked,
    speak: () => spoken,
    endSpeech: () => { const s = spoken; spoken = null; s?.onEnd?.(); },
    tick: (ms) => { clock += ms; },
    release: () => release?.(),
  };
}

test('a phrase heard while a command runs is dropped as heard, not run, and the next phrase after idle runs', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  const rec = app.created[0];

  rec.hear('open youtube');
  rec.hear('scroll down');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube'], 'a phrase heard while busy does not start');
  assert.equal(app.logs.length, 2);
  assert.deepEqual(app.logs[1], { command: 'scroll down', status: { text: 'heard, not run', state: 'dropped' } });
  assert.deepEqual(app.transcripts.at(-1), { text: 'scroll down', final: true, dropped: true });

  app.release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube'], 'dropped phrase never runs after the task finishes');

  rec.hear('click first video');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube', 'click first video'], 'a phrase spoken after idle runs normally');
});

test('microphone-window transcription failures preserve the provider detail once', async () => {
  const app = setup({ panel: false });
  await app.controller.open();
  app.controller.handleError('transcription-failed', 'Transcription failed (HTTP 401).');
  assert.deepEqual(app.failures, ['transcription-failed']);
  assert.deepEqual(app.failureDetails, ['Transcription failed (HTTP 401).']);
  app.controller.close();
});

test('hands-free off: one utterance runs one command and the microphone stops', async () => {
  const app = setup({ handsFree: false });
  await app.controller.open();
  assert.equal(app.created.length, 0, 'the microphone stays off until it is asked for');

  app.controller.startListening();
  assert.equal(app.created.length, 1);
  assert.equal(app.created[0].continuous, false, 'a single utterance, not a continuous session');

  app.created[0].hear('open youtube');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube']);
  assert.equal(app.controller.listening, false, 'the microphone is off after the one utterance');
});

test('one batch with several finished phrases is one command when the microphone is single-shot', async () => {
  const app = setup({ handsFree: false });
  await app.controller.open();
  app.controller.startListening();
  app.created[0].batch(['open youtube', 'and scroll down']);
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube']);
});

test('hands-free on: the recognizer keeps listening and is started again when it ends', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  assert.equal(app.created.length, 1);
  assert.equal(app.created[0].continuous, true);

  app.created[0].hear('scroll down');
  assert.deepEqual(app.commands.map((c) => c.text), ['scroll down']);
  assert.equal(app.controller.listening, true, 'it keeps listening');

  // Chrome ends the recognizer after a pause: it is started again.
  app.created[0].onend();
  assert.equal(app.created.length, 2);
  assert.equal(app.created[1].started, true);
});

test('a recognizer that keeps ending is given up on', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  for (let i = 0; i < 8; i += 1) app.created[app.created.length - 1].onend();
  assert.deepEqual(app.failures, ['restart-limit']);
  assert.equal(app.controller.listening, false);
});

test('a result that arrives after the microphone was stopped is not a command', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  const rec = app.created[0];
  app.controller.stopListening();
  rec.hear('open youtube');
  assert.deepEqual(app.commands, [], 'the stopped recognizer is retired');
});

test('a result of a recognizer that was replaced is not a command', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  const first = app.created[0];
  first.onend(); // Chrome ended it: a new recognizer takes over
  assert.equal(app.created.length, 2);
  first.hear('open youtube');
  assert.deepEqual(app.commands, [], 'the retired recognizer is ignored');
});

test('a final of a stopped microphone window is not a command', async () => {
  const app = setup({ handsFree: true, panel: false });
  await app.controller.open();
  app.controller.handleFinal('open youtube');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube']);

  app.controller.stopListening();
  app.controller.handleFinal('scroll down');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube'], 'the stopped window is retired');
});

test('the microphone window that ran out ends the capture', async () => {
  const app = setup({ handsFree: true, panel: false });
  await app.controller.open();
  app.controller.handleCaptureEnded();
  assert.equal(app.controller.listening, false);
  app.controller.handleFinal('scroll down');
  assert.deepEqual(app.commands, []);
});

test('closing and opening the screen again does not leave two recognizers', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  const first = app.created[0];
  app.controller.close();
  await app.controller.open();
  assert.equal(app.created.length, 2, 'a new recognizer is made for the new screen');
  assert.equal(first.started, false, 'the old one is stopped');
  first.hear('open youtube');
  assert.deepEqual(app.commands, [], 'the retired recognizer stays retired');
});

test('the screen that is closed while the preferences load does not start listening', async () => {
  let resolvePrefs;
  const prefs = new Promise((resolve) => { resolvePrefs = resolve; });
  const app = setup({ handsFree: true, prefs: null });
  const controller = createVoiceController({
    createRecognition: () => new FakeRecognition(),
    canListenInPanel: () => true,
    openMicWindow: async () => {},
    closeMicWindow: () => {},
    say() {}, stopSpeech() {}, speaking: () => false,
    onState() {}, onTranscript() {}, onCommand: async () => {}, onLog: () => ({}),
    loadPrefs: () => prefs,
    savePrefs: async () => {},
  });
  const opening = controller.open();
  controller.close();
  resolvePrefs({ handsFree: true });
  await opening;
  assert.equal(controller.listening, false, 'the capture did not come back to life');
  assert.equal(app.created.length, 0);
});

test('the voice output never becomes a command, not even a late one', async () => {
  const app = setup({ handsFree: true, speakReplies: true });
  await app.controller.open();

  app.controller.speak('the task is finished');
  assert.ok(app.speak(), 'the reply is spoken');
  assert.equal(app.created[0].started, false, 'the microphone stops while the reply plays');

  // The words the reply produced reach the recognizer.
  app.created[0].hear('the task is finished');
  assert.deepEqual(app.commands, [], 'the reply is not a command');

  app.endSpeech();
  app.tick(900); // the short deafness after the reply
  app.created[1].hear('open youtube');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube']);
});

test('a result that arrives after the reply ended is still dropped', async () => {
  const app = setup({ handsFree: true, speakReplies: true });
  await app.controller.open();
  app.controller.speak('done');
  app.endSpeech();
  app.created[1].hear('done');
  assert.deepEqual(app.commands, []);
  app.tick(900);
  app.created[1].hear('open youtube');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube']);
});

test('the voice output holds the microphone window as well', async () => {
  const app = setup({ handsFree: true, speakReplies: true, panel: false });
  await app.controller.open();
  app.controller.speak('done');
  assert.deepEqual(app.pauses, [true], 'the window is paused');
  app.controller.handleFinal('done');
  assert.deepEqual(app.commands, [], 'what the paused window hears is ignored');
  app.endSpeech();
  assert.deepEqual(app.resumes, [true], 'the window is given back');
});

test('an older reply does not bring the microphone back under a newer one', async () => {
  const app = setup({ handsFree: true, speakReplies: true });
  await app.controller.open();
  app.controller.speak('one');
  const first = app.speak();
  app.controller.speak('and again');
  const second = app.speak();
  assert.ok(first && second);
  assert.notEqual(first.onEnd, second.onEnd);
  first.onEnd(); // the older reply finishes late
  assert.equal(app.created.length, 1, 'the microphone did not come back for the older reply');
  second.onEnd();
  assert.equal(app.created.length, 2, 'the newer reply brings it back');
});

test('overlapping replies resume the external microphone exactly once', async () => {
  const app = setup({ handsFree: true, speakReplies: true, panel: false });
  await app.controller.open();
  app.controller.speak('first reply');
  const first = app.speak();
  app.controller.speak('replacement reply');
  const second = app.speak();
  first.onEnd();
  assert.deepEqual(app.resumes, [], 'retired reply cannot resume the window');
  app.endSpeech();
  assert.deepEqual(app.resumes, [true], 'latest reply returns the paused window');
  second.onEnd();
  assert.deepEqual(app.resumes, [true], 'duplicate completion does not resume twice');
  app.controller.close();
});

test('the microphone toggle can stop capture while a reply has paused it', async () => {
  const app = setup({ handsFree: true, speakReplies: true, panel: false });
  await app.controller.open();
  app.controller.speak('reply');
  app.controller.toggleListening();
  app.endSpeech();
  assert.deepEqual(app.resumes, [], 'stopped capture is not restarted after speech');
  assert.equal(app.controller.listening, false);
  app.controller.close();
});

test('a recognizer start failure leaves capture stopped and reports the failure', async () => {
  const app = setup({ handsFree: false });
  await app.controller.open();
  const original = FakeRecognition.prototype.start;
  FakeRecognition.prototype.start = () => { throw new Error('device unavailable'); };
  try {
    app.controller.startListening();
    assert.equal(app.controller.listening, false);
    assert.deepEqual(app.failures, ['start-failed']);
  } finally {
    FakeRecognition.prototype.start = original;
    app.controller.close();
  }
});

test('a reply that finishes after the screen was closed does not bring the microphone back', async () => {
  const app = setup({ handsFree: true, speakReplies: true });
  await app.controller.open();
  app.controller.speak('done');
  const spoken = app.speak();
  app.controller.close();
  spoken.onEnd();
  assert.equal(app.created.length, 1, 'nothing was started again');
});

test('the commands run one after another once the running command finishes', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].hear('first');
  assert.deepEqual(app.commands.map((c) => c.text), ['first']);
  assert.equal(app.controller.busy, true);

  app.release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(app.controller.busy, false);
  app.created[0].hear('second');
  assert.deepEqual(app.commands.map((c) => c.text), ['first', 'second']);
});

test('a command that is cancelled stops the one that is running', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].hear('first');
  app.controller.cancelCommand();
  assert.equal(app.commands[0].signal.aborted, true);
});

test('a command that failed with an abort it did not ask for is marked as failed', async () => {
  const app = setup({ handsFree: true, failCommand: new DOMException('The operation was aborted.', 'AbortError') });
  await app.controller.open();
  app.created[0].hear('first');
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(app.logs[0].status?.state, 'err', 'the failure is shown instead of nothing');
  assert.equal(app.logs[0].status?.text, 'The operation was aborted.');
  assert.equal(app.controller.busy, false, 'the screen is free again');
});

test('closing the screen stops the microphone and the command', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].hear('first');
  app.controller.close();
  assert.equal(app.created[0].started, false, 'the recognizer is stopped');
  assert.equal(app.commands[0].signal.aborted, true, 'the running command is cancelled');
  assert.equal(app.controller.listening, false);
});

test('the preferences are loaded when the screen opens and saved when they change', async () => {
  const app = setup({ handsFree: false, speakReplies: false });
  await app.controller.open();
  assert.deepEqual(app.controller.prefs, { handsFree: false, speakReplies: false });

  await app.controller.setHandsFree(true);
  assert.equal(app.saved.handsFree, true);
  await app.controller.setSpeakReplies(true);
  assert.equal(app.saved.speakReplies, true);
  assert.equal(app.controller.prefs.speakReplies, true);
});

test('without the microphone in the panel, the real window is used', async () => {
  const app = setup({ handsFree: true, panel: false });
  await app.controller.open();
  assert.deepEqual(app.windows, [{ continuous: true }]);
  assert.equal(app.created.length, 0, 'the panel does not listen itself');
  assert.equal(app.controller.recording, false);
  app.controller.handleWindowReady(true);
  assert.equal(app.controller.recording, true);
  app.controller.handleWindowReady(false);
  assert.equal(app.controller.recording, false);
  app.controller.handleWindowReady(true);

  // What the window heard reaches the controller as a command.
  app.controller.handlePartial('open you');
  app.controller.handleFinal('open youtube');
  assert.deepEqual(app.commands.map((c) => c.text), ['open youtube']);

  app.controller.close();
  assert.ok(app.windows.includes('closed'), 'the window is closed with the screen');
});

test('a blocked microphone in the panel falls back to the window, and the capture goes on', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].onerror({ error: 'not-allowed' });
  assert.equal(app.blocked(), true);
  assert.deepEqual(app.windows.at(-1), { continuous: true });
  assert.deepEqual(app.failures, ['not-allowed']);
  assert.equal(app.controller.listening, true, 'the user still wants to listen');
  app.controller.toggleListening();
  assert.equal(app.controller.listening, false, 'the next press stops it');
});

test('a microphone that is not there stops the listening instead of claiming it', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].onerror({ error: 'audio-capture' });
  assert.deepEqual(app.failures, ['audio-capture']);
  assert.equal(app.controller.listening, false);
});

test('a speech service that cannot be reached stops the listening too', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].onerror({ error: 'network' });
  assert.deepEqual(app.failures, ['network']);
  assert.equal(app.controller.listening, false);
});

test('the typed command runs like a spoken one', async () => {
  const app = setup({ handsFree: false });
  await app.controller.open();
  app.controller.submit('  scroll down  ');
  assert.deepEqual(app.commands.map((c) => c.text), ['scroll down']);
  assert.deepEqual(app.transcripts.at(-1), { text: 'scroll down', final: true });
});

test('the command that was running is marked cancelled when the screen closes, while a phrase heard while busy stays dropped', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].hear('first');
  app.created[0].hear('second');
  assert.equal(app.logs.length, 2, 'both utterances are in the log');
  assert.equal(app.logs[1].status?.text, 'heard, not run');
  assert.equal(app.logs[1].status?.state, 'dropped');

  app.controller.close();

  assert.equal(app.logs[0].status?.text, 'Cancelled', 'the command that ran is marked as cancelled');
  assert.equal(app.logs[0].status?.state, 'err');
  assert.equal(app.logs[1].status?.text, 'heard, not run', 'the dropped phrase keeps its dropped status');
  assert.equal(app.logs[1].status?.state, 'dropped');
});

test('hands-free defaults to off for a new profile and keeps an existing saved choice', async () => {
  assert.deepEqual(decodeVoicePrefs({}), { handsFree: false, speakReplies: false });
  assert.deepEqual(decodeVoicePrefs({ voiceHandsfree: true, voiceSpeak: false }), { handsFree: true, speakReplies: false });
  assert.deepEqual(decodeVoicePrefs({ voiceHandsfree: false, voiceSpeak: true }), { handsFree: false, speakReplies: true });

  const fresh = setup({ prefs: {} });
  await fresh.controller.open();
  assert.deepEqual(fresh.controller.prefs, { handsFree: false, speakReplies: false });
  assert.equal(fresh.controller.listening, false, 'a new profile does not start listening until asked');
  assert.equal(fresh.created.length, 0);

  const optedIn = setup({ prefs: { handsFree: true, speakReplies: false } });
  await optedIn.controller.open();
  assert.deepEqual(optedIn.controller.prefs, { handsFree: true, speakReplies: false });
  assert.equal(optedIn.controller.listening, true, 'an existing hands-free choice is kept');
  assert.equal(optedIn.created.length, 1);
});

test('a stop word spoken mid-task stops the running task and starts nothing', async () => {
  for (const word of ['stop', 'cancel', 'وقف', 'توقف', 'الغِ', 'Stop!', '«إلغاء»']) {
    assert.equal(isVoiceStopWord(word), true, `${word} should be recognized as a stop word`);
  }
  assert.equal(isVoiceStopWord('stop the video'), false);

  for (const word of ['stop', 'cancel', 'وقف', 'توقف', 'الغِ']) {
    const app = setup({ handsFree: true });
    await app.controller.open();
    app.created[0].hear('open youtube');
    assert.equal(app.commands.length, 1);
    assert.equal(app.controller.busy, true);

    app.created[0].hear(word);
    assert.equal(app.commands.length, 1, `"${word}" starts no second command`);
    assert.equal(app.commands[0].signal.aborted, true, `"${word}" aborts the running command`);
    assert.equal(app.controller.busy, false, `"${word}" leaves the controller idle`);
    assert.equal(app.stopped(), 1, `"${word}" notifies the stop handler`);
    assert.equal(app.logs.length, 1, `"${word}" does not add a command log entry`);
    assert.deepEqual(app.logs[0].status, { text: 'Cancelled', state: 'err' });
    app.controller.close();
  }
});

test('a typed task keeps thinking while the mic becomes ready, without lighting REC early', async () => {
  const app = setup({ delayStart: true });
  await app.controller.open();
  app.controller.submit('open youtube');
  assert.equal(app.states.at(-1), 'thinking');
  assert.equal(app.controller.recording, false);
  app.created[0].onstart();
  assert.equal(app.states.at(-1), 'thinking');
  assert.equal(app.controller.recording, true);
  app.controller.stopListening();
  app.created[0].onstart();
  assert.equal(app.controller.recording, false);
  app.release();
  app.controller.close();
});

test('the state callback reports live capture even while a task is thinking', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  assert.deepEqual(app.stateUpdates.at(-1), { state: 'listening', listening: true });

  app.created[0].hear('open youtube');
  assert.deepEqual(app.stateUpdates.at(-1), { state: 'thinking', listening: true });

  app.controller.stopListening();
  assert.deepEqual(app.stateUpdates.at(-1), { state: 'thinking', listening: false });
  app.controller.close();
});

test('a cancelled command stops the one that is running', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].hear('first');
  app.controller.cancelCommand();
  assert.equal(app.commands[0].signal.aborted, true);
});

test('nothing is spoken after the screen was closed', async () => {
  const app = setup({ handsFree: true, speakReplies: true });
  await app.controller.open();
  app.controller.close();
  app.controller.speak('the task is finished');
  assert.equal(app.speak(), null, 'the reply never starts');
});

test('a microphone window that does not open does not leave the panel claiming it listens', async () => {
  const app = setup({ handsFree: true, panel: false, failMic: true });
  await app.controller.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(app.controller.listening, false, 'the panel is not listening');
  assert.deepEqual(app.failures, ['mic-failed']);
});

test('closing the voice screen preserves an existing waiting or error status on the running entry instead of overwriting it with Cancelled', async () => {
  const app = setup({ handsFree: true });
  await app.controller.open();
  app.created[0].hear('first');
  assert.equal(app.logs.length, 1);

  // Entry settles to waiting for answer ('thinking') or a specific error before close():
  app.logs[0].status = { text: 'The agent is waiting for your reply…', state: 'thinking' };
  app.controller.close();
  assert.deepEqual(app.logs[0].status, { text: 'The agent is waiting for your reply…', state: 'thinking' });
});
