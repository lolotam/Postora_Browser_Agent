# Connectors (MCP) — implementation plan

Date: 2026-11-29. Specification: `docs/superpowers/specs/2026-11-29-connectors-design.md`.
Baseline: `main` at `a171f4b`, version 0.4.20.

This plan splits the specification into tasks small enough for one pull
request each. Nothing is implemented yet.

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
T0 approval card rows ─┐
T1 data model ─────────┼─▶ T3 MCP client ─▶ T4 registry + tool bridge ─▶ T5 permissions ─┐
T2 backup/export ◀─ T1 │                                                                ├─▶ T6 settings UI ─▶ T7 + menu
                       └──────────────────────────────────────────────────────────────▶ T8 sign-in (key, OAuth)
T9 local connectors (needs T4, T5, T8)      T10 import (needs T6)      T11 docs (last)
```

First usable release = T0 to T8 and T11 (remote connectors). Local connectors
(T9) ship as the next private build.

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

- **Files:** new `src/connectors/model.js`; `src/lib/settings.js` (default,
  `mergeSettings`, a normaliser); `test/connector-model.test.js`.
- **Do:** the item shape from the specification; id generation; slug and
  tool-name rules; `normalizeConnectors` that drops malformed items and keeps
  the rest; a helper `activeConnectors(settings)`; inert handling of `local`
  items in the store build (`@store-strip` around the local-only code).
- **Tests:** malformed input, duplicate names, ids never reused, slug clashes
  and the 64-character bound, a local item read by the store-build constant.
- **Done when:** `mergeSettings` keeps old settings working unchanged and
  adds `connectors`.

## T2 — Backup, export and Drive (owner request)

- **Files:** `src/lib/backup.js`, `src/lib/drive-backup.js`,
  `src/sidepanel/messages.js` (consent text), `test/backup-connectors.test.js`,
  existing backup tests.
- **Do:** backup `VERSION` 3 to 4 with a `connectorAuth` map; extend
  `stripSettingsCredentials` for connector tokens, header values and env
  values; on restore set every connector `enabled: false`, `pinned: null`, and
  clear any local approval; keep local secrets by the same-endpoint rule in
  `preserveLocalKeysOnRestore`; update the Drive consent text.
- **Tests:** round trip with and without credentials; Drive without consent has
  no connector secrets; a version-3 file loads; a tampered file with an
  enabled, pinned local connector comes back off and un-pinned; a store build
  reading a local item.
- **Done when:** a downloaded file and a Drive backup both carry the connector
  list, and no restore starts or enables anything.

## T3 — MCP client (remote)

- **Files:** new `src/connectors/mcp-client.js`, `src/connectors/http-transport.js`,
  `test/helpers/fake-mcp-server.js`, `test/mcp-client.test.js`; reuse
  `src/lib/sse.js`.
- **Do:** JSON-RPC 2.0 request/response with ids; the handshake; sessions and
  expiry retry; pagination capped at 500; JSON and event-stream replies;
  cancellation (`notifications/cancelled` plus abort); timeouts, size and
  concurrency limits; URL rules and redirect rules; header validation; error
  mapping without secrets; answer server-initiated requests with "method not
  supported". The supported protocol versions are one constant, filled from the
  MCP specification at implementation time.
- **T3b (may follow):** the legacy HTTP+SSE fallback.
- **Tests:** all of the above against the fake server; a server that never
  answers; an oversized body; a redirect to another origin; credentials not
  sent cross-origin.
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
- **Do:** load connectors from settings; connect lazily; cache tool lists;
  compute and compare fingerprints (changed list disables the connector's
  tools); expose tool definitions with the 40-tool budget, the description and
  schema limits; the meta-tools `connector_tools` and `connector_call`; wrap
  results in `untrustedDataBlock` with the 64 KB cut; refuse calls to an
  inactive connector; the prompt block listing active and attached
  connectors; cancel in-flight calls with the task.
- **Tests:** naming and budget; fingerprint change disables; results are
  framed and cut; a result containing the frame markers cannot close the
  frame; inactive refusal; attached ordering in the prompt block; a task with
  two connectors calling both.
- **Done when:** with a fake server and approvals stubbed open, an agent turn
  can call a connector tool and read its result.

## T5 — Permissions (HEAVY)

- **Files:** `src/permissions/policy.js`, `src/background/session-runner.js`
  (`publicRequest`, `publicExecDetail`), `src/sidepanel/permissions.js`,
  `test/connector-policy.test.js`, `test/local-execution-gate.test.js`.
- **Do:** the kinds `connector-read` and `connector-write`; `classifyAction`
  returns write for any `mcp__` name and `connector_call`; the registry's
  lookup lowers a tool to read only when it is pinned and user-marked; rank
  `connector-write` with `local-execution`; `requiresApproval` asks in both
  modes for write and local; the card shows connector, tool and full arguments
  through the T0 rows; Stop, timeout and revocation behave as for other tools.
- **Tests:** Full access still asks for write and local; a read tool runs
  without a card only when pinned and marked; an unknown name is write; a server
  hint alone never lowers a kind; a permit is single-use and tied to the
  exact arguments; the card for a call with hostile text in a tool name or
  argument.
- **Done when:** no path lets a connector call run without the decision the
  specification table gives. Waleed approves the merge.

## T6 — Settings: Connectors page

- **Files:** `src/sidepanel/index.html` (row, page, dialogs), new
  `src/sidepanel/connectors.js`, `src/sidepanel/panel.js` (wiring only),
  `src/sidepanel/workspace.css`, `src/sidepanel/messages.js` (Arabic and
  English), `test/connectors-ui.test.js`, an e2e scenario.
- **Do:** the list with switches and status; the connector page with the tool
  list (switch and "reads only" mark per tool, the server's hint shown as a
  suggestion), Test connection, last error, Remove; the add dialog (website
  tab now; the other tabs appear with T9 and T10); the review screen of the
  first tool list that creates the pin; switches apply at once.
- **Do not:** put secrets in the DOM after saving; show a stored key.
- **Tests:** add, edit, remove, switch, review-and-pin, "tools changed" state;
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
  validation; OAuth: discovery, registration or a user-supplied client id, PKCE,
  `chrome.identity.launchWebAuthFlow`, token storage, refresh under a queue,
  "sign in again" state, single-use state; sign-out and Remove delete tokens.
  The first step is reading the MCP authorization specification and writing the
  exact steps into the specification's "Sign-in" section.
- **Tests:** against a fake authorization server: discovery, PKCE challenge,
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
- **Do:** the long-lived channel with frames in both directions; spawn without
  a shell and the `.cmd` rule with the argument character set; minimal base
  environment plus the listed variables; working-directory check; start on first
  use, stop on idle, off-switch, Stop and channel loss; last 8 KB of standard
  error kept for the page; the command approval bound to a hash of
  command, arguments, working directory and variable names; every call kind
  `local-execution`; the ready list with fixed versions, each checked against
  its package registry when added; verify in a real browser that an open native
  port keeps the worker alive, and add the reconnect-on-next-call fallback if
  it does not.
- **Tests:** a fake stdio server through the real host; an argument with `&`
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
