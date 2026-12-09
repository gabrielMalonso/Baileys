# Maintaining our Baileys SDK

This repository is an exact upstream Baileys release tag plus one small, owned patch. Consumers install our validated, compiled package; they never reconstruct upstream or apply patches themselves.

## What we carry

`upstream.json` pins the upstream release (`version` and the commit its `v<version>` tag points to). The tree is that tag, minus upstream's GitHub workflows, plus:

- **App-state evidence** (`packages/baileys`, documented in `APP_STATE.md`): the unbuffered `app-state.update` event for decoded read/archive actions (`sync` with collection version, representation and MAC verification), local echoes and patch responses correlated by an optional `requestId` on `chatModify`/`appPatch`; committed-page-only emission and per-listener isolation. Proposed upstream as WhiskeySockets/Baileys#2878.
- **Retired records**: a syncd `REMOVE` carries the retired record's old action; it is not dispatched as a new state change (both the `baileys-core` page path and the legacy JS `decodePatches`).
- **Encrypted edits are not new messages**: `isRealMessage` excludes a `MESSAGE_EDIT` secret-encrypted add-on, so it neither raises the unread count nor unarchives the chat.
- **Transitional** `decryptMessageEdit`/`isEncryptedMessageEdit` exports, kept only until the CLI uses the SDK's own edit decryption.
- Fork-owned files: `maintenance/`, `.github/workflows/owned-*.yml`, `upstream.json`, this guide and `APP_STATE.md`.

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
