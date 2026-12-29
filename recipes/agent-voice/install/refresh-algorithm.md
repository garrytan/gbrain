# Refresh algorithm (diff-and-propose)

`gbrain integrations install agent-voice --refresh` re-walks the manifest, classifies every file into one of six states, and applies a deterministic decision per state. The implementation is in `src/commands/integrations.ts` under the `install_kind: copy-into-host-repo` branch (`refreshRecipeIntoHostRepo` / `classifyForRefresh`).

This file is the single home for refresh semantics. `recipes/agent-voice.md` and `install/post-install-hint.md` summarize and link here.

## State machine

For each file declared in `install/manifest.json` (plus each file in the prior install record):

```
Let src_hash   = SHA-256 of gbrain-side file at manifest.src
Let host_path  = <target-repo>/<manifest.target>
Let recorded   = .gbrain-source.json.files[].sha256 for this entry (absent if new)
Let host_hash  = SHA-256 of host_path (absent if file missing on host side)

State (and what refresh does about it):
  - "unchanged-identical"  iff host_hash == src_hash
                           → no-op
  - "unchanged-stale"      iff host_hash == recorded AND host_hash != src_hash
                           → operator unmodified, source moved → auto-updated (copied over)
  - "locally-modified"     iff host_hash != recorded AND host_hash != src_hash AND host exists
                           → operator edited locally, or has their own file or a link at that
                             path → default keep-mine; see below
  - "host-deleted"         iff host file absent AND src exists AND entry in the prior record
                           → left deleted, UNLESS --auto take-theirs (restores the file)
  - "source-deleted"       iff entry in the prior record but not in the current manifest
                           → left in place ("orphan"), UNLESS --auto take-theirs (removes it)
  - "new-in-manifest"      iff host file absent AND entry in the manifest but not in the prior record
                           → auto-installed (copied in)
```

A link has no `host_hash`, so it is always `locally-modified`: refresh never writes to the file it points at, and `--auto take-theirs` replaces the link itself. A path that leads out of `<target-repo>`, for example through a linked folder, is listed and left alone, also with `--auto take-theirs`. If `services/voice-agent` itself is a link to a folder outside, refresh stops before it writes anything.

Refresh looks at a file again just before it writes. If you saved it in the meantime, your version stays and the output says so.

There is no interactive per-file prompt: every run is non-interactive, and the only lever is `--auto keep-mine|take-theirs`. Without `--auto`, the defaults above apply (they match `--auto keep-mine`). Run `--dry-run` first to see the per-file classification before anything is written.

A path-mapping renames table in the manifest (`renames: [{from, to}]`, not yet shipped) would let refresh detect a source-renamed file as a logical update rather than a delete+add.

## The "locally-modified" decision

- **keep-mine** (the default) — leave the host file untouched. The recorded `sha256` in `.gbrain-source.json` stays as it was and is never the hash of your edit, so every later refresh sees the edit, lists the file and keeps it. A file of your own that gbrain never wrote gets no entry, even if it equals gbrain's copy.
- **take-theirs** (`--auto take-theirs`) — copy the gbrain reference over the host file. The recorded SHA becomes the new src_hash.

There is no `merge` option and no diff output. To hand-merge: run `--dry-run` to find locally-modified files, diff them yourself against the gbrain-side reference (the `src` path printed per file), merge in your editor, then re-run `--refresh`.

## Transaction journal (audit log)

`<target-repo>/services/voice-agent/.gbrain-source.refresh.log` is a JSONL append-only file. Each line records one refresh event:

```json
{"ts": "2026-05-17T12:34:56Z", "event": "preserved_local", "src": "code/server.mjs", "target": "services/voice-agent/code/server.mjs", "decision": "keep-mine"}
```

The journal is an **audit log only** — grep it to see which files were touched by which refresh and why. `--refresh` reads it back in one case only, described below. It is not rotated, and it is ignored by the scan itself (host-only metadata, not a managed file). Once `.gbrain-source.json` has `"record_format": 2` you can delete or truncate it whenever you like.

### Records written by older releases

Releases up to 0.60.881.0 recorded a kept edit under the edit's own hash, so the next refresh replaced the edit. They also dropped a file you had deleted from the record. The first refresh with a newer gbrain repairs such a record from the journal before it copies anything: a kept edit gets an empty `sha256` and stays yours, and a deleted file stays deleted.

The journal can be missing, damaged or from another branch, so that first refresh also copies every file it is about to update to `<target-repo>/services/voice-agent/.gbrain-source.backup/` (or `.gbrain-source.backup-2/` and so on, so an earlier backup stays) and says so. Compare the files there with yours, then delete the folder. Every file it doesn't update loses its old hash, so a later refresh can't take an edit for an old copy.

## CLI surface

```bash
gbrain integrations install agent-voice --target <repo> --refresh
gbrain integrations install agent-voice --target <repo> --refresh --dry-run              # report-only, per-file detail
gbrain integrations install agent-voice --target <repo> --refresh --auto take-theirs     # always take upstream
gbrain integrations install agent-voice --target <repo> --refresh --auto keep-mine       # explicit form of the default
```

`--auto <decision>` applies the named decision to ALL `locally-modified` files (and, for `take-theirs`, also restores host-deleted files and cleans up source-deleted orphans). Useful for CI lanes.

## What this v0 deliberately skips

- **Interactive per-file prompting and a merge option** — every run is batch; hand-merges happen in your editor between a `--dry-run` and a re-run.
- **Journal replay / partial-apply resume** — an interrupted refresh is simply re-run; classification is recomputed from scratch, and completed copies classify as `unchanged-identical` on the second pass. A file the interrupted run added has no record entry yet, so later releases list it as yours; `--auto take-theirs` hands it back.
- **Journal rotation** — the log grows unbounded (slowly); truncate it yourself if it bothers you.
- **A concurrent-refresh lock** — don't run two refreshes against the same host repo at once.
- Renamed-path detection (the `renames` table above).
- Semantic merges (file-level only; no per-hunk picking).
- Manifest schema migration (breaking manifest changes are handled by the install command refusing to refresh and asking the operator to re-install).

Each of those is a follow-up TODO.
