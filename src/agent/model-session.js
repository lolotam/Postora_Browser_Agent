// Builds the model side of a session from settings: the main provider wrapped
// in FallbackSession (with the configured backup) and the fast layer's ask.

import { FallbackSession, emptyLog, handoffMessage } from './fallback-session.js';
import { buildSystemPrompt } from './prompt.js';
import { toolDefinitions } from './tools.js';
import { createFastAsk } from '../fast/clients.js';
import { COMPATIBLE_PRESETS, GEMINI_API_URL, effectiveSettings } from '../lib/settings.js';
import { normalizeMode } from '../permissions/policy.js';
import { AnthropicSession } from '../providers/anthropic.js';
import { ChatgptSession } from '../providers/chatgpt.js';
import { CompatibleSession } from '../providers/openai-compatible.js';
import { GrokAccountSession } from '../providers/responses.js';
import { KimiSession } from '../providers/kimi.js';
import { planAccountProvider, PlanAccountSession } from '../providers/plan-account.js';
import { resolveLanguage, translateFor } from '../sidepanel/i18n.js';

export { createFastAsk };

/**
 * The access mode a session is built with. It may be a snapshot or a getter:
 * a session that is built later (after a compaction, or after the main model
 * failed) must describe the mode that is in force then, not the one that was
 * in force when the session started.
 */
const accessOf = (state) => (typeof state === 'function' ? state() : state);

/**
 * A provider session for one model slot: the main one or settings.fallback.
 * `conversationId` is the saved session's id, so a provider that tracks
 * conversations (OpenCode) sees the same one after the worker restarts.
 *
 * `accessState` is the worker's runtime snapshot of the access mode. It is
 * passed to the prompt of every slot, so the main model and the backup both
 * describe the same mode the worker enforces. It is never read from settings.
 */
function msgFor(settings, key, vars) {
  const lang = resolveLanguage(settings?.uiLanguage, globalThis.chrome?.i18n?.getUILanguage?.());
  return translateFor(lang, key, vars);
}

function createProviderSession(slot, settings, { conversationId, notify = null, accessState = null, connectorTools = [], connectorPrompt = '' } = {}) {
  const tools = toolDefinitions(effectiveSettings(settings), { connectorTools });
  const systemPrompt = buildSystemPrompt(effectiveSettings(settings), { accessState, connectorPrompt });
  if (slot.provider === 'chatgpt') {
    if (!slot.chatgpt.model) throw new Error(msgFor(settings, 'err.chooseChatgptModel'));
    return new ChatgptSession({ ...slot.chatgpt, systemPrompt, tools, notify });
  }
  if (slot.provider === 'claude') {
    if (!slot.claude.model) throw new Error(msgFor(settings, 'err.chooseClaudeModel'));
    return new AnthropicSession({ ...slot.claude, systemPrompt, tools, notify });
  }
  if (slot.provider === 'grok') {
    if (!slot.grok.model) throw new Error(msgFor(settings, 'err.chooseGrokModel'));
    return new GrokAccountSession({ ...slot.grok, systemPrompt, tools, notify });
  }
  if (slot.provider === 'gemini') {
    if (!slot.gemini.model || !slot.gemini.apiKey?.trim()) throw new Error(msgFor(settings, 'err.chooseGeminiModel'));
    return new CompatibleSession({ ...slot.gemini, baseUrl: GEMINI_API_URL, thinkingStyle: 'gemini',
      systemPrompt, tools, sessionId: conversationId, notify, usage: false, strictRedirects: true });
  }
  if (slot.provider === 'kimi') {
    if (!slot.kimi.model) throw new Error(msgFor(settings, 'err.chooseKimiModel'));
    return new KimiSession({ ...slot.kimi, systemPrompt, tools, sessionId: conversationId, notify });
  }
  const c = slot.compatible;
  if (!c.model) throw new Error(msgFor(settings, 'err.chooseModelInSettings'));
  const preset = COMPATIBLE_PRESETS[c.preset] ?? COMPATIBLE_PRESETS.custom;
  const accountProvider = planAccountProvider(slot);
  // The account route uses the preset of the route, so it keeps the preset's
  // usage setting: without it the stream reports no tokens, and a conversation
  // that never reports its size is never compacted.
  if (accountProvider) return new PlanAccountSession({ ...c, accountProvider, thinkingStyle: accountProvider === 'minimax' ? 'minimax' : 'glm', systemPrompt, tools, sessionId: conversationId, notify, usage: Boolean(preset.usage) });
  return new CompatibleSession({ ...c, thinkingStyle: preset.thinkingStyle, systemPrompt, tools, sessionId: conversationId, notify, textToolCalls: Boolean(preset.textToolCalls), usage: Boolean(preset.usage) });
}

const TEST_TIMEOUT_MS = 45000;

/**
 * A real request to a model slot with the tools and prompt a task uses, so a model
 * that rejects tools or the reasoning setting fails here and not in the first task.
 */
export async function testProviderSlot(slot, settings, { timeoutMs = TEST_TIMEOUT_MS } = {}) {
  const session = createProviderSession(slot, settings, {});
  session.addUserMessage('Connection test: reply with the single word OK and do not call any tool.');
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  let turn;
  try {
    // Keep the real schemas, but don't let a connection check become an agent
    // task. No tool is executed and a blank/tool-only answer is not success.
    turn = await session.next({ signal, toolChoice: 'none' });
  } catch (error) {
    if (signal.aborted) throw new Error(msgFor(settings, 'err.testTimeout', { label: slotLabel(slot), seconds: Math.round(timeoutMs / 1000) }), { cause: error });
    throw error;
  }
  const reply = (turn.text || '').trim();
  if (!reply) throw new Error(msgFor(settings, 'err.testEmptyReply'));
  return { ms: Date.now() - started, model: slotLabel(slot), reply: reply.slice(0, 60) };
}

function slotLabel(slot) {
  if (slot.provider === 'chatgpt') return `ChatGPT · ${slot.chatgpt.model}`;
  if (slot.provider === 'claude') return `Claude · ${slot.claude.model}`;
  if (slot.provider === 'grok') return `Grok · ${slot.grok.model}`;
  if (slot.provider === 'gemini') return `Gemini · ${slot.gemini.model}`;
  if (slot.provider === 'kimi') return `Kimi ${slot.kimi.auth === 'account' ? 'Code' : 'API'} · ${slot.kimi.model}`;
  return `${COMPATIBLE_PRESETS[slot.compatible.preset]?.label ?? 'API'} · ${slot.compatible.model}`;
}

/**
 * A fresh FallbackSession. With `seed`, the conversation so far (a neutral log)
 * reaches the new primary as a handoff message: after a task the backup
 * finished, after a settings change, or when a saved session is reopened.
 *
 * `accessState` is the worker's runtime snapshot of the access mode, or a
 * getter that reads it when a session is built. Both slots get it, so the
 * backup cannot describe a different mode than the main model, and a session
 * built later describes the mode that is in force then. Without a snapshot the
 * prompt says Ask first, the mode a session starts in.
 */
export function createModelSession(settings, { notify, seed = null, conversationId, notebook = null, accessState = null, history = '', connectorTools = [], connectorPrompt = '' } = {}) {
  const primary = createProviderSession(settings, settings, { conversationId, notify, accessState: accessOf(accessState), connectorTools, connectorPrompt });
  if (history) primary.addUserMessage(history);
  if (seed?.log?.task) primary.addUserMessage(handoffMessage(seed.log, seed.reason, notebook));
  const backupEnabled = settings.fallback.enabled;
  return new FallbackSession({
    primary,
    createPrimary: (current = accessState) => createProviderSession(settings, settings, { conversationId, notify, accessState: accessOf(current), connectorTools, connectorPrompt }),
    createBackup: backupEnabled ? () => createProviderSession(settings.fallback, settings, { conversationId, notify, accessState: accessOf(accessState), connectorTools, connectorPrompt }) : null,
    labels: { primary: slotLabel(settings), backup: backupEnabled ? slotLabel(settings.fallback) : '' },
    notify,
    log: seed?.log ?? emptyLog(),
    notebook,
    history,
  });
}

/**
 * Settings that require a new model session when they change.
 *
 * The access mode is part of it: the prompt describes the mode the worker
 * enforces, so a mode change has to rebuild the session for the next task.
 * The mode comes from the runtime snapshot only, normalized the same way the
 * policy normalizes it, so a missing or malformed snapshot is Ask first and
 * can never be anything else.
 *
 * The connectors are part of it as well: the session holds the tool list and
 * the system prompt it was built with, so a connector that was switched on,
 * off or changed has to build a new session at the next task. The key covers
 * what the model sees of them: their names, their pins and the choices of the
 * user for their tools.
 */
export function modelSessionKey(settings, { accessState, connectorState } = {}) {
  return JSON.stringify([
    settings.provider,
    settings.connectionRoute,
    settings.chatgpt,
    settings.claude,
    settings.grok,
    settings.gemini,
    settings.kimi,
    settings.compatible,
    settings.fallback,
    settings.vision,
    settings.allowJavascript,
    settings.replyLanguage,
    normalizeMode(accessState?.mode),
    typeof connectorState?.key === 'string' ? connectorState.key : '',
  ]);
}
