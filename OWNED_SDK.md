# Maintaining our Baileys SDK

This repository is an exact upstream Baileys release tag plus one small, owned patch. Consumers install our validated, compiled package; they never reconstruct upstream or apply patches themselves.

## What we carry

`upstream.json` pins the upstream release (`version` and the commit its `v<version>` tag points to). The tree is that tag, minus upstream's GitHub workflows, plus:

- **App-state evidence** (`packages/baileys`, documented in `APP_STATE.md`): the unbuffered `app-state.update` event for decoded read/archive actions (`sync` with collection version, representation and MAC verification), local echoes and patch responses correlated by an optional `requestId` on `chatModify`/`appPatch`; committed-page-only emission and per-listener isolation. Proposed upstream as WhiskeySockets/Baileys#2878.
- **Retired records**: a syncd `REMOVE` carries the retired record's old action; it is not dispatched as a new state change (both the `baileys-core` page path and the legacy JS `decodePatches`).
- **Encrypted edits are not new messages**: `isRealMessage` excludes a `MESSAGE_EDIT` secret-encrypted add-on, so it neither raises the unread count nor unarchives the chat.
- **Stanza attributes from `sendMessage`** (`packages/baileys/src/Types/Message.ts`, `packages/baileys/src/Socket/messages-send.ts`): `sendMessage(jid, content, { additionalAttributes })` puts those attributes on the `<message>` stanza, as `relayMessage` already allows; an attribute `sendMessage` sets itself (`edit`, when it sets one) takes precedence, and channel edits and deletes ignore them. It exists so the CLI can send `peer_recipient_pn` on a 1:1 send to a LID, as WhatsApp Web does, without rebuilding `sendMessage` from `generateWAMessage` and `relayMessage`. The SDK holds no rule about when or which value: the CLI decides. To re-apply on a new upstream release, add the optional field to `MiscMessageGenerationOptions` and start `sendMessage`'s own `additionalAttributes` object from `{ ...options.additionalAttributes }`. `src/__tests__/Socket/send-additional-attributes.test.ts` fails if an upgrade drops the forwarding or renames the option.
- **Transitional** `decryptMessageEdit`/`isEncryptedMessageEdit` exports, kept only until the CLI uses the SDK's own edit decryption.
- Fork-owned files: `maintenance/`, `.github/workflows/` (only our `owned-*.yml`), `upstream.json`, this guide and `APP_STATE.md`.

Everything else is upstream. Review our patch with `git diff v<version> -- packages` against the pinned tag. Only `packages/baileys` is modified and published; `baileys-core`, `libsignal` and `protococktail` are consumed from npm at the versions the upstream workspace pins.

## Checks and releases

Use Node 24.18.0 and pnpm from `packageManager`. Limit Jest workers on large machines; the default can exhaust memory.

```sh
pnpm install --frozen-lockfile
pnpm --filter libsignal build
pnpm lint
pnpm --filter baileys exec tsc -p ../../maintenance/tsconfig.json
node --test maintenance/*.test.ts
pnpm test --maxWorkers=4
node maintenance/sdk.ts pack
```

Tests are offline with fictional fixtures; no account or session is used. Upstream's voice-note waveform test fails intermittently on a loaded machine (also on plain 7.2.0), so CI reruns the failed suites once, alone; a suite that fails again fails the job.

Every SDK candidate is also tested against the CLI (`gabrielMalonso/whatscli-next`). The **CLI compatibility** job downloads the exact tarball built by the SDK job, verifies its digest and installed provenance, and runs the CLI lint, formatting, types, full offline suite and build verification. It tests the CLI `main` unless the repository variable `CLI_COMPAT_REF` names a CLI branch adapted to a breaking SDK change; unset it once that branch is merged. Both checks are required before merging and run again on `main` before publication.

After validation on `main`, a separate job publishes `baileys.tgz` and `sdk-release.json` in a GitHub Release tagged `sdk-FULL_COMMIT`. The package version is `<upstream>-gabriel.<12-char commit>`; its `baileysFork` metadata identifies the source and upstream commits, and the manifest records SHA-512 integrity, the download URL and `validatedCliCommit`. Existing release assets are never overwritten. Nothing is published to npm, and only this repository's token is used.

## Upstream upgrades

`.github/workflows/owned-upstream.yml` runs `node maintenance/upstream.ts sync` daily, by hand (Actions, **Upgrade to upstream release**, with an optional dry run) and whenever Owned SDK CI finishes on `automation/upstream`, whose last job dispatches it. Each run takes one idempotent step:

1. Read the stable upstream releases (`vX.Y.Z`; drafts, pre-releases and rc tags are ignored). Act only on the newest one, once it has been published for **48 hours**. A newer release restarts the wait, so a release superseded within two days is never taken.
2. Re-apply our patch: `git diff <upstream.json commit> main`, excluding the fork-owned paths, applied to the new tag with `git apply --3way`. Fork-owned files are copied from main (upstream workflows are dropped) and `upstream.json` moves to the new tag. The commit has that tree and main as its only parent, so it squash-merges without rewriting main.
3. Force-push it to `automation/upstream` (with a lease; a commit not made by the automation stops the run), open or update the one bot pull request and dispatch Owned SDK CI on it, because pushes and pull requests made with the workflow token start no workflows.
4. When both required jobs pass in that dispatched run, report them as commit statuses on the exact head (checks from a dispatched run do not count for branch protection), squash-merge that head and dispatch Owned SDK CI on main, which publishes the release as usual.

The workflow never installs or runs upstream code; installation, tests and the CLI check happen in Owned SDK CI.

When the automation cannot finish an upgrade, it hands it to a coding agent: it POSTs a JSON request to the T3 Code webhook in the repository secret `UPGRADE_WEBHOOK_URL`. The URL is a credential and is never printed. This happens when the patch does not apply or the tag's package version is wrong (an open bot pull request is closed first), when the CI fails (the bot pull request stays open, so its CI is not repeated daily; close it to retry with a new run) and when `automation/upstream` holds work the automation did not make.

- The request has `key`, `version`, `tag`, `commit`, `currentVersion`, `mainCommit`, `reason`, `files`, `pullRequestTitle` and `runUrl`. `key` is `<version>@<main commit>`: daily runs repeat the request, and the receiver ignores a key it has already seen (T3 Code remembers it for 7 days). So closing the agent's pull request, or a second failed CI on the same main, starts no new agent within that time unless main or the version changes; to resume sooner, continue in the T3 Code thread the agent already opened.
- The agent opens its own pull request, titled `chore(upstream): upgrade to Baileys X.Y.Z`, from another branch of this repository. While a pull request with such a title, for any version, is open and not the bot's, the automation waits: it neither merges nor asks for another agent. The automation never merges that pull request; a person does. Open one by hand to pause upgrades.
- If the webhook does not accept the request or the secret is missing, the run fails and the next daily run asks again. Unexpected errors (API or network) also fail the run.

Rehearse locally after `git fetch origin main`; neither command pushes or changes anything on GitHub:

```sh
node maintenance/upstream.ts sync --dry-run   # what the next run would do
node maintenance/upstream.ts assemble v7.2.0  # re-apply our patch onto a tag; for the pinned tag, tree equals mainTree
```
