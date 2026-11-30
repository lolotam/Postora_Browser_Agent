# Private Full access on Windows

## Chat, voice, and project update

The interface follows the supplied compact chat reference. The large empty-state
logo is removed; model selection is borderless; Arabic uses the bundled Cairo font
and its OFL license. No external font service is contacted. Confirmed access changes
are displayed as small conversation notes. Those notes never grant permissions.

**Automatic Arabic/English speech (cloud/compatible endpoint):** open Settings → Voice and choose Automatic
Arabic / English. Set a transcription endpoint, model, and API key. The defaults
use `https://api.openai.com/v1/audio/transcriptions` and `gpt-transcribe`, following
the [OpenAI transcription guide](https://developers.openai.com/api/docs/guides/speech-to-text).
A compatible local service may use an HTTP localhost URL and omit the key. The
service must accept multipart `file`, `model`, and `response_format=json`, and
return `{ "text": "..." }`. We send no language constraint and never use the
English translation endpoint. Endpoint credentials are not forwarded on redirects.

Each phrase is bounded to 30 seconds and finishes after about 1.2 seconds of silence.
Audio goes only to the configured transcription service and is not stored in chat
history; transcribed text is processed like a typed task. Transcripts and requested
project file contents reach the configured chat provider and may remain in history.
Live transcription quality requires a working service; regression tests use a mock
service and synthetic audio. The system voice is chosen from the response language.
Install an Arabic Windows speech voice if the browser has none; Postora reports
that missing voice instead of choosing English for Arabic text.

**Local private speech models (private Windows build only):** Local speech is split into explicit selections. **Local Whisper** (`local-whisper`) keeps the existing phrase-by-phrase offline transcription flow after you download its pinned model/runtime in Settings → Voice. **Nemotron Streaming 3.5** (`local-nemotron`) is a separate live microphone streaming model for the private build; it requires Windows x64, Node.js 22+, the pinned private native runtime closure, and an explicit user-initiated model download. Nemotron cannot transcribe recorded blobs and must be used from live microphone capture. Model downloads, hashes, runtime bindings, and license notices are documented in `docs/THIRD-PARTY-SPEECH.md`. Local Whisper/Nemotron transcription runs on your machine through the private native host; microphone audio is not sent to a network speech service by those local modes, but model downloads occur only when you explicitly start them and resulting transcripts can still be sent to the selected conversation provider.

**Project folders:** click the folder icon next to the chat controls, browse or paste
an absolute path, then Link. This binds the folder to the current chat. Stop a running
task before changing its project. The project chip reopens the file list; typing `@`
lets you pick a file reference. Ask the agent to read project instructions, modify
files, or run tests. It uses `project_list`, `project_read`, `project_write`, and
`project_run`. Project association is saved per chat. Unlink removes the association
without deleting the folder or its files.

Listings omit `.git`, dependency/build directories, `.env` files and common private
key formats. This avoids loading irrelevant or sensitive content automatically;
an explicitly requested read still uses the normal access policy. File tools reject
paths outside the linked real directory and symlinks that escape it. Writes require
the hash returned by the latest read, or `new` for a new file. Read larger files in
chunks before replacing their full contents. Text reads are limited to 1 MiB per
file and 24000 characters per result; writes are limited to 64000 UTF-8 bytes.
PowerShell commands start in the project but retain the Windows user's privileges:
they are not an OS sandbox. Commands retain the 60-second maximum timeout.

Project writes use an exclusive sibling lock across native processes, so two
Postora sessions cannot silently overwrite the same revision. A crash can leave
a `.postora-write.lock` file: after confirming that no Postora write is running,
the user may remove that specific lock and retry after reading the file again.
Editors outside Postora do not participate in this lock protocol.

This is a local, unpacked extension. Nothing is uploaded to the Chrome Web Store.
Run `npm run package:private` to create `dist/postora-private-v<version>.zip` (the version is the one in `manifest.json`)`.
Extract it into a permanent directory and load that directory with **Load unpacked**
in `chrome://extensions`. When updating an existing installation, use **Reload**;
removing it deletes its stored settings and credentials.

Full access authorizes supported browser actions, including requested deletion,
form entry, and explicit reads/copies of sensitive field values, without another
Postora approval for each action. Values read by the model reach the configured AI
provider and saved conversation history. Ordinary page snapshots still mask secret
fields; `read_field` reads the particular field required by the task. Snapshots
cover the whole tab: the visible text and controls inside embedded frames
(iframes) are read and acted on exactly like the top document, and their content
reaches the configured AI provider like the rest of the page.

## Local PowerShell, files, and clipboard

Install Node.js, then run this command once from the private extension directory:

```powershell
node native/install.mjs
```

The installer copies the host to `%LOCALAPPDATA%\Postora\native` and registers it
under HKCU for Chrome, Edge, and Chromium. It retains the extension's stable manifest key and
allows only that extension ID. It does not request administrator access, expose an
HTTP listener, or register the host for other Windows accounts. Native messaging
registration follows [Chrome's native messaging documentation](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging).

Reload the extension. `run_terminal` runs PowerShell as the signed-in Windows
user, including local file operations, program execution, and `Get-Clipboard` /
`Set-Clipboard`. In Ask first, every native command needs its own approval: the
card shows the whole command and its working directory. In Full access these
tools run without a card (owner decision, open point 6 of the connectors
design; the calls of a local *connector* still ask in Full access, see below).
The same holds for `project_run`, `project_write` and `run_javascript`. Command output reaches the AI provider and saved
history. There is no automatic administrator elevation or password-vault access.
Maximum command length is 16000 characters, timeout 60 seconds, captured output
64 KiB. Commands are independent; supply `cwd` explicitly when required.

Stop, a downgrade to Ask first, or a disconnected native port terminates the running
command tree. Effects already performed cannot be undone. Do not use the bridge
to start services intended to outlive the command.

## Local connectors (private build only)

A local connector is an MCP server that runs on this computer. The private
native host starts it and speaks to it over its standard input and output, so
the agent sees the same tools it sees from a server on the network. The store
build has none of it: no program is started, no ready list is offered, and the
package has no local code path at all.

**A program never starts on its own.** The agent cannot start a local
connector, and it cannot list the tools of one that is not running. The user
starts it from the connector page (Test connection, or the first list), and
the start shows a card of its own: the program the host resolved, every
argument, the working directory and the names of the environment variables.
The values of those variables never appear on the card. The card is shown in
every access mode, Full access included, and the answer of the user is bound
to a hash of the command, the arguments, the working directory and the names
of the variables. A command that changed, or a program that was replaced in
the same path, needs a new card.

**Every call asks as well.** A call of a local connector is a local
execution: it never runs without a card, in any mode. It cannot be lowered to
a card-less read, whatever the connector says about its own tools.

**What may be started.** The command is either a bare name of a short
allow-list (`node`, `npx`, `uvx`), resolved to an absolute path, or an
absolute path to a file that exists. A command may not hold a character a
shell acts on. The program is started without a shell; a `.cmd` shim is the
one exception and runs through `cmd.exe /d /s /c`, and then every argument
has to match a conservative character set (letters, digits and `@ / : . _ -
= ,`). A path in an argument is written with forward slashes, because a
backslash is not in that set.

**What the program sees.** It gets a minimal base environment (the paths and
the system variables) plus the variables the user listed, by name, with the
values of the connector's own sign-in. The environment of the browser is not
inherited as a whole. The working directory is an existing absolute directory
or none.

**How long it runs.** The program starts on the first use and stops after
five minutes without a call, when the connector is switched off, when a task
is stopped while a call is in flight, and when the native channel or the
worker goes away. The host stops the program when the channel closes, so no
program is left behind. The last 8 KB of its standard error are kept for the
connector page and are never sent to the model.

**The limits.** The host frames at most 768 KB per message, because Chrome
allows 1 MB for one message of a native host. A larger answer is refused
instead of sent, and a tool list that does not fit is never pinned. A channel
that was lost is opened again on the next call, and the client says who it is
again before the call goes out.

**What the hash does not promise.** The start is bound to a hash of the
program file, and the host reads the file again right before it starts and
right after it started: a program that was replaced in that moment is stopped
and the start is refused. A hash check cannot promise that the bytes that ran
are the bytes that were hashed, because the operating system reads the file
itself; the window is the time between the last check and that read, and it
is as small as this design makes it. A `.cmd` shim is read by `cmd.exe`, so
the same window is there and a little larger. The card says so, and it does
not vouch for the packages the program loads later.

**The ready list.** A small catalogue of well-known servers (files in a
folder, a Git repository, a database, a page to fetch, a memory) fills the
command and the arguments. Every entry names the exact version of its
package, and each version was checked against the registry of its package
when the entry was added. The host never runs an unpinned name. A custom
command is accepted under the rules above.

## Mode changes

Enabling Full access keeps the task running. A pending browser action obtains a
fresh permit for its originally captured target, and the target is checked again
before execution. A denial is never retried. Returning to Ask first stops the task
and revokes old permits. The live mode is sent to the model on its next turn.

The mode is per chat and stays through task completion and panel reconnects while
the worker remains alive. The mode selector shows the worker-confirmed state.

**Remembered access mode.** Settings → Behavior has a **Remember my choice of
access mode** switch, on by default. With it on, the Full access you choose also
applies to new chats and survives a worker or browser restart; choosing Ask first
(or turning the switch off) takes Full access away from every open chat at once.
With it off, Full access applies to that chat only and every new chat starts at
Ask first. The choice is kept in its own storage record (`accessPreference`),
outside Settings: a settings save, a backup, a Drive backup or an import can
neither carry nor change it, and the extension closes that storage to content
scripts (`TRUSTED_CONTEXTS`) when the worker starts. If the browser cannot do
that, or the record cannot be read, every chat starts at Ask first and the panel
says so. If a downgrade cannot be written to storage it still applies to the open
chats; the panel then warns that Full access was not cleared and will return
after a browser restart. A remembered Full access covers PowerShell,
project commands, project file writes and page JavaScript like any other Full
access (they run without a card). Only the calls of a connector that writes,
and every call of a local connector, still ask.

Chrome protected pages, the browser password vault, native dialogs, and OS account
restrictions are not unlocked by extension permissions. The store packaging path
removes `nativeMessaging` and the native command tool; the private packaging path
retains them.

## Provider and transcription update (0.4.0)

Main and fallback providers now have two groups: Authentication / subscription,
and API key / coding-plan key. Existing saved credentials and engines are retained.
ChatGPT / Codex, Claude / Claude Code, xAI / Grok, and Kimi Code use their existing
account paths. Labels do not restrict the user to a named subscription tier.
MiniMax and Z.ai plan entries explicitly require a plan key; no unsupported OAuth
flow is presented. API choices include OpenRouter, OpenAI, Gemini, Anthropic,
Moonshot, MiniMax, Z.ai, DeepSeek, NVIDIA, and custom compatible endpoints.

OpenRouter uses [OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth)
with a fresh verifier and a random extension callback path. The returned key is
kept in the existing provider key store and persisted when the user saves. This
is an OpenRouter credit-billed key, not access to ChatGPT or Claude subscription
allowances. Closing the sign-in window leaves the prior settings intact.

Speech services are independent of the reasoning account. The Voice page offers
OpenAI, [Groq](https://console.groq.com/docs/speech-to-text),
[Deepgram](https://developers.deepgram.com/docs/multilingual-code-switching),
custom compatible servers, and local multilingual Whisper Base. Each service
retains its own endpoint, model and key when switching. Groq uses multipart
transcriptions with `whisper-large-v3-turbo`. Deepgram receives the original audio
with `language=multi` and Arabic/English hints, never its default English-only
setting. Claude remains available as a reasoning engine; its
[documented models](https://platform.claude.com/docs/en/models/overview) do not
provide a standalone speech-to-text API, so there is no fake Claude STT choice.

Local mode downloads about 163 MB on an explicit button click, displays byte-based
progress, verifies pinned SHA-256 hashes, and installs under
`%LOCALAPPDATA%\Postora\speech`. It uses whisper.cpp 1.9.2, multilingual Base at a
pinned Hugging Face revision, and app-local Microsoft VC runtime DLLs downloaded
from Microsoft. It does not install machine-wide software or need administrator
rights. The host verifies that the executable actually starts before committing
the installation. Repair serializes the final directory swap and preserves a
damaged previous installation in a `.previous-*` sibling for manual recovery.
Cancel closes the native port, aborts downloads/inference, and
removes this attempt's staging files. No cloud fallback occurs in local mode.
Audio is converted to mono 16 kHz PCM in the browser, sent over native messaging,
and stored in a temporary directory only for inference, then removed. The text
still goes to the user's selected reasoning engine. Base is compact; Arabic
dialect accuracy and latency depend on the recording and CPU.

Download origins and licenses:

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp/tree/v1.9.2) — MIT.
- [Whisper model](https://huggingface.co/ggerganov/whisper.cpp/tree/5359861c739e955e79d9a303bcbc70fb988958b1)
  and [OpenAI Whisper](https://github.com/openai/whisper) — MIT.
- [Microsoft desktop C++ framework package](https://learn.microsoft.com/en-us/troubleshoot/developer/visualstudio/cpp/libraries/c-runtime-packages-desktop-bridge)
  — Microsoft license; downloaded directly, not included in the extension archive.

Re-run `node native/install.mjs` when updating from 0.3.0, then reload the extension.

## Verification (2026-11-05)

Version 0.4.4 uses Kimi's international service: `auth.kimi.ai` for device login
and token refresh, `api.kimi.ai/coding/v1` for inference. The browser bundle and
verification-URL allowlist are updated together. Old `.com` or unscoped stored
credentials are retained but cannot be sent to the international service; users
must sign in again. New credentials include their authority, preserved in backups.
Provider forms normalize legacy settings and disable routes missing from an old
background catalog, avoiding crashes while the full extension is updated.

Version 0.4.3 adds an explicit recovery notice for an older background worker
rejecting OpenRouter/Kimi routes. Reload is a user action and is blocked during
a running task; save draft settings first. The archive must be extracted as a
complete build before reloading the extension. Kimi's device-code flow returns
focus to the original tab after successful authorization and closes only the
authorization tab it opened, provided that tab is still on a trusted Kimi URL.
OpenRouter uses its PKCE redirect; MiniMax exposes its account/plan-key page,
not an unsupported OAuth flow. Authentication transport tests use synthetic
responses and do not claim that a live subscription was authenticated.

Version 0.4.2 renders model turns as compact borderless text rows, collapsed by
default, with keyboard-accessible expansion. Tool rows expand independently to
show their original arguments and result summary; hidden details remain in the
saved conversation replay. Arabic prose determines RTL alignment independently
of the interface language, including mixed reports beginning with English text.
Code blocks and isolated inline commands retain LTR direction.

Unconfigured/legacy installs retain browser speech recognition until a
transcription service is explicitly configured. Native command approvals show
the command text in an LTR scrollable preview. Native project handlers are
removed from the store build. Model integrity checks use streaming hashes rather
than loading the entire model into memory; integrity verification remains enabled.

Version 0.4.1 adds Arabic/English playback test buttons and persistent playback
status. Missing system voices and browser playback errors are reported separately
from speech recognition errors. A paused synthesis queue is resumed before speech.
The Voice settings offer 0.6, 0.9 and 1.2 second end-of-phrase delays. Existing
settings retain 1.2 seconds unless changed; faster delays may split long pauses
into separate commands. This changes capture latency, not model inference speed.
Deepgram configuration does not supply a text-to-speech voice; Arabic playback
still requires an Arabic voice visible to the browser.

- `npm test`: 1082 passing tests.
- `node test/e2e/providers-voice.mjs` with `POSTORA_TEST_DOWNLOAD=1`:
  grouped connection routes, account/API switching, independent speech keys,
  real checksum-verified download, native transport and local inference passed.
  Cloud transport tests use synthetic responses, not paid provider credentials.
- Browser regression scenarios passed using an installed extension-capable
  Chromium via `CHROMIUM_PATH` and grouped `E2E_FILTER` runs. Headless fixtures
  were updated to wait for startup, foreground controls, and close leftover
  connections. The default Playwright executable was not installed.
- `node --test test/native-terminal.test.js`: seven passing tests, including
  actual PowerShell framing, Unicode output, failures, output limits, timeout,
  rejected extension origin, and termination on native-port closure.
- `node test/e2e/native-terminal.mjs`: actual Chrome native messaging transport
  to the installed host passed with a synthetic output command.
- `node test/e2e/workspace.mjs`: the real extension linked a synthetic project,
  selected an `@` file, upgraded access mid-action, read and replaced a file using
  its hash, ran a native command, and transcribed through a mock multilingual
  endpoint. Composer geometry passed at 320/360/400 px in both languages/themes.
- Private and store packaging and `git diff --check`: passed. No publishing.

### Private version 0.4.7: account routes and backup parity

The main and backup provider forms now expose the same account/API/plan routes,
model controls, and sign-in UI. Account state is shared between the two slots.
Older partial settings (including absent Claude/Kimi objects) are normalized
before either form reads authentication fields.

MiniMax browser sign-in uses the device authorization protocol published by
the [official MiniMax CLI](https://github.com/MiniMax-AI/cli/blob/main/src/auth/oauth.ts).
Z.ai uses the [official ZCode CLI authorization protocol](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/adapters/src/auth/cli-oauth.ts),
then exchanges the account token for a short-lived project token. It creates
or reuses a `postora-coding-plan` key under the account's default project.
Endpoints are fixed, redirects on credential requests are rejected, and
manual API keys are not used by either account route. MiniMax refreshes its
OAuth token; Z.ai renews project tokens while the account authorization lasts.
Expired Z.ai account authorization requires another browser sign-in.

Both real services accepted authorization initiation during validation.
Completed login, refresh, cancellation, and authenticated inference are tested
with synthetic credentials; a live paid-account end-to-end run is not verified.
The provider may reject account entitlement or unsupported client access;
the separate manual plan-key connection remains available in that case.

Install by updating the whole unpacked extension and pressing Reload. Updating
only the panel can leave an older worker unable to handle new account routes.

### Private version 0.4.9: tab-specific panels

The toolbar and Alt+Shift+A open only the current tab's panel. Other tabs stay
closed until explicitly opened; each opened tab retains its panel and chat when
switching away and back. The panel URL carries its owning tab ID, so a hidden
panel cannot switch its conversation to whichever tab becomes active. Notification
clicks use the same tab-specific opening path. The global window panel is disabled.

Version 0.4.10 fixes the toolbar's user-gesture lifetime: tab entries are prepared
before clicks, and `sidePanel.open` runs directly in the click handler without
waiting for worker initialization or `setOptions`. Preparing an entry does not
open it. Regression checks include a click while initialization remains pending.

Version 0.4.11 fixes trusted-panel validation for per-tab URLs. The access
authority, voice executor, OpenRouter login and project UI all accept the exact
extension panel path with its single numeric `tabId` parameter. Foreign origins,
unexpected query parameters and malformed IDs remain rejected. Regression tests
cover an Ask first decision, Full access activation and voice from tab panels.

### Private version 0.4.12: session backups and continuation

Backup format 3 includes saved conversations, neutral execution logs, notebooks,
pending messages, project links and interrupted-task checkpoints. Browser tab and
group IDs are cleared on import. Import validates sessions before changing settings,
merges histories without replacing conflicting local sessions, and still accepts
settings-only format 1/2 backups. Older files cannot recover sessions they never
contained; export a new backup before removing the extension.

A stopped task offers Resume task below the chat. Resume reconstructs the model
session from saved context and checks the current page before continuing; it does
not add a fabricated user message to the visible chat. A final report removes the
resume action. Completed sends and other external effects must be verified rather
than repeated just because a run stopped.

Reconstructed sessions include all saved user/assistant conversational text, plus
the existing bounded tool-progress handoff and notebook. The previous handoff alone
retained the original task, 10 follow-up notes and 40 recent steps. Text history is
no longer limited to a message count, but providers still impose context/token
limits; a very large conversation can exceed those limits. This does not promise
unlimited context or verbatim retention of every historical tool observation.

Version 0.4.13 reduces the agent cursor from 24×30 to 16×20 px. Target outlines
and the smaller pulse appear only on clicks and never change the page element's
geometry. Reduced-motion mode uses a static flash rather than an expanding ring.

Version 0.4.14 loads selected-project context before the first model turn of each
task, through the same approval boundary as explicit file reads. It inventories
up to 1,000 entries across 12 levels and reads up to 48,000 text characters
(8,000 per file), prioritizing README/AGENTS/package files. Results report limits,
truncated files and omissions; `project_read` can fetch additional chunks. Common
secret files, dependencies, build outputs, symlinks and binary files are omitted.
The updated native host is required. Invalid/untrusted project-link requests now
report an error instead of silently leaving the folder unlinked.

Version 0.4.15 registers the same private native host for Comet as well as Chrome,
Edge and Chromium. The host remains restricted to the stable private extension
ID. A real isolated Comet instance successfully completed a project-info request.
