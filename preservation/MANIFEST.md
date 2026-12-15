# Part 7b preservation snapshot

Made on 2026-12-14 (PST) for an owner preservation hold. This branch is not for review or merge.

- Base: `78a746ea39498a240396e88a32c3192871252db6`, the frozen head of `vorflux/part7b` (pull request https://github.com/garrytan/gbrain/pull/11510). This commit adds only the `preservation/` folder on top of that head.
- At snapshot time, the `vorflux/part7b` worktree was clean, had no local commits beyond origin and had no stashes. The `fix/pregate-pins-part7b` worktree was also clean and matched origin at `e638801e7f`.

## `part7b-evidence.tar.gz` (sha256 dfc128ce5482b4af7bc9a4d839af308fd83641239039fccba57bdda9acea3603)

Unpack with `tar -xzf part7b-evidence.tar.gz`. Everything is in `evidence/`:

| Files | What they are |
|---|---|
| `scratch-branches.bundle` | The three local scratch branches, which were never pushed: `scratch-pre7b-c1-carry` (a33796d6be), `scratch-pre7b-part8` (b45b64f177) and `scratch-pre7b-part8-batch3` (8f97af59fc). These are trial merges of part 7b with part 8 and C1, used for the pregate pin work. Restore them with `git fetch evidence/scratch-branches.bundle 'refs/heads/*:refs/heads/*'`. |
| `p7b-red-*.txt`, `p7b-green-*.txt` | The new forecast pin and parity tests in the master merge, failing before the fix and passing after it, on PGLite, Postgres and Rust. |
| `p7b-wide-*`, `p7b-sqltext-*`, `p7b-takes-*`, `p7b-fix*-*.txt` | The related test runs on the three engines (forecast journal, typed read members, SQL-text goldens, takes callers). |
| `p7b-verify*.txt`, `p7b-regen*.txt`, `p7b-tsc*.txt`, `p7b-ratchet.txt`, `p7b-ms.txt`, `p7b-fs.txt`, `p7b-g*.txt` | Local `bun run verify` (111/111 on the last two runs; the first timed out on typecheck under load), `check:regen-all`, typecheck and guard outputs. |
| `p7b-cargo*.txt`, `p7b-clippy.txt`, `p7b-fmt.txt`, `p7b-rustbuild.*` | Cargo tests, clippy, fmt and the addon build. |
| `p7b-cov*.txt` | The parity coverage report refresh and its test. |
| `p7b-push*.txt`, `p7b-*msg.txt`, `p7b-commit.txt` | Push outputs (managed hook) and the commit messages used. |
| `p7b-checks.tsv`, `p7b-all.tsv` | CI check-run snapshots for heads 78a746ea39 and earlier. |
| `p7b-runs/`, `p7b-size/` | Earlier evidence runs for the PR body Testing and Size sections. |
| `pr11510-*.md` | Copies of the PR body before and after past edits. |
| `p7b-run3.sh`, `p7b-poll.sh` | The helper scripts that ran tests on three engines and polled CI. |

The logs contain only the throwaway local test database URL (`postgres:postgres@localhost`). A secret scan of the files found no tokens or keys.
