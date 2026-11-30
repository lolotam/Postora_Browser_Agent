// The questions the worker asks the user, through the panel.
//
// The worker cannot ask a question on its own: the user is in the panel, and
// only a panel of this extension may answer. A question is a message on the
// port of the panel, with an id of its own. The answer comes back on the same
// port and counts once: a second answer to the same question is ignored, and
// an answer from a port that was not asked is ignored too.
//
// No answer is a refusal. A question nobody answers within two minutes is
// refused, so a sign-in never waits for the user forever.

/** How long a question waits for its answer. */
export const CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;

/** The message that asks a question. */
export const CONFIRM_QUESTION = 'connectors-confirm';

/** The message that answers a question. */
export const CONFIRM_ANSWER = 'connectors-confirm-answer';

/** The message that says the worker has the port and may ask. */
export const CONFIRM_READY = 'connectors-confirm-ready';

/**
 * The channel of the questions.
 *
 * It is built with `createConfirmChannel`; a test gives it its own ports and
 * its own time.
 */
export function createConfirmChannel({ timeoutMs = CONFIRM_TIMEOUT_MS, isTrusted = () => true } = {}) {
  // The ports that may answer, the newest last. The panel that opened its
  // port for the question is the one that is asked.
  const ports = [];
  // The questions that wait for an answer, by their id.
  const waiting = new Map();
  let counter = 0;

  /** A port joins the channel. Only a trusted one may answer. */
  function addPort(port) {
    if (!port || typeof port.postMessage !== 'function') return false;
    // A port that is not the panel of this extension may not answer.
    if (!isTrusted(port)) return false;
    if (ports.includes(port)) return true;
    ports.push(port);
    port.onMessage?.addListener?.((msg) => { answer(port, msg); });
    port.onDisconnect?.addListener?.(() => { removePort(port); });
    return true;
  }

  /** A port is gone: every question it was asked is refused. */
  function removePort(port) {
    const index = ports.indexOf(port);
    if (index >= 0) ports.splice(index, 1);
    for (const [id, entry] of [...waiting.entries()]) {
      if (entry.port !== port) continue;
      waiting.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
  }

  /** The answer of a panel to a question. */
  function answer(port, msg) {
    if (msg?.type !== CONFIRM_ANSWER) return;
    const id = String(msg.id ?? '');
    const entry = waiting.get(id);
    // An answer to a question that is not asked, or an answer from another
    // port, is not an answer at all.
    if (!entry || entry.port !== port) return;
    waiting.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(msg.allowed === true);
  }

  /**
   * Asks the user a question.
   *
   * The answer is a yes or a no. Nobody to ask means a no: the flow refuses
   * whatever it may not do without the user.
   */
  function ask(info) {
    const port = ports[ports.length - 1];
    if (!port) return Promise.resolve(false);
    const id = `cf_${++counter}`;
    const question = {
      type: CONFIRM_QUESTION,
      id,
      kind: String(info?.kind ?? ''),
      url: String(info?.url ?? ''),
      reason: String(info?.reason ?? ''),
      // The server that would get the address, when the question is about an
      // address the user called a secret.
      recipient: String(info?.recipient ?? ''),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve(false);
      }, timeoutMs);
      // The worker may not hold the process open for a question nobody
      // answers, so the timer does not keep it alive.
      timer?.unref?.();
      waiting.set(id, { port, resolve, timer });
      try {
        port.postMessage(question);
      } catch {
        // The panel is gone: the question is refused.
        waiting.delete(id);
        clearTimeout(timer);
        resolve(false);
      }
    });
  }

  return { addPort, removePort, ask, ports };
}
