# Rust engine recovery drills

Scripted drills for backup and restore on a Rust-engine brain. The drills use temp brains only and
never touch a live brain, a paid provider or the network.

## Restore drill (dry run)

```bash
bun run rust:build                       # builds rust/target/addon/gbrain_engine.<target>.node
bun recovery-drills/restore-drill.ts     # [--addon <path>] [--out <dir>] [--keep]
```

The drill writes `<out>/drill-report.json` and `<out>/drill-report.md` (default out dir
`/var/tmp/gbrain-restore-drill-<timestamp>`). Every check has a state (`pass`, `refused`,
`not_served`, `fail`) and the state expected at this build. The drill exits 1 when any check
differs from its expected state, so a change in what the Rust engine serves shows up as a failure.

Steps: init a Rust brain, seed it, run `gbrain backup create`, write more, run
`gbrain backup restore --into`, then compare the restored brain with a dump taken at backup time.
After that it runs the refusal cases and the CLI write case below.

Result at origin/master 5a8279cca5 (run twice, same result): 151 checks, pass 125, refused 17,
not_served 9, fail 0, unexpected 0. Report: `results/restore-drill-5a8279cca5.md`.

### What passed

- Backup with no blockers, restore to a new directory, a new brain id, no quarantined jobs.
- The restored brain equals the backup-time dump on 30 compared keys. Two keys differ, both by
  design: a source outside the managed folders loses its `local_path`, and
  `autopilot.dream.enabled` is off after a restore.
- Writes made after the backup are absent from the restored brain.
- Keyword search on the restored brain returns the backup-time hit.
- The original store and the archive are unchanged by the restore command, and
  `verifyStoreDir` says `ok`.
- A restore into an existing target refuses `restore_target_exists`. A second target restores to
  the same content with another brain id.

### What refused (by name, nothing published)

| Family | Blocker and refusal text |
|---|---|
| guest source, tag `0` | `unclassified_state (1, tag 0x30)` |
| secret store, tag `3` | `unclassified_state (1, tag 0x33)` |
| page extraction state, `~e` | `unclassified_state (1, tag 0x7e)` |
| guest mark, `~g` | `unclassified_state (1, tag 0x7e)` |
| guest promotion, `~p` | `unclassified_state (1, tag 0x7e)` |
| access tokens, jobs `0x2b` | `unclassified_state (1, access tokens (jobs 0x2b))` |
| local writer + OAuth client | `archived_authority (2, local writers <id>; OAuth clients c1)` |

### What is not served yet (named gaps)

1. `gbrain init --rust` does not exist (`unknown_flag`). The working path writes
   `.gbrain/config.json` with `engine: "rust"` and then runs `gbrain init --non-interactive`.
2. CLI `put` (executeRaw), `import` (replaceDerivedAliases), `get` (executeRaw),
   `list` (listPages listColumnsOnly) and `search` (readPageTrustRows) refuse
   `engine_capability_missing` on a Rust brain. The drill seeds through typed engine members.
3. Blocker: a refused CLI `put` or `import` still registers a local writer. The next backup then
   carries `archived_authority`, and restore refuses. The documented way out (revoke the local
   writer, back up again) does not work on Rust: `gbrain auth local-writer revoke` and
   `auth local-writer list` refuse (executeRaw). The typed member `revokeLocalWriterRow` is served
   and clears the blocker, which the drill shows.
4. Engine `putPage` does not chunk, and a later page write leaves the text projection unsealed.
   The drill calls `sealChunks` last so keyword search has a hit to compare.
5. Restore refusals name the `~` families only as `tag 0x7e`, not as `~e`, `~g` or `~p`.
6. Access tokens and OAuth clients are served on Rust, so `gbrain auth create` or
   `auth register-client` on a Rust brain would make it unrestorable. Not run through the CLI.
7. Forward risk: once fact extraction is served on Rust, every brain that extracts facts holds
   `~e` and refuses restore. Classify `~e` before extraction is served (a DECISION, not built).

## Red tests and notes

These files sit outside `test/`, so the unit runner does not pick them up. Run them by path after `bun run rust:build`.

| File | Item | At master 5a8279cca5 |
|---|---|---|
| `rollback-after-writes.test.ts` + `.md` | rollback to PGLite after new writes on Rust | 3 pass, 1 red (the Rust writes are lost on PGLite, silently) |
| `fingerprint-failback.test.ts` + `.md` | failback fingerprint check must read the live Rust pairs | 3 pass, 1 red (seam missing; option A chosen) |
| `refused-families.md` | which test names each refused backup family | report only |
