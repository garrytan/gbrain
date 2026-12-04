# Rust engine: thesis, targets and stop conditions

Status: proposed, one page. The plan of record is [RUST_ENGINE.md](../RUST_ENGINE.md); this page says
why the port exists, how we will know it worked, and when we stop. The generated
[status page](status.md) says where it stands today.

## Why build it

GBrain runs on PGLite (embedded Postgres compiled to WASM) for one person on one machine, and on
Postgres with pgvector for shared brains. Both carry costs a user feels: PGLite boots a WASM heap and
replays its schema before the first answer, serializes every write through one owner, and runs out of
memory on large vector builds; Postgres needs a server someone has to run. The Rust engine is one
native store linked into the `gbrain` process. If it works, a user gets a brain that opens at once,
takes writes from many clients, and stays small in memory, with nothing extra to install or operate.

The bar for turning it on by default stays the one in the plan (D17, D23): equal or better than
Postgres and PGLite on every measured axis, with the same answers. The goal behind it is a brain many
users and machines can share that beats Postgres with pgvector by a wide margin.

## Three user targets

Each target is measured on the same machine, same corpus and same run as PGLite and Postgres, with
p50 and p99, by a named step in `rust/bench/` and a card in the gbrain-evals `engine-bench`.

| # | Target | Measure | Pass | Today |
|---|---|---|---|---|
| 1 | Starts at once, nothing to set up | A fresh `gbrain init` brain on Rust, no hand-edited config: time from process start to the first answered `get` and `query` (CLI and MCP), 10k-page fixture | first answer under 500 ms on the CLI (PGLite budget is 2,172 ms on the MCP path, `scripts/scale/budgets.json`); engine open under 50 ms; one `gbrain` binary plus one verified addon, no server | not met: a fresh `init` brain refuses the swap (managed storage) and `remember` and `import` refuse on master; see the status page |
| 2 | Many readers and writers at once | Committed writes per second through `transaction(fn)` at 1, 4, 16 and 64 writers, and read throughput at the same counts; later the same across several hosts through one Rust server ([multi-user-server.md](multi-user-server.md), M1 to M3) | single host: at least 3x PGLite and at least equal to Postgres at 16 and 64 writers, with no lost update and no double claim; multi-host: at least equal to Postgres at 64 writers over 4 hosts | not measured in a counted wave: criterion 8 (speed) was `not_run` in the only counted wave; the server phases are design only |
| 3 | Small in memory | Peak and steady RSS while importing and searching 200k and 1M chunks (1,024 dimensions), beside the Postgres server's RSS for the same corpus | steady RSS at most half of Postgres for the same corpus; the 1M-chunk vector build finishes inside a memory budget written before the run, with no out-of-memory | not measured in a counted wave |

Retrieval quality is not a target to win; it is a floor. Every counted wave must show Rust answers
equal to PGLite and Postgres under the preregistered rules, or the speed and memory numbers do not
count.

Speed gates only the switch to Rust as the default engine, against a bound written down before the
run. An opt-in swap, where a user chooses Rust, may ship slower than PGLite or Postgres; the release
notes and the status page then name speed as a known loss. This sentence describes how the targets
are read; it changes no gate or threshold.

## Stop conditions

The port stops, or narrows to what already passes, when any of these is true. Each is checked by the
maintainer against a counted gbrain-evals wave or the status page, never against a pull request's own
claims.

1. **No fresh brain by Jan 15, 2027.** A fresh `gbrain init` brain on Rust cannot run `import`,
   `search`, `query`, `get`, `remember` and `recall` over CLI and MCP with no hand-edited config, on a
   released build. Then broad porting stops; only fixes to what already landed continue.
2. **Quality loss after two fix cycles.** Two counted waves in a row after the fresh-brain milestone
   show a retrieval or memory-verb loss against PGLite (eval gate E1 or E2 FAIL on quality rows, not
   only on missing members). Then the swap closes and the port pauses for a written review.
3. **No speed or memory win.** The first counted wave with criterion 8 measured shows Rust missing
   target 2 single-host and target 3 by more than 2x on the same machine. Then the multi-user server
   phases do not start, and the plan returns to the maintainer for continue, narrow or stop
   (Checkpoint C1 in the plan).
4. **Any unexplained write difference.** Shadow mode records a write comparison it cannot explain, or
   a restore drill loses data. Then the swap closes until a fix with a fail-first test lands; a second
   occurrence on the same family stops that family.
5. **Code grows faster than coverage.** On master, the share of `BrainEngine` members the Rust engine
   serves (the status page's first number) does not rise between two consecutive month-ends while the
   Rust tree grows. Then new Rust-only code stops until the TypeScript side catches up.

## What this page does not change

No threshold, gate, override or readiness criterion changes here. Those live in
`src/core/engine-swap/` and the gbrain-evals preregistration, and change only by their own reviewed
pull requests.
