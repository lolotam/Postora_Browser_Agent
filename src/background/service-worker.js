// Background coordinator: routes each side panel to its session's runner,
// answers settings and model-list requests, and owns the ChatGPT sign-in.

import { SessionRunner } from './session-runner.js';
import { createConnectorService } from './connectors.js';
import { createConfirmChannel } from './connector-confirm.js';
import { setSharedAuthHandlers } from '../connectors/auth.js';
import { testProviderSlot } from '../agent/model-session.js';
import { accountLoginState, cancelAccountLogin, requestedProvider, startAccountLogin, submitAccountInput, withKeepAlive } from './account-login.js';
import { fastClientFor } from '../fast/clients.js';
import { fastRequestConfig } from '../fast/provider-config.js';
import { listFastModels } from '../fast/catalog.js';
import { accountsIn, exportBackup, importBackup } from '../lib/backup.js';
import { signInOpenRouter } from '../providers/openrouter-auth.js';
import { errorResponse } from '../lib/errors.js';
import { COMPATIBLE_PRESETS, FAST_PRESETS, loadSettings, modelListRoute, saveSettings, slotModels } from '../lib/settings.js';
import { accountStatus, getValidCredential, signOut } from '../providers/account-auth.js';
import { importCodexAuthJson } from '../providers/chatgpt-auth.js';
import { listChatgptModels } from '../providers/chatgpt.js';
import { CLAUDE_CODE_IDENTITY, anthropicEfforts, listAnthropicModels } from '../providers/anthropic.js';
import { headerRules } from './header-rules.js';
import { listCompatibleModels } from '../providers/openai-compatible.js';
import { listGrokModels } from '../providers/responses.js';
import { listGeminiModels } from '../providers/named-api.js';
import { listKimiModels } from '../providers/kimi.js';
import { planAccountProvider } from '../providers/plan-account.js';
import { BrowserController } from '../browser/controller.js';
import * as store from '../sessions/store.js';
import * as tabSessions from '../sessions/tab-sessions.js';
import * as voiceClaims from '../sessions/voice-claims.js';
import { createVoiceAccess } from './voice-access.js';
import {
  DRIVE_CREDENTIALS_CONSENT_KEY,
  afterGoogleSignIn,
  backUpToDrive,
  backupWatches,
  getDriveCredentialsConsent,
  restoreFromDrive,
  setDriveCredentialsConsent,
} from '../lib/drive-backup.js';
import { googleAccount } from '../lib/google-account.js';
import { forgetNotification, openFromNotification } from './notifications.js';
import { isMicRelay } from '../sidepanel/voice.js';
import { installTabPanels } from './tab-panels.js';
import { isSidePanelSender } from '../permissions/panel-sender.js';
import { createAccessPreferenceStore } from '../permissions/access-preference.js';
import { ASK_FIRST, FULL_ACCESS } from '../permissions/policy.js';
import { createUpdateService, ensureAlarm, UPDATE_ALARM_NAME } from './update-service.js';
// @store-strip-start
import { nativeRequest, runNativeCommand } from '../native/client.js';
// @store-strip-end
// @store-strip-start
import { installUpdate } from './update-install.js';
// @store-strip-end

const GROUP_COLORS = ['cyan', 'blue', 'green', 'yellow', 'purple', 'pink', 'orange', 'red'];
const runners = new Map(); // sessionId → SessionRunner
// The access mode the owner chose to remember for this profile. The worker is
// the only one that reads or writes it, and it is started with the worker:
// until its protection call has resolved, every chat starts at Ask first.
const accessPref = createAccessPreferenceStore();
accessPref.init();
accessPref.subscribe((preference) => postToPanels({ type: 'access-preference-state', accessPreference: preference }));
// The connectors of the Settings page: the worker owns the keys, the
// connections and the approvals of every connector.
// The questions the worker asks the user go to the panel: only a panel of
// this extension may answer them, and no answer is a refusal.
const connectorConfirm = createConfirmChannel({ isTrusted: (port) => isSidePanelSender(port.sender) });
setSharedAuthHandlers({ confirm: (info) => connectorConfirm.ask(info) });
const connectorService = createConnectorService();
const loading = new Map(); // sessionId → Promise<SessionRunner>
const panels = new Set(); // every open panel port, for list updates and sign-in errors
// The live panel connections, by their name. The name carries the session and
// the panel, so a request of the voice path can be checked against the
// connection it claims to come from.
const panelPorts = new Map();
// Blank sessions handed to a panel that has not connected yet; two panels opening
// at once must not both get the same one.
const reserved = new Set();
const RESERVATION_MS = 10000;
const DRIVE_BACKUP_DELAY_MS = 3000; // one upload for a burst of changes (a save writes several keys)
export const IDLE_RUNNER_TTL_MS = 5 * 60_000;
let driveBackupTimer = null;
let idleEvictTimer = null;
// The gate of the tasks while the extension updates itself: the panel that
// holds it owns it, and it is given back when that panel goes or after a
// quarter of an hour.
let updateGate = null;
const UPDATE_GATE_MS = 15 * 60 * 1000;
const updateInProgress = () => Boolean(updateGate && updateGate.until > Date.now());

export function evictIdleRunners({ now = Date.now(), maxIdleMs = IDLE_RUNNER_TTL_MS } = {}) {
  let evicted = 0;
  for (const [id, runner] of [...runners.entries()]) {
    if (
      runner.running
      || runner.ports.size > 0
      || runner.pendingQuestion
      || runner.saveTimer
      || runner.access?.mode === FULL_ACCESS
    ) continue;
    const idleFor = now - (runner.lastActiveAt ?? 0);
    if (idleFor >= maxIdleMs) {
      runners.delete(id);
      evicted += 1;
    }
  }
  return evicted;
}

function scheduleIdleEviction(delayMs = IDLE_RUNNER_TTL_MS) {
  clearTimeout(idleEvictTimer);
  idleEvictTimer = setTimeout(() => {
    evictIdleRunners();
  }, delayMs);
}

// The browser the voice path borrows tabs with. One controller: the input of
// two voice commands never runs at the same time, so they cannot fight over
// the tab they work on.
const voiceBrowser = new BrowserController({ title: 'Postora voice' });
let voiceInputQueue = Promise.resolve();
function withVoiceBrowser(task) {
  const run = voiceInputQueue.then(task);
  voiceInputQueue = run.catch(() => {});
  return run;
}

// The worker's side of the voice path: the only place that may change a page
// for a spoken command, and the only place that may ask the authority about
// one.
const voiceAccess = createVoiceAccess({
  getRunner: (sessionId) => runnerFor(sessionId),
  panelPorts,
  voiceBrowser,
  withVoiceBrowser,
  ownerOfTab: (sessionId, tab) => isTakenByOther(sessionId, tab) || sessionWorkingIn(sessionId, tab),
});


installTabPanels().catch(() => console.warn('Could not initialize tab panels.'));
chrome.runtime.onInstalled.addListener(installHeaderRules);
chrome.runtime.onStartup.addListener(installHeaderRules);
// A worker that wakes after this file changes still has to install the rules.
// onInstalled does not run for that wake.
installHeaderRules();
// The release check: an alarm every six hours, and a check when a panel
// opens. The service itself keeps it to one check per half hour, so an alarm
// and a panel opening together are one request.
const updateService = createUpdateService({
  onChange: (updateInfo) => postToPanels({ type: 'update-info', updateInfo }),
});
// The alarm is made once and not again: a worker that wakes often must not
// start the six hours over every time.
void ensureAlarm();
// A browser without the alarms API has no listener and no crash.
chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm.name === UPDATE_ALARM_NAME) void updateService.check({ force: true });
});
chrome.tabs.onRemoved.addListener((tabId) => tabSessions.unbindTab(tabId));
// chrome.notifications exists only once the optional permission is granted, so the
// listeners are added at start-up when it is, and again when it is granted later.
listenToNotifications();
chrome.permissions.onAdded.addListener(listenToNotifications);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !backupWatches(changes)) return;
  clearTimeout(driveBackupTimer);
  // Turning credential consent off replaces the current Drive file with a
  // credential-free one at once instead of waiting for the debounce timer.
  if (changes[DRIVE_CREDENTIALS_CONSENT_KEY] && changes[DRIVE_CREDENTIALS_CONSENT_KEY].newValue !== true) {
    void (async () => {
      if (await googleAccount()) await backUpToDrive({ force: true });
    })();
    return;
  }
  driveBackupTimer = setTimeout(async () => {
    if (await googleAccount()) await backUpToDrive();
  }, DRIVE_BACKUP_DELAY_MS);
});

// Only this extension's own requests change; see header-rules.js for why each
// provider needs its rule.
async function installHeaderRules() {
  const rules = headerRules({
    extensionId: chrome.runtime.id,
    extensionVersion: chrome.runtime.getManifest().version,
    claudeCliVersion: CLAUDE_CODE_IDENTITY.version,
  });
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: rules.map((rule) => rule.id), addRules: rules });
}

function listenToNotifications() {
  if (!chrome.notifications || listenToNotifications.done) return;
  listenToNotifications.done = true;
  chrome.notifications.onClicked.addListener((id) => openFromNotification(id, {
    sessionExists: async (sessionId) => Boolean((await store.loadSession(sessionId))?.meta),
    bindTab: (tabId, sessionId) => tabSessions.bindTab(tabId, sessionId),
    notifyPanels: postToPanels,
  }));
  chrome.notifications.onClosed.addListener((id) => forgetNotification(id));
}

async function runnerFor(sessionId) {
  if (runners.has(sessionId)) return runners.get(sessionId);
  if (!loading.has(sessionId)) {
    loading.set(sessionId, (async () => {
      // The mode a chat opens in is read before the session loads and checked
      // again right before the runner is published: a choice that was made
      // while it loaded must not be overtaken by the mode it read earlier.
      await accessPref.ready;
      const revisionAtStart = accessPref.profileRevision;
      const modeAtStart = accessPref.effectiveDefaultMode();
      const loaded = await store.loadSession(sessionId);
      if (!loaded?.meta) throw new Error('This session no longer exists.');
      const initialAccessMode = accessPref.profileRevision === revisionAtStart ? modeAtStart : ASK_FIRST;
      const runner = new SessionRunner({
        meta: loaded.meta,
        body: loaded,
        color: GROUP_COLORS[runners.size % GROUP_COLORS.length],
        isTakenByOther,
        onSessionsChanged: broadcastSessions,
        initialAccessMode,
        onAccessModeChange: changeAccessMode,
        getProfileAccess: () => accessPref.snapshot(),
        // No task starts while the extension updates itself: the reload would
        // end it in the middle.
        canStartTask: () => !updateInProgress(),
      });
      runners.set(sessionId, runner);
      return runner;
    })().finally(() => loading.delete(sessionId)));
  }
  return loading.get(sessionId);
}

/** What the store needs from the live chats; each request adds what is its own. */
function liveAccessHooks() {
  return {
    anyFull: () => [...runners.values()].some((runner) => runner.access.mode === FULL_ACCESS),
    downgradeAll: () => {
      for (const runner of [...runners.values()]) {
        try {
          runner.forceDowngradeToAskFirst();
        } catch {
          // Never let one runner failure stop remaining profile-wide revocations.
        }
      }
    },
  };
}

/**
 * A chat asked for a mode. The store checks the request against the profile,
 * writes it when it is to be remembered, and only then is the chat's own
 * authority asked: its session revision is checked before anything is written.
 */
function changeAccessMode({ runner, mode, acknowledged, expectedRevision, expectedProfileRevision }) {
  return accessPref.setMode({ mode, acknowledged, expectedProfileRevision }, {
    ...liveAccessHooks(),
    precheckFull: () => {
      if (runner.disposed) return { reason: 'disposed' };
      return typeof expectedRevision === 'number' && expectedRevision === runner.access.revision
        ? null
        : { reason: 'stale-revision' };
    },
    applyFull: () => (runner.disposed
      ? { ok: false, reason: 'disposed' }
      : runner.access.setMode(FULL_ACCESS, { trusted: true, acknowledged: true, expectedRevision })),
  });
}

/** The title of another session that is running a task in this tab's group, or null. */
function isTakenByOther(selfId, tab) {
  // A session that is working in this very tab holds it, even when the tab is
  // not in a group: the user may have ungrouped it, or the group may be gone.
  for (const runner of runners.values()) {
    if (runner.id === selfId || !runner.running) continue;
    if (runner.browser.tabId === tab.id) return runner.title || 'another session';
  }
  if (tab.groupId === undefined || tab.groupId < 0) return null;
  for (const runner of runners.values()) {
    if (runner.id !== selfId && runner.running && runner.browser.groupId === tab.groupId) return runner.title || 'another session';
  }
  return null;
}

/**
 * The task of the session itself that is working in this tab. The voice path
 * belongs to a session too: it does not work on the page of a task that is
 * still running.
 */
function sessionWorkingIn(sessionId, tab) {
  const runner = runners.get(sessionId);
  if (!runner?.running) return null;
  if (runner.browser.tabId === tab.id || runner.browser.ownsTab(tab)) return runner.title || 'this session';
  return null;
}

function broadcastSessions() {
  for (const port of panels) {
    try {
      port.postMessage({ type: 'sessions-changed' });
    } catch {
      panels.delete(port);
    }
  }
}

/**
 * Sends the new state of the connectors to every open panel.
 *
 * A connector that was switched in one panel is switched everywhere, so the
 * Settings page and the `+` menu of every panel show the same thing. The
 * state is the list the worker holds: the panel never decides it.
 */
function broadcastConnectors(answer) {
  if (!Array.isArray(answer?.connectors)) return;
  postToPanels({ type: 'connectors-state', revision: answer.revision ?? 0, connectors: answer.connectors });
}

chrome.runtime.onConnect.addListener((port) => {
  // Authenticate before the port joins any panel set: an untrusted port gets
  // no replay, no queued message and no place in the worker's state.
  if (!isSidePanelSender(port.sender)) {
    port.disconnect();
    return;
  }
  // The port name carries the panel: 'panel:<session>' or, when the panel
  // takes part in the voice path, 'panel:<session>:<panel>'.
  const [kind, sessionId, panelId] = port.name.split(':');
  // The port of the questions: the panel opens it when it signs a connector
  // in, and the worker asks the user through it.
  if (kind === 'connectors') {
    if (!connectorConfirm.addPort(port)) {
      port.disconnect();
      return;
    }
    // The panel waits for this before it asks for a sign-in, so the worker
    // never starts a flow it cannot ask a question in.
    try {
      port.postMessage({ type: 'connectors-confirm-ready' });
    } catch {
      connectorConfirm.removePort(port);
    }
    return;
  }
  if (kind !== 'panel' || !sessionId) return;
  panels.add(port);
  panelPorts.set(port.name, port);
  reserved.delete(sessionId);
  port.onDisconnect.addListener(() => {
    panels.delete(port);
    if (panelPorts.get(port.name) === port) panelPorts.delete(port.name);
    // The panel is gone: the tabs it held are freed. The authorization of
    // every one of them is withdrawn at once, and each tab is given back when
    // its own cleanup is over.
    if (panelId) void releaseVoiceClaims(panelId);
    scheduleIdleEviction();
  });
  // A panel whose port closed when the worker stopped reconnects as it sends, so
  // its task arrives while the session is still loading; it waits for the runner
  // instead of being dropped.
  const early = [];
  const hold = (msg) => early.push(msg);
  port.onMessage.addListener(hold);
  runnerFor(sessionId).then(
    (runner) => {
      port.onMessage.removeListener(hold);
      runner.attach(port, early);
    },
    () => port.postMessage({ type: 'session-missing' }),
  );
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The microphone window talks to the side panel. It is not a worker request,
  // and an unknown type here would be reported as a failed call.
  if (isMicRelay(msg)) {
    sendResponse({ ok: true });
    return false;
  }
  handleRequest(msg, sender).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse(errorResponse(err)),
  );
  return true;
});

async function handleRequest(msg, sender) {
  // The overlay's Stop is a page's only request. Everything else comes from
  // our own side panel, before any storage read, write or runner is touched.
  if (msg.type !== 'overlay-stop' && !isSidePanelSender(sender)) throw new Error('untrusted sender');
  switch (msg.type) {
    case 'openrouter-login':
      if (!isSidePanelSender(sender)) throw new Error('Sign-in requires the extension settings panel.');
      return withKeepAlive(() => signInOpenRouter());
    // @store-strip-start
    case 'project-list-ui': {
      if (!isSidePanelSender(sender)) throw new Error('Project listing requires the extension panel.');
      const runner = await runnerFor(msg.sessionId);
      if (!runner.project) throw new Error('No project is linked.');
      return (await nativeRequest({ type: 'project-list', root: runner.project.root, path: msg.path ?? '.' })).result;
    }
    case 'project-pick': {
      if (!isSidePanelSender(sender)) throw new Error('Project selection requires the extension panel.');
      const result = await runNativeCommand({ command: "Add-Type -AssemblyName System.Windows.Forms; $picker = New-Object System.Windows.Forms.FolderBrowserDialog; $picker.Description = 'Select a Postora project'; if ($picker.ShowDialog() -eq 'OK') { Write-Output $picker.SelectedPath }; $picker.Dispose()", timeout_ms: 60000 });
      if (result.exitCode !== 0) throw new Error(result.output || 'Folder selection failed.');
      return result.output.trim();
    }
    // @store-strip-end
    // @store-strip-start
    case 'connectors-local-start': {
      // A program of the computer of the user starts only from the panel of
      // the extension, and only after the card of the user.
      if (!isSidePanelSender(sender)) throw new Error('Starting a local connector requires the extension panel.');
      const runner = await runnerFor(msg.sessionId);
      return runner.startLocalConnector(msg.id);
    }
    case 'connectors-local-stop': {
      // The stop comes from the panel too: only the user stops a program.
      if (!isSidePanelSender(sender)) throw new Error('Stopping a local connector requires the extension panel.');
      const runner = await runnerFor(msg.sessionId);
      return runner.stopLocalConnector(msg.id);
    }
    case 'connectors-local-state': {
      // The page reads the state of the program: what it is, and what it
      // wrote to its error output.
      if (!isSidePanelSender(sender)) throw new Error('Reading a local connector requires the extension panel.');
      const runner = await runnerFor(msg.sessionId);
      return runner.localConnectorState(msg.id);
    }
    // @store-strip-end
    case 'overlay-stop':
      return stopFromPage(sender);
    case 'get-access-preference':
      await accessPref.ready;
      return accessPref.snapshot();
    case 'set-access-remember':
      return accessPref.setRemember({
        remember: msg.remember,
        acknowledged: msg.acknowledged === true,
        expectedProfileRevision: msg.expectedProfileRevision,
      }, liveAccessHooks());
    case 'get-settings':
      return { settings: await loadSettings(), presets: COMPATIBLE_PRESETS, fastPresets: FAST_PRESETS };
    case 'save-settings':
      return saveSettings(msg.settings);
    case 'auth-status':
      return authStatusFor(requestedProvider(msg));
    case 'backup-export':
      await Promise.all([...runners.values()].map((runner) => runner.save()));
      return exportBackup();
    case 'backup-import': {
      // A sign-in still running would poll, keep its tab and overwrite the
      // record the file brings.
      for (const provider of Object.keys(accountsIn(msg.data))) await cancelAccountLogin(provider);
      const restored = await importBackup(msg.data);
      broadcastSessions();
      return restored;
    }
    case 'auth-start':
      return startAccountLogin(requestedProvider(msg), { post: postToPanels });
    case 'auth-cancel':
      await cancelAccountLogin(requestedProvider(msg));
      return null;
    case 'auth-input':
      return submitAccountInput(requestedProvider(msg), msg.attemptId, msg.value);
    case 'auth-import':
      // A sign-in still running would poll, keep its tab and keep the worker awake.
      await cancelAccountLogin('chatgpt');
      await importCodexAuthJson(msg.text);
      return authStatusFor('chatgpt');
    case 'auth-logout': {
      const provider = requestedProvider(msg);
      await cancelAccountLogin(provider);
      await signOut(provider);
      return authStatusFor(provider);
    }
    case 'fast-test': {
      const config = fastRequestConfig(msg.config);
      const ask = fastClientFor(config);
      const { answers, model } = await ask({
        ...config,
        state: { message: 'Hello, can you hear me?' },
        questions: { greeting: { type: 'noul', instructions: 'The message is a greeting or a connection check.' } },
      });
      return { model, noul: answers.greeting?.noul ?? null };
    }
    case 'provider-test':
      return withKeepAlive(async () => testProviderSlot(msg.slot, await loadSettings()));
    case 'list-fast-models': {
      return listFastModels(msg.config);
    }
    case 'list-models': {
      const settings = msg.settings ?? (await loadSettings());
      // The model list needs a valid token, and a refresh takes longer than the
      // worker may idle, so it is kept awake until the token is stored.
      const route = modelListRoute(settings);
      if (route === 'chatgpt') return withKeepAlive(() => listChatgptModels());
      if (route === 'claude') {
        return withKeepAlive(async () => {
          const list = await listAnthropicModels({ auth: settings.claude?.auth ?? 'account', apiKey: settings.claude?.apiKey ?? '' });
          return withChosenModel(list, settings.claude?.model);
        });
      }
      if (route === 'grok') return withKeepAlive(() => listGrokModels());
      if (route === 'gemini') return withKeepAlive(() => listGeminiModels(settings.gemini));
      if (route === 'kimi') return withKeepAlive(() => listKimiModels(settings.kimi));
      const accountProvider = planAccountProvider(settings);
      if (accountProvider) {
        await getValidCredential(accountProvider, { signal: AbortSignal.timeout(30000) });
        // These account catalogs are fixed by the supported coding product;
        // account tokens must never be sent to a user-editable endpoint.
        return [{ id: accountProvider === 'minimax' ? 'MiniMax-M3.1-Flash' : 'glm-5.3', efforts: accountProvider === 'minimax' ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['on', 'off'] }];
      }
      const preset = settings.compatible.preset;
      let list = [];
      try {
        // The agent works through tool calls, so models known not to support them are left out.
        list = (await listCompatibleModels(settings.compatible.baseUrl, settings.compatible.apiKey)).filter((m) => !m.decision && m.tools !== false);
      } catch (err) {
        // A provider that serves no list of its own falls back to the preset's.
        if (!slotModels(preset, []).length) throw err;
      }
      return slotModels(preset, list);
    }
    case 'sessions-list':
      return (await store.listSessions()).map((meta) => ({ ...meta, running: Boolean(runners.get(meta.id)?.running) }));
    case 'session-create': {
      const meta = await store.createStoredSession();
      broadcastSessions();
      return meta;
    }
    case 'session-rename':
      await store.renameSession(msg.id, msg.title);
      await runners.get(msg.id)?.rename(String(msg.title).trim());
      broadcastSessions();
      return null;
    case 'session-delete':
      return deleteSession(msg.id);
    case 'drive-credentials-consent-get':
      return { includeCredentials: await getDriveCredentialsConsent() };
    case 'drive-credentials-consent-set': {
      const includeCredentials = await setDriveCredentialsConsent(msg.includeCredentials === true);
      if (!includeCredentials && await googleAccount()) {
        clearTimeout(driveBackupTimer);
        await backUpToDrive({ force: true });
      }
      return { includeCredentials };
    }
    case 'drive-after-sign-in':
      return afterGoogleSignIn();
    case 'drive-backup-now':
      await Promise.all([...runners.values()].map((runner) => runner.save()));
      return backUpToDrive({ force: true });
    case 'drive-restore': {
      const restored = await restoreFromDrive();
      broadcastSessions();
      return restored;
    }
    // The Connectors page of the Settings. The panel never holds a key and
    // never talks to a server: it asks the worker and shows the answer.
    case 'connectors-list':
      return connectorService.list();
    case 'connectors-add': {
      const answer = await connectorService.add(msg.connector ?? {});
      broadcastConnectors(answer);
      return answer;
    }
    case 'connectors-update': {
      const answer = await connectorService.update(msg.id, {
        ...(msg.patch && typeof msg.patch === 'object' ? msg.patch : {}),
        revision: msg.revision,
      });
      broadcastConnectors(answer);
      return answer;
    }
    case 'connectors-remove': {
      const answer = await connectorService.remove(msg.id, msg.revision, {
        onlyOnboardingDraft: msg.onlyOnboardingDraft === true,
        onboardingLease: typeof msg.onboardingLease === 'string' ? msg.onboardingLease : '',
      });
      broadcastConnectors(answer);
      return answer;
    }
    case 'connectors-test':
      return connectorService.test(msg.id);
    case 'connectors-signin':
      // The sign-in opens a window of the browser and waits for the user, so
      // the worker stays awake while it runs.
      return withKeepAlive(() => connectorService.signIn(msg.id, {
        clientId: msg.clientId,
        onboardingLease: typeof msg.onboardingLease === 'string' ? msg.onboardingLease : '',
      }));
    case 'connectors-signout':
      return connectorService.signOut(msg.id);
    case 'connectors-review':
      return connectorService.review(msg.id);
    case 'connectors-approve':
      return connectorService.approve(msg.id, msg.reviewId, msg.choices);
    case 'connectors-import-preview':
      return connectorService.importPreview(msg.text ?? '');
    case 'connectors-import-commit':
      return connectorService.importCommit(msg.text ?? '', msg.keys ?? []);
    case 'tab-session':
      return sessionForTab(await chrome.tabs.get(msg.tabId));
    case 'bind-tab':
      return tabSessions.bindTab(msg.tabId, msg.sessionId);
    case 'tab-owner':
      return tabOwner(await chrome.tabs.get(msg.tabId), msg.sessionId, msg.panelId);
    case 'voice-claim':
      return voiceAccess.handleClaim(msg, sender);
    case 'voice-release':
      await voiceAccess.releaseClaim(msg.tabId, msg.panelId, msg.token);
      return null;
    case 'voice-release-all':
      await voiceAccess.releasePanel(msg.panelId);
      return null;
    case 'voice-cancel':
      await voiceAccess.cancelCommand(msg, sender);
      return null;
    case 'voice-action':
      return voiceAccess.handleAction(msg, sender);
    // The release the panel shows and the state it needs before it offers the
    // update. The check itself is the worker's: the panel only asks.
    case 'update-check':
      return updateService.check({ force: msg.force === true });
    case 'update-state':
      return {
        updateInfo: await updateService.info(),
        agentRunning: [...runners.values()].some((runner) => runner.running),
        updating: updateInProgress(),
      };
    case 'update-begin': {
      // The gate of the tasks: while the extension updates itself, no task
      // starts, and the reload does not end one in the middle. Only the panel
      // of this extension may ask for it, and only one panel holds it.
      if (!isSidePanelSender(sender)) throw new Error('The update gate requires the extension panel.');
      if (updateGate && updateGate.until > Date.now()) {
        const busy = new Error('Another update is already running.');
        busy.code = 'busy';
        throw busy;
      }
      if ([...runners.values()].some((runner) => runner.running)) {
        const busy = new Error('A task is running.');
        busy.code = 'busy';
        throw busy;
      }
      const token = crypto.randomUUID();
      updateGate = { token, until: Date.now() + UPDATE_GATE_MS };
      return { token };
    }
    case 'update-end': {
      // Only the panel that holds the gate may give it back.
      if (!isSidePanelSender(sender)) throw new Error('The update gate requires the extension panel.');
      if (!updateGate || msg.token !== updateGate.token) throw new Error('The update gate belongs to another panel.');
      updateGate = null;
      return null;
    }
    // @store-strip-start
    case 'update-install': {
      // The update is started by the user, in the panel of this extension, and
      // by nobody else: the agent has no way to send this.
      if (!isSidePanelSender(sender)) throw new Error('Installing an update requires the extension panel.');
      if (updateInProgress()) {
        const busy = new Error('An update is already running.');
        busy.code = 'busy';
        throw busy;
      }
      // The gate is taken for the time of the update: no task starts while
      // the release is put in place.
      const token = crypto.randomUUID();
      // It does not expire: it is given back when the host has answered.
      updateGate = { token, until: Number.POSITIVE_INFINITY };
      try {
        // The download of a release takes longer than the worker may be idle:
        // it is kept awake until the host answers.
        return await withKeepAlive(() => installUpdate(msg.version, {
          isBusy: () => [...runners.values()].some((runner) => runner.running),
          onProgress: (stage) => postToPanels({ type: 'update-progress', stage }),
        }));
      } finally {
        if (updateGate?.token === token) updateGate = null;
      }
    }
    // @store-strip-end
    default:
      throw new Error(`Unknown request ${msg.type}`);
  }
}

/**
 * Gives every lease of a panel back, and the command it was holding with
 * them. The panel is gone: nothing of it may run any more.
 */
async function releaseVoiceClaims(panelId) {
  await voiceAccess.releasePanel(panelId);
}
function sessionForTab(tab) {
  return tabSessions.sessionForTab(tab, {
    ownerOf: groupOwner,
    exists: async (id) => (await store.listSessions()).some((s) => s.id === id),
    createBlank: blankSession,
  });
}

/**
 * The session that is working in this tab, when it is not the one asking. The
 * voice path asks before it acts on a tab, so two sessions never work on the
 * same page. The claim of the voice path counts too: a tab it holds is not
 * free.
 */
function tabOwner(tab, sessionId, panelId) {
  const owner = isTakenByOther(sessionId, tab)
    || sessionWorkingIn(sessionId, tab)
    || voiceClaims.holderOf(tab.id, { exceptPanelId: panelId });
  return { taken: Boolean(owner), owner: owner ?? null };
}

/** The session whose tab group holds the tab; saved sessions count too, since the worker may have restarted. */
async function groupOwner(tab) {
  if (tab.groupId === undefined || tab.groupId < 0) return null;
  const live = [...runners.values()].find((r) => r.browser.ownsTab(tab));
  return live?.id ?? (await store.listSessions()).find((s) => s.groupId === tab.groupId)?.id ?? null;
}

/**
 * A fresh session for a tab that has none. An empty session no panel shows and no
 * other tab is bound to (`excluded`) is reused, so opening tabs does not pile up
 * blank sessions.
 */
async function blankSession(excluded = new Set()) {
  const unused = (await store.listSessions()).find((s) => {
    const runner = runners.get(s.id);
    return !s.titled && !reserved.has(s.id) && !excluded.has(s.id) && !runner?.running && !runner?.ports.size;
  });
  const id = unused?.id ?? (await store.createStoredSession()).id;
  reserved.add(id);
  setTimeout(() => reserved.delete(id), RESERVATION_MS);
  return id;
}

/** The Stop button the overlay draws on a page stops the session working in that tab. */
function stopFromPage(sender) {
  const tabId = sender.tab?.id;
  if (sender.id !== chrome.runtime.id || tabId === undefined) return null;
  for (const runner of runners.values()) {
    if (runner.running && runner.browser.tabId === tabId) runner.stop();
  }
  return null;
}

async function deleteSession(id) {
  const runner = runners.get(id);
  if (runner) {
    runner.dispose();
    await runner.browser.detachAll();
    runners.delete(id);
  }
  await store.deleteSession(id);
  await tabSessions.unbindSession(id);
  broadcastSessions();
  return null;
}

/** The account status of a provider, with the state of any sign-in running for it. */
async function authStatusFor(provider) {
  return { ...await accountStatus(provider), provider, login: accountLoginState(provider) };
}

/**
 * The model the user chose, with the efforts Anthropic's own table gives it,
 * even when the provider's list does not name it. The panel asks for the
 * efforts of the model it shows, and it cannot compute them itself.
 */
function withChosenModel(list, model) {
  const id = String(model ?? '').trim();
  if (!id || list.some((m) => m.id === id)) return list;
  return [...list, { id, name: id, description: '', efforts: anthropicEfforts(id), defaultEffort: null }];
}

/** Sends a message to every open panel. */
function postToPanels(message) {
  for (const port of panels) {
    // A panel that closed its port is not a reason to stop the others.
    try { port.postMessage(message); } catch { /* the panel is gone */ }
  }
  // Auth events and a tab's session change are also sent via runtime messages
  // so a panel that reconnected after a worker restart (no port yet) still
  // hears the failure, the code or the session a notification brought back.
  const RUNTIME_EVENTS = new Set(['auth-success', 'auth-event', 'auth-prompt', 'auth-error', 'tab-session-changed']);
  if (RUNTIME_EVENTS.has(message?.type)) {
    chrome.runtime.sendMessage(message).catch(() => {});
  }
}
