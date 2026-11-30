# Connectors (MCP) — implementation plan

Date: 2026-11-29. Specification: `docs/superpowers/specs/2026-11-29-connectors-design.md`.
Baseline: `main` at `a171f4b`, version 0.4.20.

This plan splits the specification into tasks small enough for one pull
request each.

## Status (2026-11-30)

All tasks are done. The user guide is [docs/CONNECTORS.md](../../CONNECTORS.md).
Known limits and follow-ups stay open in issue #99.

| Task | State | Pull request |
|---|---|---|
| T0 approval card rows | done | #100 |
| T1 data model | done | #101 |
| T3 MCP client | done | #102 |
| T5 permissions | done | #103 |
| T2 backup, export and Drive | done | #104 |
| T4 registry and tool bridge | done | #105 |
| T8 sign-in (key, OAuth) | done | #106 |
| T6 settings page | done | #107 |
| T10 import `mcp.json` | done | #108 |
| T7 composer `+` menu, chips, `@` | done | #109 |
| T9 local connectors (private build) | done | #110 |
| OAuth sign-in screens (T8 UI) | done | #111 |
| "On this computer" tab (T9 UI) | done | #112 |
| T11 documentation | done | this pull request |

The table follows the dependency order, not the number order.

## How each task is delivered

The delivery tiers of `CLAUDE.md` apply. A tier card goes to Waleed before each
task starts; the tiers below are the recommendation.

| Tier | Which tasks | Review and merge |
|---|---|---|
| **HEAVY** | permissions, secrets, sign-in, native host (T0, T5, T8, T9, T2) | plan by Claude Fable 5.2, one debate round with Codex Astra 6.2 before code; full review; **merged only after Waleed's card approval** for permissions and auth; staging check |
| **MEDIUM** | network client, registry, UI (T1, T3, T4, T6, T7, T10) | local review plus the review bots, at most 3 rounds; CI green on the exact head |
| **LIGHT** | docs (T11) | merges on green CI |

Implementer order when a lane fails twice or runs out: Kimi, MiniMax, GLM, Grok,
Claude Sonnet (HEAVY on Sonnet at high effort). Every task keeps the repository
gates: `npm test`, `npm run e2e`, `npm run package`, `npm run package:private`,
and CI on the exact head. The store artifact must never contain native
messaging, local-connector code or the run-JavaScript tool.

After each merge the manager reports in three parts (what was done with PR
numbers, what remains with its sub-tasks, a recommendation) and names the next
task.

## Order and dependencies

```text
T0 approval card rows ─▶ T5 permissions (gate) ─┐
T1 data model ─┬─▶ T3 MCP client ───────────────────┼─▶ T4 registry + tool bridge ─▶ T6 settings UI ─▶ T7 + menu
               └─▶ T2 backup/export                 └─▶ T8 sign-in (key, OAuth)
T9 local connectors (needs T4, T5, T8)      T10 import (needs T6)      T11 docs (last)
```

First usable release = T0 to T8 and T11 (remote connectors, store-compatible).
Local connectors (T9) are part of the same feature and ship as the next private
build right after it; the ready list and the custom command arrive together
in T9. The specification's rules 1 to 35 apply to every task.

**Order rule (from review).** The permission change (T5) merges **before** any
task that can put a connector tool in front of the model (T4). T4 registers
tools only when `connectorGateReady()` says the gate exists, so no
intermediate `main` can call a connector without the rules of the
specification. The diagram below shows the order; T5 sits before T4.

The specification's "Amendments after review" section (rules 1 to 35) is part
of every task below. Each task's tests cover the rules that touch it.

## T0 — Approval card rows (prerequisite)

The review-hardening follow-up already lists this: the approval card shows a
command or expression as one text block, and a reviewer found ways for a line
inside the command to pass for a label of the card. Connector calls need the
safe layout, so it comes first.

- **Files:** `src/sidepanel/permissions.js`, `src/sidepanel/workspace.css`,
  `src/sidepanel/messages.js`, `src/background/session-runner.js`
  (`publicExecDetail`), `test/local-execution-gate.test.js`.
- **Do:** render the legend, each labelled field and each command line as
  separate elements (not one `<pre>` of joined text); escape line separators
  (U+2028/2029) like the other hidden characters; make the legend describe the
  path newline notation; keep the gutter mark on wrapped rows (no horizontal
  scroll of labels); give `execDetail` a row-list shape the connector card
  can fill (`{ rows: [{ label, value, kind }] }`).
- **Tests:** a command with a fake label line, with U+2028, with a very long
  line; the legend and the rows are separate nodes; Arabic and English.
- **Done when:** the four open review points from the local-execution card are
  closed and the existing card tests pass unchanged in meaning.

## T1 — Connector data model

- **Files:** new `src/connectors/model.js`, `src/connectors/store.js`;
  `test/connector-model.test.js`, `test/connector-store.test.js`.
  `src/lib/settings.js` is not changed.
- **Do:** the item shape from the specification; the `connectors` storage key
  with its revision and write queue; single-record updates by id with
  compare-and-set; unique display names (case-insensitive); a slug fixed at
  creation (name plus four characters of the id) and never reused; stable
  aliases kept in `toolPrefs`; the identity hash (`endpointHash`);
  `normalizeConnectors` that drops malformed items and keeps the rest; inert
  handling of `local` items in the store build (`@store-strip`).
- **Tests:** malformed input; duplicate names refused; ids and slugs never
  reused; a rename keeps tool aliases; two writers with an old revision cannot
  undo a removal or a switch; a Settings save does not touch the key; the
  identity hash changes with URL, command, arguments, working directory and
  variable names.
- **Done when:** the store survives concurrent panels, and old settings load
  unchanged.

## T2 — Backup, export and Drive (owner request)

- **Files:** `src/lib/backup.js`, `src/lib/drive-backup.js`,
  `src/background/service-worker.js` (the storage-change listener),
  `src/sidepanel/messages.js` (consent text), `test/backup-connectors.test.js`,
  existing backup tests.
- **Do:** the "this address is secret" choice and its omission in a
  credential-free backup (rule 31); backup `VERSION` 3 to 4 with top-level `connectors` and
  `connectorAuth` maps; strip tokens, header values, env values, the URL query
  and fragment, and a local connector's `args` in a credential-free backup;
  on restore set every connector `enabled: false`, clear `pin` and any local
  approval, keep `toolPrefs`; keep a restored secret only when the identity
  hash matches (not the command alone); the Drive listener watches
  `connectors` and every `connectorAuth.<id>` key and the upload hash includes
  them; `isFreshSetup` counts connectors and connector credentials; update the
  Drive consent text.
- **Tests:** round trip with and without credentials; Drive without consent has
  no connector secrets, URL secrets or local args; a token rotation or sign-out
  triggers an upload; a connector-only profile is not fresh; a version-3 file
  loads; a tampered file with an enabled, pinned local connector comes back
  off and un-pinned; `toolPrefs` survive and apply only to a matching list; a
  connector whose address is marked secret has no address in the
  credential-free file (the test reads the produced file); restored aliases
  are re-derived; a store build reading a local item.
- **Done when:** a downloaded file and a Drive backup both carry the connector
  list, and no restore starts or enables anything.

## T3 — MCP client (remote)

- **Files:** new `src/connectors/mcp-client.js`, `src/connectors/http-transport.js`,
  `test/helpers/fake-mcp-server.js`, `test/mcp-client.test.js`; reuse
  `src/lib/sse.js`.
- **Do:** JSON-RPC 2.0 request/response with ids; the handshake; session
  expiry recovery that retries discovery and reads once and **never resends a
  `tools/call`**; discovery with one budget (30 s, 20 pages, 2 MB, repeated cursor
  rejected) and more than 500 tools or repeated names refused instead of cut;
  a byte limit on the shared SSE reader (`src/lib/sse.js`) before parsing; `redirect: "manual"` for requests with credentials
  or payloads; the optional `GET` event stream for server messages, and a fresh list
  fetch and fingerprint compare at the start of each task and before a call
  when the last fetch is older than 60 s; the worker keep-alive while a call
  is in flight (verified in a
  real browser; until then non-stream calls are capped at 25 s); JSON and event-stream replies;
  cancellation (`notifications/cancelled` plus abort); timeouts, size and
  concurrency limits; URL rules and redirect rules; header validation; error
  mapping without secrets; answer server-initiated requests with "method not
  supported". The supported protocol versions are one constant, filled from the
  MCP specification at implementation time.
- **T3b (may follow):** the legacy HTTP+SSE fallback.
- **Tests:** all of the above against the fake server; a server that never
  answers; an oversized body; any redirect with a credential is an error;
  credentials not sent to another origin or path; a lost session after a
  write is reported as "outcome unknown" and not retried.
- **Done when:** the client lists and calls tools on the fake server and
  every limit has a test.

## T4 — Registry and tool bridge

- **Files:** new `src/connectors/registry.js`, `src/connectors/tool-bridge.js`,
  `src/connectors/fingerprint.js`; `src/agent/tools.js` (`toolDefinitions`,
  executor dispatch), `src/agent/tool-kinds.js` (`mcp__` prefix and the two
  meta-tools), `src/agent/prompt.js` (the connector block and the one-sentence
  untrusted rule), `src/background/session-runner.js` (the `allowed` set built
  at line 1037 must include connector tools), `test/connector-registry.test.js`,
  `test/connector-bridge.test.js`.
- **Do:** load connectors from the store; register tools only when
  `connectorGateReady()` is true (T5 merged first); connect lazily; cache
  tool lists; compute and compare fingerprints (a changed list disables the
  connector's tools); expose tool definitions with the 40-tool budget, the
  description cleaning and schema limits; the meta-tools `connector_tools`
  and `connector_call`; the worker-side scrubber (stored secrets and their
  encoded forms, then the existing patterns, then the 64 KB cut) and
  `untrustedDataBlock` framing; refuse calls to an inactive connector, from
  the fast layer (`ctx.fast`), or whose permit no longer matches the
  connector id, `endpointHash`, pin revision, tool name and arguments hash;
  include the connector state in `modelSessionKey` and read the tool list and
  the prompt block at the start of each turn; fixed extension-written labels
  with names only inside the protected data body (rule 29); re-derived
  aliases checked for uniqueness against the whole tool table (rule 35);
  cancel in-flight calls with the task.
- **Tests:** a connector or tool name with line breaks or frame markers
  cannot reach the prompt or a result heading, in the store and the private
  build; naming and budget; two tools that clean to one name are both
  dropped; fingerprint change disables; a result that echoes a stored secret,
  even split by the cut, reaches the model scrubbed; a result containing the
  frame markers cannot close the frame; inactive refusal; the fast layer is
  refused; a Settings edit while a card is open fails the call; enabling a
  connector mid-chat changes the next turn's tools; attached ordering in the
  prompt block; a task with two connectors calling both.
- **Done when:** with a fake server and approvals stubbed open, an agent turn
  can call a connector tool and read its result.

## T5 — Permissions (HEAVY)

- **Files:** `src/permissions/policy.js`, `src/background/session-runner.js`
  (`publicRequest`, `publicExecDetail`), `src/sidepanel/permissions.js`,
  `test/connector-policy.test.js`, `test/local-execution-gate.test.js`.
- **Do:** the kinds `connector-read` and `connector-write`; `classifyAction`
  returns write for any `mcp__` name and `connector_call`; the registry's
  lookup lowers a tool to read only when it is pinned, user-marked and its
  arguments are at most 2 KB; rank `connector-write` with `local-execution`;
  **change `AccessAuthority.authorize` so write and local-execution kinds
  never take the Full access shortcut** (`requiresApproval` alone is not on
  that path); permits carry connector id, `endpointHash`, pin revision, tool
  name and an arguments hash; the card shows connector name, destination,
  tool and full arguments through the T0 rows; the "ask before every call"
  switch; export `connectorGateReady()`; Stop, timeout and revocation behave
  as for other tools.
- **Tests:** Full access still asks for write and local connector calls (and
  the existing local tools keep their current behaviour, which is open point
  6); a read tool runs without a card only when pinned, marked and small; an
  unknown name is write; a server hint alone never lowers a kind; a permit is
  single-use and tied to the connector, destination, pin and exact arguments;
  two connectors with the same tool name give different cards; the card for a
  call with hostile text in a tool name or argument.
- **Done when:** no path lets a connector call run without the decision the
  specification table gives. Waleed approves the merge.

## T6 — Settings: Connectors page

- **Files:** `src/sidepanel/index.html` (row, page, dialogs), new
  `src/sidepanel/connectors.js`, `src/sidepanel/panel.js` (wiring only),
  `src/sidepanel/workspace.css`, `src/sidepanel/messages.js` (Arabic and
  English), `test/connectors-ui.test.js`, an e2e scenario.
- **Do:** the list with switches and status; unique-name check in the add
  dialog; the hint about keys in the key fields; the "ask before every call"
  switch; the connector page with the tool list (switch and "reads only" mark per tool, the server's hint shown as a
  suggestion), Test connection, last error, Remove; the add dialog (website
  tab now; the other tabs appear with T9 and T10); the review screen of the
  first tool list that creates the pin, with the single-use review id
  (rule 28); switches apply at once.
- **Do not:** put secrets in the DOM after saving; show a stored key.
- **Tests:** two panels: panel B's Test connection returns a different list
  while panel A reviews, and A's approval is refused; add, edit, remove,
  switch, review-and-pin, "tools changed" state;
  Arabic layout; focus handling; no key shown after save.
- **Done when:** a user can add the fake server, review its tools, and switch it
  on and off.

## T7 — Composer: the `+` menu, chips and `@`

- **Files:** `src/sidepanel/index.html` (`#composerPlusMenu`), `src/sidepanel/panel.js`
  (`toggleComposerPlusMenu`, composer suggestions), `src/sidepanel/connectors.js`,
  `src/background/service-worker.js` (`connectors-state` broadcast, panel
  messages), `test/connectors-menu.test.js`, an e2e scenario.
- **Do:** the Connectors row and list with checkbox (attach) and switch
  (active); chips above the text box; `@` suggestions with active connector
  names; per-chat attached set kept with the chat's draft; the same switch
  state as Settings through the worker; the prompt block gets the attached
  ids when a task starts.
- **Tests:** attach, detach, switch from the menu appears in Settings and the
  other way; attaching an off connector asks to turn it on; `@` inserts and
  attaches; keyboard and Escape focus return; attached set not shared across
  chats.
- **Done when:** both entry points control the same state and a task started
  from a chat with two attached connectors lists them first.

## T8 — Sign-in: keys and OAuth (HEAVY)

- **Files:** new `src/connectors/auth.js`, `src/connectors/oauth.js`,
  `src/connectors/auth-store.js` (the `connectorAuth.<id>` keys with a write
  queue, same shape as `src/providers/account-auth.js`), `src/sidepanel/connectors.js`
  (sign-in controls), `test/connector-auth.test.js`.
- **Do:** Bearer and header keys applied by the worker only; header-name
  validation; every discovered OAuth address passes the URL rules (rule 30);
  OAuth records bound to resource URL, issuer and client id
  (checked on use and refresh; an edit deletes the record and drops a refresh
  in flight); OAuth: discovery, registration or a user-supplied client id, PKCE,
  `chrome.identity.launchWebAuthFlow`, token storage, refresh under a queue,
  "sign in again" state, single-use state; sign-out and Remove delete tokens.
  The first step is reading the MCP authorization specification and writing the
  exact steps into the specification's "Sign-in" section.
- **Tests:** a public resource whose metadata points at an internal address
  is stopped before any request; the `resource` parameter is sent in both the
  authorization and the token request; against a fake authorization server:
  discovery, PKCE challenge,
  wrong `state`, an expired token refreshed once with two concurrent calls,
  a failed refresh does not loop, no token in logs, history or any definition.
- **Done when:** a fake OAuth server signs in, calls a tool, refreshes, and
  signs out. Waleed approves the merge.

## T9 — Local connectors (private build, HEAVY)

- **Files:** `native/host.mjs` (the `connector-open` channel), new
  `native/connector.mjs` (spawn rules, lifecycle), `src/connectors/native-transport.js`,
  `src/connectors/presets.js`, `src/sidepanel/connectors.js` (the "On this
  computer" tab), `docs/PRIVATE-ACCESS.md`, `test/native-connector.test.js`,
  `test/helpers/fake-stdio-mcp.js`. Everything private sits inside
  `@store-strip-start/end`.
- **Do:** the long-lived channel with frames in both directions; the **start
  card** for discovery (Test connection, first list, a changed command),
  started only from the user's action in Settings, never by the agent; the
  executable rule (a short allow-list of bare names resolved to an absolute
  path, or an absolute path to an existing file; no metacharacters; the
  resolved path is part of the identity hash, and the start approval is
  bound to a hash of the program file or `.cmd` shim, checked before every
  start); a 768 KB cap per message from the host; spawn without a shell and the
  `.cmd` rule with the argument character set; minimal base
  environment plus the listed variables; working-directory check; start on first
  use, stop on idle, off-switch, Stop and channel loss; last 8 KB of standard
  error kept for the page; the command approval bound to a hash of
  command, arguments, working directory and variable names; every call kind
  `local-execution`; the ready list with fixed versions, each checked against
  its package registry when added; verify in a real browser that an open native
  port keeps the worker alive, and add the reconnect-on-next-call fallback if
  it does not.
- **Tests:** a program replaced in the same path needs a new start card; a
  message at and above the 768 KB cap through `connectNative` in a real
  Chrome; a fake stdio server through the real host; an argument with `&`
  is refused; a changed command loses its approval; the program is gone when
  the channel closes; the store artifact has no `connector-open`, no preset
  list and no local tab (`npm run package` check and a packaging test).
- **Done when:** a local fake server runs through the card flow on Windows and
  leaves no process behind. Waleed approves the merge.

## T10 — Import `mcp.json`

- **Files:** `src/connectors/import.js`, `src/sidepanel/connectors.js`,
  `test/connector-import.test.js`.
- **Do:** parse the common `mcpServers` shape; map `url` to remote and
  `command`/`args`/`env` to local; reject unknown or hostile shapes with a
  readable message; show the entries for review; everything saved inactive and
  un-pinned.
- **Tests:** well-formed file, empty file, huge file, prototype-pollution keys,
  an entry that is both URL and command, a local entry in the store build.
- **Done when:** a pasted file creates reviewable, inactive connectors.

## T11 — Documentation and release

- **Files:** `docs/privacy.md`, `docs/PRIVATE-ACCESS.md`, `docs/SETUP.md`,
  `docs/README.ar.md`, `README.md`, the version in `manifest.json` and
  `package.json`, release notes.
- **Do:** user guide for adding a connector, signing in, switching, attaching
  and backup behaviour; the privacy statement from the specification; the
  local connector section and its warning; a short "what a connector can and
  cannot do" list.
- **Done when:** the docs match the shipped behaviour and each claim was
  checked against the code.

## Checklists for every task

- A failing test first for each defect-shaped requirement; intended changes are
  tested against the new contract.
- No secret in a log, a transcript, a tool definition or a test snapshot.
- Arabic and English strings for every new label; layout checked in both
  directions.
- Store build: nothing local, nothing native; run both package commands.
- Update this plan's task status in the pull request that finishes the task.

## Out of scope for this plan

Resources, prompts, sampling, elicitation, roots; a server marketplace;
connectors for the voice or fast layer; the open points listed in the
specification.
