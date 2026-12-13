# Part 8 handoff 7: tools, probes, briefs and last logs (no secrets)

Scratch material for the next owner. Nothing here is product code. Do not merge this branch.

## Contents
- `scripts/pt.sh`: 3-engine parity runner (PGLite + Postgres + Rust). `pt.sh ADDON LOG FILES...`; Postgres DB from env `PGURL`.
- `scripts/cg.sh`: runs a command in a worktree under `/var/tmp/p8/cargo.lock`, touching that tree's `.rs` files first (shared target dir).
- `scripts/c1-*.sh`: the C1 gate / rerun scripts (paths are for the old machine; read them as a recipe).
- `probes/zz-c1-surrogate-probe.test.ts`: lone-surrogate probe (C1-4). `probes/zz-r2-managed-probe.test.ts`: R2 managed vs unmanaged probe.
- `briefs/`: subagent briefs (common rules, writers prereq B, R1-R3 R, read-side C).
- `logs/cast-*.txt`: R1-R3 rerun on 19b9983998. `logs/r2-managed-probe-c1head.txt`: R2 probe on 83a204e449.

## New-machine setup
```bash
# Postgres with pgvector, port 5442, test-only password
docker run -d --name p8-pg-pin -p 5442:5432 -e POSTGRES_PASSWORD=postgres --shm-size=64m pgvector/pgvector:pg16
mkdir -p /var/tmp/p8/{addons,logs,tmp,scripts}; cp handoff-p8-7/scripts/*.sh /var/tmp/p8/scripts/; chmod +x /var/tmp/p8/scripts/*.sh
# One worktree per commit; share node_modules and one Rust target dir
git -C /code/garrytan/gbrain worktree add /var/tmp/p8/wt-X <sha>
cd /var/tmp/p8/wt-X && ln -s /code/garrytan/gbrain/node_modules node_modules   # after `bun install` in the main checkout
mkdir -p /var/tmp/p8/target && ln -s /var/tmp/p8/target rust/target              # first worktree: create; others: same link
```

## Build the addon
```bash
/var/tmp/p8/scripts/cg.sh /var/tmp/p8/wt-X "env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build > /var/tmp/p8/logs/build-X.log 2>&1 && cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-X.node"
```
Copy the addon inside the same lock: another build can overwrite `rust/target/addon`.

## Run the 3-engine parity tests
```bash
D=gbrain_test_x1   # name must contain "test"; one DB per run
docker exec p8-pg-pin psql -U postgres -c "CREATE DATABASE $D" && docker exec p8-pg-pin psql -U postgres -d $D -c 'CREATE EXTENSION vector'
cd /var/tmp/p8/wt-X && PGURL=postgresql://postgres:postgres@127.0.0.1:5442/$D TMPDIR=/var/tmp/p8/tmp \
  /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-X.node /var/tmp/p8/logs/run-X.log test/engine-parity/<file>.test.ts
# SQL-only (no Rust arm):
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5442/$D GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test --timeout=120000 <file>
```
Native: `cg.sh <wt> "cd rust && env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --lib <filter> > LOG 2>&1"`.
Typecheck: `flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`.
Never pipe test output through head or tail; redirect to a file, then grep.

## Disk notes (old machine)
- One shared target dir was 61G. Root disk 290G, 186G used. Build with `CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0` to keep it smaller.
- Only one cargo job at a time (the lock). `cg.sh` touches the tree's `.rs` files so cargo rebuilds that tree, not the last one built.
- A parity case must call every method it declares on every arm, or the harness fails with `declaredButNotCalled`.
- `logs/reads-base.txt`: read-side red tests (7472226a61) on the ed9c27411a addon, 1 pass 12 fail. `logs/rearm-requeue-trace.txt`: scratch trace showing the existing rearmEffect/requeueParkedEffect cases pass by typed refusal.
