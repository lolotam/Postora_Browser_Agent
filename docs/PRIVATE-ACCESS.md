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
Run `npm run package:private` to create `dist/postora-private-v<version>.zip` (the version is the one in `manifest.json`).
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

## Update (private build)

### What the button does

The extension asks GitHub whether a newer release of itself exists. The check
runs in the background worker: an alarm every six hours, and once when a
panel opens. The answer is used for half an hour at most, so opening ten
panels asks GitHub once. The request goes to
`api.github.com/repos/lolotam/Postora_Browser_Agent/releases/latest`, without
a token and without a cookie.

Only a release that is newer than the running version counts. A draft, a
prerelease, the same version, an older version and a tag that is not a plain
`v1.2.3` are all ignored. What is kept is the version, the address of the
release page and the date; the address is rebuilt from the version and is
never taken from the answer.

While a newer release waits, the header shows a small button next to the
session button, and its tooltip names the version. Pressing it opens a
dialog: the installed version, the new version, where the release comes from
(`github.com/lolotam/Postora_Browser_Agent`), and what the update costs — the
extension reloads, a task that works stops, and the account, the settings and
the sessions stay. Nothing is downloaded before you press Update. A task that
works right now stops the update, and the dialog says so.

The update is started by that button and by nothing else. The agent has no
tool for it, no connector reaches it, and a page cannot ask for it: the worker
accepts the request only from the panel of this extension.

### What the private build does when you press Update

The extension never downloads code itself. It asks the native host to install
the release, and the host does everything:

1. **The version is checked.** It has to be a plain version and a newer one
   than the extension that is running. The host reads the manifest of the
   running extension itself.
2. **The address is built by the host.** The extension says which version it
   wants; the host builds
   `https://github.com/lolotam/Postora_Browser_Agent/releases/download/v<version>/postora-private-v<version>.zip`
   itself. No other address can be asked for.
3. **The download is followed by hand.** The redirects are followed by the
   host and not by the network stack: at most three of them, only over HTTPS,
   and only to `github.com`, `objects.githubusercontent.com` or
   `release-assets.githubusercontent.com`. A redirect to another host, or one
   that leaves the release of this repository, is refused. No cookie is sent.
   The download stops at 60 MB, and at 120 seconds.
4. **The checksum is read from GitHub too.** The host reads the `sha256`
   digest of the asset from the release itself and compares it with the bytes
   it downloaded. A release without a digest is refused, and so is a download
   that does not match.
5. **The archive is opened by the host's own reader.** Absolute names, `..`,
   drive letters, backslashes, links, special files, unusual attributes, two
   files with the same name, more than 2000 files, more than 200 MB, and a
   file that expands more than a hundred times over its size are all
   refused. The files are unpacked into
   `%LOCALAPPDATA%\Postora\update\staging-<version>`.
6. **The unpacked files are checked against the running extension.** The
   manifest has to be the version that was asked for, it has to carry the
   **same `key`** (the key decides the ID of the extension: a different key
   would be a different extension), the same name, and the native host has to
   be in it.
7. **The folder is checked.** The extension folder comes from the config of
   the host (`%LOCALAPPDATA%\Postora\native\config.json`), which the
   installer now writes. It has to be an absolute normal path, it must not
   contain a `.git` folder (a checkout of the sources is changed with
   `git pull`, not with an update), and it has to hold a manifest with the
   same key.
8. **The swap can be undone.** The current files are moved to
   `%LOCALAPPDATA%\Postora\update\backup-<old version>`, the new ones are
   copied in, and the host of the new version replaces the old one. If
   anything fails, the files that were moved aside are put back and the
   update fails. Only the last backup is kept, and it is kept until the next
   successful update. There is no automatic recovery from a crash or a power
   loss in the middle of the swap: see *Recovery* below.
9. **One update at a time.** A lock file keeps two updates from writing the
   same folder at once. The lock holds a token, so only the host that took it
   may give it back. A lock left behind by a host that died is taken over
   after ten minutes.
10. **No task runs during the update.** The worker refuses every task while
    the extension updates itself: the reload would end a task in the middle
    of it.

After that the extension reloads. The account, the settings and the sessions
live in the storage of the extension, and that storage survives a reload; the
private build keeps its `key`, so the ID of the extension does not change.
The panel says once that it was updated.

### Recovery

If the computer stopped in the middle of an update (power loss, the host was
killed), the extension folder or the host may be half replaced. The old files
are not lost:

- `%LOCALAPPDATA%\Postora\update\backup-<old version>-<time>` holds the
  previous extension folder.
- `%LOCALAPPDATA%\Postora\update\backup-host-<old version>-<time>` holds
  the previous host files, when that backup exists.

A backup can be partial (the computer stopped while the files were being
moved), so **do not delete anything from the extension folder first**. The
safe way is to extract the zip of the version that was running (the release
page of that version has it) over the extension folder, so every file of that
version is back, then run `node native/install.mjs` from it (with the same
`POSTORA_ALLOWED_ROOTS` you used the first time, if you set one) and reload the
extension. The update moves **every** top-level entry of the extension folder
into the backup, including files you added yourself that are not in the
release zip: take those from the backup folder by hand. A file or folder that
is in the backup is not proof that it is complete (a move across drives copies
first and deletes after), so keep the backup folder until the extension works.
Copying the whole backup back is the last resort, and the host files are then
copied back into `%LOCALAPPDATA%\Postora\native` by hand. A backup of an
interrupted update is not deleted by the next update; it goes after an update
that worked. This is documented and not
automated on purpose: a recovery step that runs by itself is another place
where files can be lost.

### What the checksum does and does not promise

The checksum is read from GitHub, and the file comes from GitHub. It protects
against a corrupted download, a truncated file and a download that was
changed on the way. It does **not** protect against an account of the
repository that was taken over, or against someone who can change the
release itself: in that case the release and its checksum change together.
The SHA-256 of a release is **not an independent signature**: it says that the
file is the file the release published, and it says nothing about who
published it.

**The trust boundary is bigger than the owner of the repository.** The
release is not published by hand: the workflow of the repository
(`.github/workflows/ci.yml`) builds the packages on every push to `main` and
publishes them as a release with a token that may write the contents of the
repository (`contents: write`). The workflow, the token and the account that
owns the repository are therefore inside the same trust boundary as the
release itself. Anyone who can push to `main`, or who can use that token, can
publish a release that the extension will install.

The extension only ever installs a release of this repository, and the host
checks the archive and the files it holds before it replaces anything. That
narrows what a hostile release can do; it does not make the release
trustworthy.

The update runs with the rights of your Windows user, like the installer. It
writes only in the extension folder and in `%LOCALAPPDATA%\Postora`.

### Planned: a signature that is independent of the release

The follow-up is a signature that does not come with the release: an
**ED25519 detached signature of the zip**, made **offline by the owner** on a
machine that holds the private key, and verified by the host against a
**public key that is pinned in the installed host** (written by the
installer, not read from the network). The host would then refuse a release
whose signature does not match, even when the release and its checksum were
changed together.

This is **not implemented in this change**. The workflow that publishes the
releases would need an owner approval step, and the private key would have to
live outside the repository and outside the CI. Until that exists, the
checksum of a release is a check against corruption, not a proof of who
published it.

### The store build

The store build shows the same button, from the same check, but it never
downloads code: it asks the browser whether the store has a newer version of
the extension, reloads when it does, and opens the release page on GitHub
when it does not. None of the install code is in the store package.

### An old native host

A host that was installed before this feature does not know the update
request. The panel then says: run the native installer once
(`npm run native:install`, or `node native/install.mjs` from the new
extension folder), reload the extension, and update again. The installer
copies the new host and writes the folder of the extension into the config of
the host, which is what the update needs.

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
