# Common context for Part 8 RawValue round (2026-12-13)

Standing rules (Garry Tan, for ALL Vorflux work): read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it. Key points: keep going; tell the truth, losses included (never hide a skipped check, failed test or guess); be quiet.

Repo: github.com/garrytan/gbrain, main checkout /code/garrytan/gbrain (on master; do not touch it). Work only in worktrees under /var/tmp/p8/. Add worktrees with `git -C /code/garrytan/gbrain worktree add ...`.
In each new worktree: `ln -s /code/garrytan/gbrain/node_modules node_modules` (or copy the symlink used by /var/tmp/p8/wt-fred: check `ls -la /var/tmp/p8/wt-fred/node_modules`) and `ln -s /var/tmp/p8/wt-raw/rust/target rust/target`. These untracked symlinks must never be committed.

The reserved key: `$serde_json::private::RawValue`. serde_json with feature raw_value (on in gbrain-store) makes its generic `Value` visitor treat a map whose FIRST key is that name as a raw-JSON transport: it re-parses the string value as JSON (so `{"$serde_json::private::RawValue":"0"}` silently becomes `0`, and `"not JSON"` becomes an error). serde_json also has preserve_order on, so object key order is insertion order; JS key order is kept into the napi `serde_json::Value`. SQL engines (PGLite, Postgres) store jsonb with keys ordered by length then bytes, so a reserved key (30 chars) can become first only after that reorder when it sits beside longer keys. The shared safe decoder is `rust/crates/gbrain-store/src/jsonb/plain.rs` (de_value, de_opt_value, de_map, de_opt_map, from_slice, de_record_map). Never copy a decoder; use that module.

Parity test runner: `/var/tmp/p8/scripts/pt.sh ADDON LOG FILES...` runs PGLite + Postgres + Rust arms (Rust addon = ADDON). Override the Postgres DB with env `PGURL=postgresql://postgres:postgres@127.0.0.1:5442/<db>`. Postgres container is `p8-pg-pin` on port 5442 (postgres/postgres). Use YOUR OWN database names (prefix given in your brief), created with `docker exec p8-pg-pin psql -U postgres -c 'CREATE DATABASE x'` then `... -d x -c 'CREATE EXTENSION vector'`. Never share a DB with another running job.
SQL-only run (no Rust arm): `DATABASE_URL=... GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test --timeout=120000 FILE`.
Addon build: from the worktree root, `flock /var/tmp/p8/cargo.lock bun run rust:build > LOG 2>&1` then `cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/<name>.node`. The target dir is shared through the symlink, so ALWAYS hold /var/tmp/p8/cargo.lock for any cargo or rust:build command (`flock /var/tmp/p8/cargo.lock ...`). Copy the addon immediately after the build, inside the same flock if possible, because another job can overwrite rust/target/addon.
Native tests: `flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --lib <filter>` from `<worktree>/rust`.
Typecheck: `flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`. Generated files: `bun run check:regen-all`. Coverage table after adding parity cases: `bun test/engine-parity/coverage.ts --write` (commit the updated test/engine-parity/coverage.tsv).
Run long commands with run_in_background and wait for them. Put logs under /var/tmp/p8/logs/<your area>/. Never pipe test output through head or tail; redirect to a file, then grep the file.

Hard constraints:
- Do not touch these branches: vorflux/part8-rawvalue (633e8c4f0e), vorflux/part8-floatrt, vorflux/part8-rawvalue-r2red, vorflux/part8-floatrt-r2red, vorflux/part8-rawvalue-paths (719e8d859c), vorflux/part8-rawvalue-r2fix (8c889ddcd7, frozen), vorflux/part8, vorflux/part8-links, vorflux/part8-bytecount, vorflux/part8-batch3, any Part 7b branch, master. A detached worktree AT one of those commits for building or running is fine; never commit or push to them.
- Never merge. No stash, amend, rebase, reset, force-push, `git add -A`, `git commit -a`. Commit with explicit paths.
- Do not edit check scripts, raise baselines or add allowlist rows. No expected-fail markers (test.failing, skip, todo). Never loosen a case to make it pass or to make it fail.
- Do not run a code review. Do not post PR, Slack or GitHub comments. Do not message anyone; report back to the main agent only.
- Commit messages: plain English that says what changed for a user. Push with `git push origin HEAD:<branch>` (no force) and verify with `git ls-remote --heads origin <branch>`.
- Use /var/tmp, never /tmp.
