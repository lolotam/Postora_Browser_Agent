// The rules of a local connector: what may be started, how it is started, and
// what the program may see of the computer.
//
// A local connector is a program the private host starts on the computer of
// the user and talks to over its standard input and output. The rules are the
// ones of the design of the connectors:
// - the command is a bare name of a short allow-list, resolved to an absolute
//   path, or an absolute path to a file that exists,
// - no shell character is allowed in the command,
// - a `.cmd` shim runs only through cmd.exe, and only when every argument
//   matches a conservative character set,
// - the program gets a minimal environment plus the variables the user
//   listed, by name,
// - the working directory is an existing absolute directory or none,
// - the start is bound to a hash of the program file and to a hash of the
//   command, and both are checked again before every start,
// - the last 8 KB of the standard error is kept for the page of the connector,
// - no message the host sends is larger than 768 KB, because Chrome allows
//   1 MB for one message of a native host.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

/**
 * The most a message the host sends may hold, in bytes after it is encoded.
 * Chrome allows 1 MB for one message of a native host, and the host keeps
 * below it.
 */
export const MAX_MESSAGE_BYTES = 768 * 1024;

/** The most of the standard error of a program that is kept for the page. */
export const MAX_STDERR_BYTES = 8 * 1024;

/**
 * The bare names a command may be when it is not an absolute path. Every one
 * of them is resolved to an absolute path before the program is started, and
 * the resolved path is what the approval is bound to.
 */
export const ALLOWED_COMMANDS = Object.freeze(['node', 'npx', 'uvx']);

/**
 * The characters a shell gives a meaning to. A command may not hold one of
 * them: the program is started without a shell, and a `.cmd` shim is the one
 * case where a shell reads the command line, so the rule is the same for
 * both. Spaces, brackets and commas are left out: they are ordinary in a
 * Windows path, and nothing here runs through a shell unquoted.
 */
const SHELL_CHARACTERS = /[&|<>^%!"'`$*?{}[\];\r\n\t]/;

/**
 * The characters an argument of a `.cmd` shim may hold: letters, digits and
 * `@ / : . _ - = ,`. A path in an argument is written with forward slashes,
 * because a backslash is not in the set.
 */
export const SAFE_ARGUMENT = /^[A-Za-z0-9@/:._\-=,]+$/;

/**
 * The variables that change which code a program runs or where it looks for
 * it. A key or a token is a value the user lists; these are settings of the
 * system, and a connector may not set them.
 */
const EXECUTION_VARIABLES = /^(NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|LD_[A-Z_]+|DYLD_[A-Z_]+|PYTHON[A-Z_]*|PERL5?(LIB|OPT)|RUBY(LIB|OPT)|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|CLASSPATH|BASH_ENV|ENV|PSMODULEPATH)$/i;

/** The name of an environment variable is a name and nothing else. */
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The variables the program gets whatever the user listed. The browser's own
 * environment is not inherited as a whole: a key of another program, or a
 * token of the session, must not reach a server the user added.
 */
const BASE_ENVIRONMENT = Object.freeze([
  'SystemRoot', 'windir', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'SystemDrive', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS', 'LANG',
]);

/** The most of a line of the program that is read before it is given up on. */
const MAX_LINE_BYTES = 1024 * 1024;

/** A failure the caller can act on. Its code says what to do about it. */
export class ConnectorError extends Error {
  constructor(message, { code = 'error' } = {}) {
    super(message);
    this.name = 'ConnectorError';
    this.code = code;
  }
}

/** The hash of a text, as the design writes it. */
export function hashText(text) {
  return `sha256:${createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex')}`;
}

/**
 * The hash of the program file: the bytes of the program, not its name and
 * not its date. A file that was replaced in the same path has another hash,
 * and the start needs a new approval.
 */
export function programHash(program) {
  let bytes;
  try {
    bytes = fs.readFileSync(program);
  } catch (error) {
    throw new ConnectorError(`The program ${program} could not be read: ${error.message}`, { code: 'missing-program' });
  }
  // The bytes go straight into the digest: turning them into text first
  // would give two different files with invalid sequences the same hash.
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * The hash of the command: the command as it was written, every argument, the
 * working directory and the names of the variables. The values of the
 * variables are not part of it: a secret may change without the command
 * changing.
 */
export function commandFingerprint({ command, args = [], cwd = '', envNames = [] } = {}) {
  return hashText(JSON.stringify([
    'local',
    String(command ?? ''),
    stringList(args),
    String(cwd ?? ''),
    stringList(envNames),
  ]));
}

/**
 * The program of a command, as an absolute path.
 *
 * A bare name is only one of the short allow-list, and it is looked for on
 * the PATH of the host. An absolute path has to be a file that exists. A
 * command with a shell character is refused: nothing here runs through a
 * shell, and the `.cmd` case is the only one where a shell reads the line.
 */
export function resolveProgram(command, { env = process.env, platform = process.platform } = {}) {
  const text = String(command ?? '').trim();
  if (!text) throw new ConnectorError('A local connector needs a command.', { code: 'invalid-command' });
  if (SHELL_CHARACTERS.test(text)) {
    throw new ConnectorError('The command of a local connector may not hold a shell character.', { code: 'invalid-command' });
  }
  if (path.isAbsolute(text)) {
    const program = path.resolve(text);
    if (!isFile(program)) {
      throw new ConnectorError(`The program ${program} does not exist.`, { code: 'missing-program' });
    }
    return { program, kind: kindOf(program) };
  }
  // A bare name has no folder in it: a relative path that ends in an allowed
  // name is not the same thing, and is not turned into one.
  if (/[\\/]/.test(text)) {
    throw new ConnectorError(`The command "${text}" must be a bare name or an absolute path.`, { code: 'not-allowed' });
  }
  const name = text.toLowerCase();
  if (!ALLOWED_COMMANDS.includes(name)) {
    throw new ConnectorError(`The command "${text}" is not one of the programs a local connector may start.`, { code: 'not-allowed' });
  }
  const found = findOnPath(name, { env, platform });
  if (!found) {
    throw new ConnectorError(`The program "${text}" was not found on this computer.`, { code: 'missing-program' });
  }
  return { program: found, kind: kindOf(found) };
}

/**
 * The whole plan of a local connector: the program, the arguments, the
 * directory, the variables, and the two hashes the approval is bound to.
 *
 * Nothing is started here: the plan is what the card shows and what the host
 * checks again before every start.
 */
export function planConnector(spec = {}, { env = process.env, platform = process.platform } = {}) {
  const command = String(spec.command ?? '').trim();
  const args = stringList(spec.args);
  const cwd = String(spec.cwd ?? '').trim();
  const envNames = stringList(spec.envNames);
  const resolved = resolveProgram(command, { env, platform });
  if (cwd) {
    if (!path.isAbsolute(cwd)) {
      throw new ConnectorError('The working directory of a local connector must be an absolute path.', { code: 'invalid-cwd' });
    }
    if (!isDirectory(cwd)) {
      throw new ConnectorError('The working directory of a local connector does not exist.', { code: 'invalid-cwd' });
    }
  }
  for (const name of envNames) {
    if (!ENVIRONMENT_NAME.test(name)) {
      throw new ConnectorError(`"${name}" is not a usable name for an environment variable.`, { code: 'invalid-env' });
    }
    if (EXECUTION_VARIABLES.test(name)) {
      throw new ConnectorError(`"${name}" changes which code runs, so a connector may not set it.`, { code: 'invalid-env' });
    }
  }
  // A `.cmd` shim is read by a shell: the path of the program itself may not
  // hold a character that shell acts on (a folder named with a `%` or an `&`).
  if (resolved.kind === 'cmd' && SHELL_CHARACTERS.test(resolved.program)) {
    throw new ConnectorError('The path of this .cmd program holds a character a shell acts on, so it is not started.', { code: 'invalid-command' });
  }
  for (const argument of args) {
    if (/[\u0000\r\n]/.test(argument)) {
      throw new ConnectorError('An argument of a local connector may not hold a line break.', { code: 'invalid-argument' });
    }
    // A `.cmd` shim is read by cmd.exe, so its arguments stay inside a
    // conservative character set. This closes the hole Node documents for
    // batch files.
    if (resolved.kind === 'cmd' && !SAFE_ARGUMENT.test(argument)) {
      throw new ConnectorError(`The argument "${argument}" may not be passed to a .cmd program.`, { code: 'invalid-argument' });
    }
  }
  return {
    command,
    program: resolved.program,
    kind: resolved.kind,
    args,
    cwd,
    envNames,
    commandHash: commandFingerprint({ command, args, cwd, envNames }),
    programHash: programHash(resolved.program),
  };
}

/**
 * The environment of the program: the base variables of the system and the
 * variables the user listed, by name. The values come from the sign-in of
 * the connector and never reach a log line.
 */
export function buildEnvironment(names = [], values = {}, base = process.env) {
  const out = {};
  for (const name of BASE_ENVIRONMENT) {
    const value = base?.[name];
    if (typeof value === 'string') out[name] = value;
  }
  for (const name of stringList(names)) {
    if (!ENVIRONMENT_NAME.test(name)) continue;
    const value = values?.[name];
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}

/**
 * Starts the program of a plan and speaks MCP over its standard input and
 * output.
 *
 * The program is started without a shell. A `.cmd` shim is the one exception,
 * and it runs through cmd.exe with `/d /s /c` and with the argument rule of
 * `planConnector` already applied.
 *
 * The bytes of the program are hashed right before the start and right after
 * it. A file that was replaced in between is a file the user did not approve:
 * the program is stopped and the start is refused.
 */
export function startConnector(plan, {
  onMessage = null,
  onStderr = null,
  onClosed = null,
  onError = null,
  env = process.env,
  platform = process.platform,
} = {}) {
  const expected = plan.programHash;
  if (expected) {
    const now = programHash(plan.program);
    if (now !== expected) {
      throw new ConnectorError('The program of this local connector changed, so it needs a new approval.', { code: 'program-changed' });
    }
  }
  const programEnv = buildEnvironment(plan.envNames, plan.envValues, env);
  const cwd = plan.cwd || undefined;
  const child = plan.kind === 'cmd'
    ? spawn(cmdExe(env, platform), ['/d', '/s', '/c', cmdLine(plan)], {
      cwd,
      env: programEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      // The line of a batch file is read as it is: no quoting of its own.
      windowsVerbatimArguments: true,
    })
    : spawn(plan.program, plan.args, {
      cwd,
      env: programEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

  let stderr = '';
  let line = '';
  let discarding = false;
  let closed = false;
  // The program is trusted only after the file was read again once it was
  // running. The host waits for this before it says ready.
  let settleVerified = () => {};
  const verified = new Promise((resolve) => { settleVerified = resolve; });
  if (!expected) settleVerified(true);

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    // A line longer than the limit is dropped whole, up to its end: the tail
    // of a long line is never read as a message of its own.
    if (discarding) {
      const end = chunk.indexOf('\n');
      if (end < 0) return;
      discarding = false;
      line = chunk.slice(end + 1);
    } else {
      line += chunk;
    }
    if (line.length > MAX_LINE_BYTES && line.indexOf('\n') < 0) {
      line = '';
      discarding = true;
      return;
    }
    let index = line.indexOf('\n');
    while (index >= 0) {
      const text = line.slice(0, index).trim();
      line = line.slice(index + 1);
      index = line.indexOf('\n');
      if (!text) continue;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        // A line that is not a JSON-RPC message is not one: the server wrote
        // something else on its output, and it is left out.
        continue;
      }
      if (message && typeof message === 'object') onMessage?.(message);
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => {
    stderr += chunk;
    // Only the last 8 KB are kept: the page shows the last error, and the
    // rest is of no use to anybody.
    if (stderr.length > MAX_STDERR_BYTES) stderr = stderr.slice(-MAX_STDERR_BYTES);
    onStderr?.(stderr);
  });

  child.once('error', (error) => {
    settleVerified(false);
    onError?.(error);
  });

  child.once('spawn', () => {
    // The file is read again right after the start: a program that was
    // replaced in the moment between the check and the start is stopped.
    if (!expected) return;
    let now = '';
    try {
      now = programHash(plan.program);
    } catch {
      // A file that cannot be read now is not the file that was approved.
    }
    if (now === expected) {
      settleVerified(true);
      return;
    }
    settleVerified(false);
    void killTree(child.pid);
    onError?.(new ConnectorError('The program of this local connector was replaced while it started, so it was stopped.', { code: 'program-changed' }));
  });

  child.once('close', (code, signal) => {
    closed = true;
    settleVerified(false);
    onClosed?.({ code: code ?? -1, signal: signal ?? '', stderr });
  });

  return {
    pid: child.pid,
    /** Resolves true when the program was checked again after the start, false when it may not be trusted. */
    verified,
    /** True while the program is running. */
    get running() {
      return !closed;
    },
    /** The last 8 KB of the standard error of the program. */
    stderrText() {
      return stderr;
    },
    /** Sends one JSON-RPC message to the program. */
    send(message) {
      if (closed || !child.stdin?.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
        return true;
      } catch {
        return false;
      }
    },
    /** Stops the program and everything it started. */
    async stop() {
      if (closed) return;
      closed = true;
      try {
        child.stdin?.end();
      } catch {
        // the program is going away anyway
      }
      await killTree(child.pid);
    },
  };
}

/**
 * The line cmd.exe reads for a `.cmd` shim.
 *
 * The program is quoted, because a Windows path may hold a space, and the
 * whole line is quoted as well, because that is what `/s` expects. The
 * arguments hold no space and no other character a shell acts on.
 */
export function cmdLine(plan) {
  const parts = [quoteForCmd(plan.program), ...plan.args.map((argument) => quoteForCmd(argument))];
  return `"${parts.join(' ')}"`;
}

/** Stops a process and everything it started. */
export function killTree(pid) {
  if (!pid) return Promise.resolve();
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // the process is gone already
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => {
      try {
        process.kill(pid);
      } catch {
        // the process is gone already
      }
      resolve();
    });
    killer.once('close', (code) => {
      if (code !== 0) {
        // The tree was not ended: the process itself is stopped at least.
        try {
          process.kill(pid);
        } catch {
          // the process is gone already
        }
      }
      resolve();
    });
  });
}

/** The command processor of the system, for a `.cmd` shim. */
function cmdExe(env, platform) {
  if (platform !== 'win32') return '/bin/sh';
  const comspec = env?.ComSpec || env?.COMSPEC;
  if (typeof comspec === 'string' && comspec) return comspec;
  const root = env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows';
  return path.join(root, 'System32', 'cmd.exe');
}

/** A value as cmd.exe reads it: quoted, and with the quotes doubled inside. */
function quoteForCmd(value) {
  const text = String(value ?? '');
  if (!/[\s"]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

/** True for a file that exists. */
function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/** True for a directory that exists. */
function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** The kind of a program: a batch file, or a program of its own. */
function kindOf(program) {
  const extension = path.extname(program).toLowerCase();
  return extension === '.cmd' || extension === '.bat' ? 'cmd' : 'exe';
}

/**
 * The program of a bare name, looked for on the PATH of the host.
 *
 * On Windows the extensions of PATHEXT are tried in their own order, so
 * `npx` finds `npx.cmd` the way the shell would.
 */
function findOnPath(name, { env = process.env, platform = process.platform } = {}) {
  const separator = platform === 'win32' ? ';' : ':';
  // Only absolute entries count: a relative one would be read from the folder
  // the host happens to run in.
  const entries = String(env?.PATH ?? env?.Path ?? '').split(separator).filter((entry) => entry && path.isAbsolute(entry));
  const extensions = platform === 'win32'
    ? String(env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const entry of entries) {
    for (const extension of extensions) {
      const candidate = path.join(entry, `${name}${extension.toLowerCase()}`);
      if (isFile(candidate)) return path.resolve(candidate);
    }
  }
  return '';
}

/** The strings of a list, and nothing else. */
function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === 'string');
}
