# Maintaining our Baileys SDK

This repository is an exact upstream Baileys release tag plus one small, owned patch. Consumers install our validated, compiled package; they never reconstruct upstream or apply patches themselves.

## What we carry

`upstream.json` pins the upstream release (`version` and the commit its `v<version>` tag points to). The tree is that tag, minus upstream's GitHub workflows, plus three separate things:

1. **Seams**: a few lines in the core. They call our code or widen one condition; no rule of ours lives there.
2. **Appendix**: `packages/baileys/src/Owned/` (the code the seams call) and `packages/baileys/src/__tests__/Owned/` (their tests). Upstream has neither folder, so they never conflict.
3. **Fork-owned files**: `maintenance/`, `.github/workflows/` (only our `owned-*.yml`), `upstream.json` and this guide.

What the notices mean (matching a reply to a request, server evidence, privacy projection) is decided in the CLI, not here. Before adding a seam, check whether upstream already does it or the CLI can.

Everything else is upstream. Review our patch with `git diff v<version> -- packages` against the pinned tag, and only the core part with `git diff v<version> -- packages ':!*Owned*'`. Only `packages/baileys` is modified and published; `baileys-core`, `libsignal` and `protococktail` are consumed from npm at the versions the upstream workspace pins.

### The seams

Paths are under `packages/baileys/src/`; tests under `__tests__/Owned/`. Each test runs a real `makeWASocket` over a fake WebSocket and fails if its seam is gone, moved or no longer calls our code.

| #   | Where                                                                                           | What it does                                                                            | Why                                                                                       |
| --- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | `Types/Socket.ts`, `SocketConfig`                                                               | declares the optional `onAppState` callback                                             | how the CLI receives 2 and 3                                                              |
| 2   | `Socket/chats.ts`, `syncAppStateCollection`                                                     | `notifySync(config, name, isInitialSync, next)` after a page is saved                   | chat events carry no version, time or range, and merge a page with what follows           |
| 3   | `Socket/chats.ts`, `appPatch`                                                                   | sends the patch through `observePatch(appStateQuery, …)`                                | the core drops the server's reply, the only proof that an archive was accepted            |
| 4   | `Utils/app-state.ts`, `readActions` in `applyAppStatePage`                                      | keeps a retired action (`REMOVE`) under a key of its own                                | a retired record's old action would replace the newer one                                 |
| 5   | `Utils/process-message.ts`, `isRealMessage`                                                     | excludes a `MESSAGE_EDIT` secret-encrypted add-on                                       | an encrypted edit would raise the unread count and unarchive the chat                     |
| 6   | `Types/Message.ts`, `MiscMessageGenerationOptions` and `Socket/messages-send.ts`, `sendMessage` | accepts `additionalAttributes` and starts its own `additionalAttributes` object from it | the CLI sends `peer_recipient_pn`, as WhatsApp Web does, without rebuilding `sendMessage` |
| 7   | `Socket/chats.ts`, what `makeChatsSocket` returns                                               | `appPatches: makeAppPatches(…)`, next to `appPatch`, with the socket's private pieces   | sends several changes of a collection in one request, as WhatsApp Web does                |

How to put each one back on a new release, and the test that guards it:

- **1. `onAppState`**: one optional field, anywhere in `SocketConfig`. Without it nothing compiles.
- **2. `notifySync`**: inside the page loop, after the page is saved and merged and before the loop decides whether to return. It must run **before** the `finally` block turns the mutations into chat events: the CLI relies on that order. `app-state-seams.test.ts` › "announces each saved page, with its version and consolidated actions, before any chat event".
- **3. `observePatch`**: replace only the opening `await appStateQuery({` of the call that sends the encoded patch. The reply is announced before the version is saved, so it stays evidence if saving fails. `app-state-seams.test.ts` › "hands over the very patch object, its version and the raw reply before saving".
- **4. Retired action's key**: in `readActions`, where a fresh action is stored by its `index`. See [Retired records](#retired-records). `retired-records.test.ts` › "a new … survives the retirement of the old record".
- **5. `isRealMessage`**: one more condition. `encrypted-edit.test.ts` › "an encrypted edit does not count as a new message".
- **6. `additionalAttributes`**: `const additionalAttributes: BinaryNodeAttributes = { ...options.additionalAttributes }`; attributes `sendMessage` sets itself come later and win. Channel edits and deletes ignore them. `send-additional-attributes.test.ts`.
- **7. `appPatches`**: one import and one entry in the returned object. The first argument is the socket's own state, the second the core's functions (a sync under the lock, the saved state, the query), the third the connection counter. If the core renames or changes one, adapt the types in `src/Owned/app-patches.ts`. `app-patches.test.ts` › "sends a list in one request, with no sync before it". `app-patches-encoder.test.ts` guards the encoding against the core's decoders.

`core-app-state.test.ts` and `app-state-reentry.test.ts` guard no seam: they pin what the CLI relies on in the untouched core (chat events, saved versions, receipts, rejected patches).

### What `onAppState` receives

```ts
makeWASocket({
	onAppState(notice) {
		if (notice.kind === 'sync') {
			// { collection, version, initialSync, mutations }: one saved page, its last action per index.
		} else {
			// { patch, version, reply }: the object given to `appPatch`, and the server's raw answer.
		}
	}
})
```

- To match a reply to a request, call `sock.appPatch(chatModificationToAppPatch(mod, jid))` and compare `notice.patch` by identity. There is no request ID.
- `version` in `sync` is where the page ended, not the version of each action. A page with no action, or only retired ones (`REMOVE`), is not announced. Records can be historical or repeated. One exception to "saved": when a business chat assignment makes the core rebuild `regular`, it saves only the last page but every page is announced; the CLI never triggers that.
- No notice means no reply: transport errors, timeouts and collections the core refuses reject `appPatch` as upstream does. The core accepts any other reply, so the consumer must judge it.
- There is no notice for a local echo: `appPatch` resolving, after a reply at a known version, already says so.
- Notices are raw and shared with the core: never change, log or store them as they are.
- A callback that throws or rejects changes nothing in the core. Only the notice kind is logged.

### Sending several changes: `appPatches`

`sock.appPatches(patches: WAPatchCreate[]): Promise<void>` sends changes of **one** collection as one patch, from the saved version and under the lock of `appPatch`. It syncs first only when the collection was never synced or is blocked on a missing key. `appPatch` is untouched.

It resolves only when the server's reply names the new version, which is then saved. `onAppState` gets one `patch-response` per object of the list, in order, with the same version and reply. Of two changes with the same index only the last is sent, but both are answered. An empty list resolves without a request.

| It rejects with                                                      | Was the list applied? | What the caller does                                                                                |
| -------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------- |
| `data.appPatches === 'conflict'`, `data.synced === true` (409)       | no                    | `onAppState` already told what changed: check the rules again, then call again, a few times at most |
| `data.appPatches === 'conflict'`, `data.synced === false` (409)      | no                    | the collection could not be synced: try later                                                       |
| `data.appPatches === 'too-large'` (413)                              | no                    | split the list                                                                                      |
| 400: two collections, a chat assignment, no key; `data.isMissingKey` | no                    | a bug in the caller, or no key yet                                                                  |
| 409 without `data`: not synchronized                                 | no                    | as `appPatch`: try later                                                                            |
| `data` is a number: the server's own error code                      | no                    | as `appPatch`                                                                                       |
| anything else (timeout, closed connection, 502, failed save)         | **unknown**           | nothing was saved: the next call meets a conflict, and its sync brings our patch if it was applied  |

- It never sends again by itself. A sync that brings changes after the call (the first one, or one the call waited for in line) also rejects with `conflict`, before sending: the caller decided without them. So one conflict also rejects the calls already waiting.
- The limits are WhatsApp Web's for an inline patch: 100 mutations and 10,000 bytes, which is about 40 archives or 37 reads with one message in their range. Above them it uploads the mutations; we do not. One change alone has no size limit, as in `appPatch`.
- Not covered: key rotation (retiring the record of an older key) and business chat assignments.

### Retired records

When an account rotates its app-state key, a new archive or read action is followed by a syncd `REMOVE` that retires the previous record. That `REMOVE` still carries the old action under the same index, and the core keeps only the last action per index, so the new one is lost to both `onAppState` and the core's own chat events. Upstream 7.3.1 still does this: with its `Utils/app-state.ts` untouched, the tests in `retired-records.test.ts` fail.

Since 7.3.0 a mutation carries its `operation`, and `processSyncAction` ignores a `REMOVE` except to clear a contact's name, on purpose. Only the overwrite is ours to fix, by keeping the retired action under a key of its own. In `readActions`:

```ts
const retired = operation === proto.SyncdMutation.SyncdOperation.REMOVE && parts[0] !== 'contact'
mutations[retired ? `${index}:retired` : index] = { syncAction, index: parts, operation }
```

The retired action stays in the page, because upstream's own tests require a lone `REMOVE` there, and `notifySync` leaves it out of the notice.

Contacts keep upstream's behavior, which leaves one known gap: if a contact is renamed right after a key rotation, the `REMOVE` of its old record still replaces the new name, and the core announces the contact without a name (`contacts.update` with `name: undefined`). The CLI ignores an undefined name, so it keeps showing the previous one.

### If it broke here, look there

| What fails                                               | Look at                                                                                            |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| The patch does not apply (the upgrade names the files)   | upstream moved a line a seam sits on: put that seam back with the list above                       |
| It applies, but `tsc` fails in `src/Owned/` or at a seam | upstream changed a type or signature the seam passes: adapt `src/Owned/`                           |
| It compiles, but a test in `__tests__/Owned` fails       | the core calls our code at another point or with other data: the test names the seam               |
| Only `core-app-state` or `app-state-reentry` fails       | the core itself changed; check whether the CLI relies on the old behavior                          |
| Only **CLI compatibility** fails, in `sdk-shapes`        | the core emits another shape: compare the two upstream releases, then the CLI branch on that field |
| Only **CLI compatibility** fails, elsewhere              | the CLI's own handling (`src/app-state.ts` there projects the notices)                             |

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
node maintenance/upstream.ts assemble v7.3.1  # re-apply our patch onto a tag; for the pinned tag, tree equals mainTree
```
