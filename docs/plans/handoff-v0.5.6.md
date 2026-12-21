# Postora Browser Agent v0.5.6 handoff

As of 2026-12-21, [v0.5.6](https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v0.5.6)
is published on GitHub at `7502aedd82f2539c96190872c19933e74989897c`.
The next question is whether an installed private v0.5.5 can update in place
and keep the user's settings and sessions. Release discovery passed. The
installation step remains untested on Windows.

## What shipped

- **Connectors** — [#139](https://github.com/lolotam/Postora_Browser_Agent/pull/139)
  fixed OAuth scope selection, refresh and diagnostics.
  [#140](https://github.com/lolotam/Postora_Browser_Agent/pull/140) passed the
  sign-in provider to the connector registry. The owner confirmed permissions
  worked on two connectors. [#141](https://github.com/lolotam/Postora_Browser_Agent/pull/141)
  released these fixes in v0.5.5.
- **REC** — [#143](https://github.com/lolotam/Postora_Browser_Agent/pull/143)
  fixed startup, error reporting, hands-free Stop, late microphone cleanup,
  popup completion and playback pauses. The installed Nemotron runtime rejected
  the literal `auto` language hint before requesting the microphone and returned
  `transcribe_stream_begin: unsupported language (status 10)`. The
  [host](../../native/nemotron.mjs) now omits the hint and keeps the Parakeet
  family. If the error returns, check the installed host version first.
  Reloading the extension alone leaves an old host in place. See the
  [recognizer](../../src/voice/nemotron-recognition.js) and
  [voice scenarios](../../test/e2e/nemotron-voice.mjs).
- **Side panel** — [#142](https://github.com/lolotam/Postora_Browser_Agent/pull/142)
  added Google sign-in on the welcome screen, outside-click dismissal and a
  switch for permission descriptions. To change permissions in bulk, open a
  connector's permissions and choose a policy under **All tools**. The choice
  applies to that connector and preserves the safeguards for always allowing tools.
- **Release** — [#144](https://github.com/lolotam/Postora_Browser_Agent/pull/144)
  bumped the version to v0.5.6. Both downloads matched their published SHA-256
  digests. The store package excludes native messaging. No Chrome Web Store
  submission was made.

## Verification at release

Lint, 2,115 unit tests, local browser scenarios and both package builds passed.
The [main workflow](https://github.com/lolotam/Postora_Browser_Agent/actions/runs/50589808143)
passed browser tests against the source and unpacked store package. An earlier
`worker-restart` failure during `bind-tab` passed on isolated and full reruns.
Investigate if it recurs.

The installed private host was backed up and updated locally. Repeated REC
starts and stops passed with the installed model and synthetic Chromium
microphone input. The owner confirmed the fix. Real bilingual speech remains
unverified. Nemotron and Whisper downloads require explicit user initiation.

## Next task — verify the private update on Windows

Obtain a separate task tier decision before running this test. The previous
check used `fetchLatestRelease()` and `readReleaseInfo()` in the
[release checker](../../src/lib/update-check.js) with v0.5.5 as the current
version. It detected v0.5.6 without installing anything.

1. Confirm v0.5.6 is still the latest stable release. If it has changed, agree
   on the target version before proceeding. Read the [update procedure](../PRIVATE-ACCESS.md#update-private-build)
   and [recovery steps](../PRIVATE-ACCESS.md#recovery) first.
2. Use a disposable Windows VM or separate Windows account with its own Chrome
   profile and native host registration. Unpack the
   [private v0.5.5 archive](https://github.com/lolotam/Postora_Browser_Agent/releases/tag/v0.5.5)
   into a dedicated folder. Keep the working installation untouched. The
   [host updater](../../native/update.mjs) rejects a Git checkout with
   `target-checkout`.
3. Record the extension ID and version. Compare the installed host files
   against the v0.5.5 archive, including `nemotron.mjs`. Set one test
   preference and save a disposable session. With no active task, have the
   user confirm **Update** in the side panel.
4. After reload, verify the extension version and compare the installed host
   files against the target archive. Confirm the ID is unchanged and the
   preference and session survived. Reopen the panel to check the success
   notice appeared once and the same update is no longer offered.
5. Record the result for each check. On failure, capture the step and sanitized
   error, preserve backups and follow recovery instructions. Start diagnosis
   with the [UI tests](../../test/update-ui.test.js),
   [install tests](../../test/update-install.test.js) and
   [host tests](../../test/update-native.test.js).

## Other open work

- [#121](https://github.com/lolotam/Postora_Browser_Agent/issues/121) tracks
  connector discovery order, timeout ownership, cache synchronization and
  hint-only callbacks. Recheck its status before starting work.
- Opening OAuth in a new tab in the same window needs a separate auth review.
  [Connector sign-in](../../src/connectors/auth.js) uses
  `chrome.identity.launchWebAuthFlow`.
- Remote tool descriptions still use the server's language. Decide where
  Arabic translations should come from. Users can hide descriptions meanwhile.
- Postora consent branding belongs to the separate `Postora_new` project.
  Its entry points are `src/pages/McpAuthorize.tsx` and
  `supabase/functions/mcp-oauth/index.ts`. Cross-repository edits need separate approval.

For follow-up changes, use the [project rules](../../AGENTS.md),
[engineering guide](../../CLAUDE.md) and [CI guidance](../CI-GUIDANCE.md).
Code changes require `npm test`, `npm run e2e`, `npm run package`,
`npm run package:private` and green CI on the commit being merged.

## Suggested skills

- `addyosmani-shipping-and-launch` for package and upgrade verification.
- `addyosmani-debugging-and-error-recovery` for reproducing an installation or REC failure.
- `addyosmani-test-driven-development` for a regression test before a fix.
- `handoff` for recording the next verified result and remaining decisions.
