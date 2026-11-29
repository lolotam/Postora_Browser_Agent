// What each tool's result is, so batching and conversation trimming treat them
// right without knowing every tool:
//   observe     an action whose result is the page state (the last one in a turn reports it)
//   reader      reads the page without changing it (get_text, screenshot, tabs)
//   boundary    ends the turn's batch: the model must see the result before anything else runs
//   bookkeeping short results that never need trimming (note)
//   notes       the whole notebook; only the latest copy is kept in full
//   done        the final report
//
// A read of one selected value is a reader: its result is the value, not a
// page state that a later snapshot replaces. It says nothing about what this
// session may do: that is the authority's business, not this file's.
export const TOOL_KINDS = {
  read_page: 'observe',
  read_field: 'reader',
  navigate: 'observe',
  web_search: 'observe',
  click: 'observe',
  click_at: 'observe',
  type_text: 'observe',
  insert_text: 'observe',
  press_key: 'observe',
  select_option: 'observe',
  hover: 'observe',
  scroll: 'observe',
  scroll_at: 'observe',
  history: 'observe',
  wait: 'observe',
  switch_tab: 'observe',
  open_tab: 'observe',
  get_text: 'reader',
  screenshot: 'reader',
  list_tabs: 'reader',
  close_tab: 'reader',
  // @store-strip-start
  project_list: 'reader',
  project_context: 'reader',
  project_read: 'reader',
  project_write: 'boundary',
  project_run: 'boundary',
  run_terminal: 'boundary',
  run_javascript: 'reader',
  // @store-strip-end
  ask_user: 'boundary',
  choose_suggestion: 'boundary',
  dialog: 'boundary',
  note: 'bookkeeping',
  read_notes: 'notes',
  done: 'done',
  // The tools of the connectors and the two meta-tools of the registry: their
  // answer is a value the model reads, not a page state.
  connector_tools: 'reader',
  connector_call: 'reader',
};

/** The prefix of the name a tool of a connector is called by. */
export const CONNECTOR_TOOL_PREFIX = 'mcp__';

/** Unknown names count as page observations, the safe default for trimming. */
export function kindOf(name) {
  // Every tool of a connector is a reader, whatever it is called: the answer
  // of a server is trimmed like any other read.
  if (typeof name === 'string' && name.startsWith(CONNECTOR_TOOL_PREFIX)) return 'reader';
  return TOOL_KINDS[name] ?? 'observe';
}
