// The ready list of local connectors.
//
// A small catalogue of well-known servers. Every entry names the package and
// the exact version of the server, and the host never runs an unpinned name.
// Each version was checked against the registry of its package when the entry
// was added: the registry and the day of the check are written in the entry,
// so the next reader knows when the version was last confirmed.
//
// A path in an argument is written with forward slashes: the arguments of a
// `.cmd` program stay inside a conservative character set, and a backslash
// is not in it.
//
// The store build has no native host: this file is empty there.
// @store-strip-start
/** The registry of the packages of npm. */
const NPM_REGISTRY = 'https://registry.npmjs.org/';

/** The registry of the packages of Python. */
const PYPI_REGISTRY = 'https://pypi.org/project/';

/**
 * The ready list. The order is the order the page shows them in.
 *
 * `fields` names the values the entry needs from the user. A folder is a
 * path, and it is written with forward slashes.
 */
export const LOCAL_PRESETS = Object.freeze([
  {
    id: 'filesystem',
    labelKey: 'connectors.preset.filesystem',
    name: 'Files',
    description: 'The files of a folder you choose.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1'],
    package: '@modelcontextprotocol/server-filesystem',
    version: '2.4.1',
    registry: `${NPM_REGISTRY}@modelcontextprotocol/server-filesystem`,
    checkedOn: '2026-11-30',
    fields: [{ name: 'folder', kind: 'folder', required: true }],
  },
  {
    id: 'memory',
    labelKey: 'connectors.preset.memory',
    name: 'Memory',
    description: 'A small store of notes the agent keeps between calls.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory@2.2.2'],
    package: '@modelcontextprotocol/server-memory',
    version: '2.2.2',
    registry: `${NPM_REGISTRY}@modelcontextprotocol/server-memory`,
    checkedOn: '2026-11-30',
    fields: [],
  },
  {
    id: 'git',
    labelKey: 'connectors.preset.git',
    name: 'Git',
    description: 'The history and the files of a Git repository.',
    command: 'uvx',
    args: ['mcp-server-git==2026.11.27'],
    package: 'mcp-server-git',
    version: '2026.11.27',
    registry: `${PYPI_REGISTRY}mcp-server-git/`,
    checkedOn: '2026-11-30',
    fields: [{ name: 'folder', kind: 'folder', required: true }],
  },
  {
    id: 'fetch',
    labelKey: 'connectors.preset.fetch',
    name: 'Fetch',
    description: 'The text of a web page the agent asks for.',
    command: 'uvx',
    args: ['mcp-server-fetch==2026.11.27'],
    package: 'mcp-server-fetch',
    version: '2026.11.27',
    registry: `${PYPI_REGISTRY}mcp-server-fetch/`,
    checkedOn: '2026-11-30',
    fields: [],
  },
  {
    id: 'sqlite',
    labelKey: 'connectors.preset.sqlite',
    name: 'Database',
    description: 'The tables of a SQLite file.',
    command: 'uvx',
    args: ['mcp-server-sqlite==2025.4.25'],
    package: 'mcp-server-sqlite',
    version: '2025.4.25',
    registry: `${PYPI_REGISTRY}mcp-server-sqlite/`,
    checkedOn: '2026-11-30',
    fields: [{ name: 'file', kind: 'file', required: true }],
  },
]);

/** The entry of the ready list with this id, or nothing. */
export function presetById(id) {
  const wanted = String(id ?? '');
  return LOCAL_PRESETS.find((preset) => preset.id === wanted) ?? null;
}

/**
 * The command of a preset, with the values the user gave.
 *
 * The arguments of the preset come first, and the values of the fields
 * follow them. A path is written with forward slashes, because the
 * arguments of a `.cmd` program stay inside a conservative character set.
 */
export function presetCommand(preset, values = {}) {
  const args = [...(preset?.args ?? [])];
  for (const field of preset?.fields ?? []) {
    const value = values?.[field.name];
    if (typeof value !== 'string' || !value) continue;
    args.push(field.kind === 'folder' || field.kind === 'file' ? value.replace(/\\/g, '/') : value);
  }
  return { command: String(preset?.command ?? ''), args };
}
// @store-strip-end
