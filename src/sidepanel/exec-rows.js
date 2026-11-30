// The rows of the approval card that shows what a local action would do.
//
// The card used to be one block of text. A line inside a command could then
// pass for one of the card's own labels, and a long line was cut off
// sideways. Every line is a row of its own here: the note and the labels
// come from the translator and never from the worker, and the text of the
// worker only ever lands in a text element of its own.
//
// The rows are built without a DOM, so the layout can be tested on its own
// and later be used for other kinds of call.
//
// A connector call uses the same rows: the connector, its kind, the
// destination and the tool are fields of their own, and the arguments the
// model sent are a body of lines. The name of a server, the name of a tool
// and an argument are all text of the worker, so they land in text rows and
// nowhere else.

/**
 * Characters that do not show, or that reorder the text around them.
 *
 * U+2028 and U+2029 are line separators the way a line feed is, but no
 * split on "\n" sees them: they are written out like the other hidden
 * characters, so a command cannot hide a line break in the middle of it.
 */
const HIDDEN_CHARS = '\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u00AD\\u061C\\u180E\\u200B-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2060-\\u206F\\uFEFF';
const HIDDEN = new RegExp(`[${HIDDEN_CHARS}]`, 'g');
const HAS_HIDDEN = new RegExp(`[${HIDDEN_CHARS}]`);

/**
 * The rows of the card, in the order they are drawn.
 *
 * A row is one of:
 *
 *   { kind: 'legend', text }            the note about hidden characters
 *   { kind: 'field', label, text }       a labelled value, e.g. the folder
 *   { kind: 'heading', text }            the label of a body
 *   { kind: 'line', text }               one line of a body
 *
 * The label, the heading and the note are words of the translator. The text
 * of a row is the only place where a word of the worker is written, so a
 * line of a command can never pass for one of the card's own labels.
 *
 * The function is pure: it reads the detail and the translator, and it
 * draws nothing.
 */
export function buildExecRows(execDetail, translator) {
  const t = typeof translator === 'function' ? translator : (key) => key;
  if (!execDetail || typeof execDetail !== 'object') return [];
  const command = typeof execDetail.command === 'string' ? execDetail.command : '';
  const expression = typeof execDetail.expression === 'string' ? execDetail.expression : '';
  const cwd = typeof execDetail.cwd === 'string' ? execDetail.cwd : '';
  const path = typeof execDetail.path === 'string' ? execDetail.path : '';
  const size = Number.isInteger(execDetail.size) ? execDetail.size : null;
  const text = typeof execDetail.text === 'string' ? execDetail.text : '';
  const secret = execDetail.secret === true;
  // The name, the destination and the tool of a connector, and the arguments
  // the model sent. They are text of the worker, so they never become a
  // label of the card.
  const connectorName = typeof execDetail.connectorName === 'string' ? execDetail.connectorName : '';
  const connectorKind = execDetail.connectorKind === 'local' || execDetail.connectorKind === 'remote'
    ? execDetail.connectorKind
    : '';
  const destination = typeof execDetail.destination === 'string' ? execDetail.destination : '';
  const tool = typeof execDetail.tool === 'string' ? execDetail.tool : '';
  const connectorArgs = typeof execDetail.args === 'string' ? execDetail.args : '';
  // The start of a local connector: the program the host resolved, every
  // argument, the working directory and the names of the variables. The
  // values of the variables are secrets and never show.
  const localProgram = typeof execDetail.localProgram === 'string' ? execDetail.localProgram : '';
  const localArgs = Array.isArray(execDetail.localArgs) ? execDetail.localArgs.filter((one) => typeof one === 'string') : [];
  const localCwd = typeof execDetail.localCwd === 'string' ? execDetail.localCwd : '';
  const localEnvNames = Array.isArray(execDetail.localEnvNames) ? execDetail.localEnvNames.filter((one) => typeof one === 'string') : [];

  // One decision for the whole card, so the note at the top is true of
  // every field on it. A line break inside a one-line field counts too,
  // since it is written as \n there.
  const escape = [command, expression, secret ? '' : text].some(needsEscape)
    || [cwd, path].some((value) => needsEscape(value) || /[\r\n]/.test(value))
    || [connectorName, destination, tool].some((value) => needsEscape(value) || /[\r\n]/.test(value))
    || needsEscape(connectorArgs)
    || [localProgram, localCwd].some((value) => needsEscape(value) || /[\r\n]/.test(value))
    || [...localArgs, ...localEnvNames].some(needsEscape);

  const rows = [];
  if (escape) rows.push({ kind: 'legend', text: t('access.approval.exec.escaped') });
  if (command) {
    rows.push(cwd
      ? { kind: 'field', label: t('access.approval.exec.workingDirectory'), text: oneLine(cwd, escape) }
      : { kind: 'field', label: t('access.approval.exec.defaultDirectory'), text: '' });
  }
  if (path) rows.push({ kind: 'field', label: t('access.approval.exec.target'), text: oneLine(path, escape) });
  if (size !== null) rows.push({ kind: 'field', label: t('access.approval.exec.size'), text: String(size) });
  if (secret) {
    rows.push({ kind: 'heading', text: t('access.approval.exec.secretText') });
  } else if (text) {
    rows.push({ kind: 'heading', text: t('access.approval.exec.text') });
    appendLines(rows, text, escape);
  }
  if (command) {
    rows.push({ kind: 'heading', text: t('access.approval.exec.command') });
    appendLines(rows, command, escape);
  }
  if (expression) {
    rows.push({ kind: 'heading', text: t('access.approval.exec.expression') });
    appendLines(rows, expression, escape);
  }
  // The start of a local connector: the program, its arguments, the working
  // directory and the names of the variables. The values of the variables
  // are not here at all: they are secrets.
  if (localProgram) {
    if (connectorName) {
      rows.push({ kind: 'field', label: t('access.approval.exec.connector'), text: oneLine(connectorName, escape) });
    }
    rows.push({ kind: 'field', label: t('access.approval.exec.localProgram'), text: oneLine(localProgram, escape) });
    rows.push(localCwd
      ? { kind: 'field', label: t('access.approval.exec.workingDirectory'), text: oneLine(localCwd, escape) }
      : { kind: 'field', label: t('access.approval.exec.defaultDirectory'), text: '' });
    if (localArgs.length) {
      rows.push({ kind: 'heading', text: t('access.approval.exec.arguments') });
      appendLines(rows, localArgs.join('\n'), escape);
    }
    if (localEnvNames.length) {
      rows.push({ kind: 'heading', text: t('access.approval.exec.localVariables') });
      appendLines(rows, localEnvNames.join('\n'), escape);
    }
  } else if (connectorName || connectorKind || destination || tool || connectorArgs) {
    // A connector call: the connector, the tool and the arguments, each of
    // them a row of its own. Two connectors with a tool of the same name give
    // two different cards, because the name and the destination are part of it.
    if (connectorName) {
      rows.push({ kind: 'field', label: t('access.approval.exec.connector'), text: oneLine(connectorName, escape) });
    }
    if (connectorKind) {
      rows.push({
        kind: 'field',
        label: t('access.approval.exec.connectorKind'),
        text: t(connectorKind === 'local' ? 'access.approval.exec.connectorLocal' : 'access.approval.exec.connectorRemote'),
      });
    }
    if (destination) {
      rows.push({ kind: 'field', label: t('access.approval.exec.destination'), text: oneLine(destination, escape) });
    }
    if (tool) {
      rows.push({ kind: 'field', label: t('access.approval.exec.tool'), text: oneLine(tool, escape) });
    }
    rows.push({ kind: 'heading', text: t('access.approval.exec.arguments') });
    appendLines(rows, connectorArgs, escape);
  }
  return rows;
}

/**
 * The lines of a body, one row each, added to `rows`. A loop and not a
 * spread: a spread passes one argument per line, and a body with very many
 * lines can pass the number of arguments a call takes.
 */
function appendLines(rows, text, escape) {
  for (const line of visibleText(text, escape).split('\n')) rows.push({ kind: 'line', text: line });
}

/**
 * A value that belongs on its label's line: line breaks are written out.
 * Any line break sets the card to escape, so a typed "\n" shows as "\\n".
 */
function oneLine(text, escape) {
  return visibleText(text, escape).replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

/** True when the text holds a hidden character, or a "\u{" of its own. */
function needsEscape(text) {
  if (!text) return false;
  const value = String(text);
  return HAS_HIDDEN.test(value) || value.includes('\\u{');
}

/**
 * Text exactly as it would run. Characters that do not show, or that reorder
 * what is shown (control characters, zero-width and bidirectional marks),
 * are written out as \u{...}, so the card cannot look like a different
 * command. Tabs and line breaks stay as they are.
 *
 * When the card needs no escape, text is shown as is, so an ordinary
 * Windows path keeps single backslashes. Otherwise every backslash is
 * doubled first: then a single "\u{" can only be an escape, and a command
 * that types "\u{202E}" cannot pass for one that holds U+202E. The card
 * says so in its first row whenever this happens.
 */
function visibleText(text, escape) {
  const value = String(text);
  if (!escape) return value;
  return value.replace(/\\/g, '\\\\').replace(HIDDEN,
    (ch) => `\\u{${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}}`);
}
