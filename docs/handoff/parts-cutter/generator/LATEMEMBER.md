# Late-member check and dynamic check

Two checks (static: five rules A to E) that catch the same bug class: a file placed in cut X depends on something the plan places in a later cut, so cut X
is broken on the Rust arm even though the finished tree (trunk, G) is fine.

| check | file | kind | needs a built tree | cost |
|---|---|---|---|---|
| late-member (static) | `latemember.ts` | reads the plan and G, no build | no | 5 to 7 s for the whole plan |
| dynamic | `dyncheck.ts` | runs the cut's tests on both arms against trunk | yes (cut tree, addon) | minutes per cut; see "Runtime" |

Both are off by default in `cut.ts`. `cut.ts <id> ... --late-check` (or `CUT_LATE_CHECK=1`) runs the static check for that cut
after the blob check (exit 4 on findings). On p14 it would fail every cut from 5.1a up to 8.4 (see
`/var/tmp/trunk2/latechk/REPORT.md`), so it stays opt-in until the plan is fixed. `dyncheck.ts` is a separate command.

## Static check: `latemember.ts`

    bun latemember.ts --plan <cut-plan.json> [--repo <git repo, default cwd>] [--cut <id>]... [--tsv <file>]
                      [--members <json>] [--allow <tsv>] [--include-tests] [--quiet]

Exit 0 clean, 4 findings, 2 usage. Run it from a repo that has the plan's `master` and `merged` commits and
`node_modules/typescript` (or set `CUT_TYPESCRIPT`). Without `--cut` each finding is listed once, at the cut of the referencing
file or unit. With `--cut X` a finding is kept when `referencer cut <= X < cut that fixes it`, so a finding disappears at the
cut that brings the member or the capability.

Member map: `late-members.<G>.json` (2602 store members for G `b8820dcf10`; fields `files`, `defs`, `cls`, plus `classes`,
`requires`, `held`). Regenerate for another G: extract G (`git archive <G> | tar -x`), symlink `node_modules`, copy
`late-dump-members.ts` in, run `bun late-dump-members.ts > late-members.<G10>.json`. The check exits 2 when the map is missing.

### Rule A: a placed file references a store member that is served only from a later cut

A store member is served at cut `max(cut of its definition, cut of its entry in STORE_MEMBERS)`. The definition is the one
`store-members/*.ts` file that exports it (whole-file cut, or the hub unit `var|function|const|let|class:M`; master's text
counts as before every cut). The entry is `...ns` of a module that exports it, or the explicit unit
`var:STORE_MEMBERS / M` in `store-members/index.ts`.

Scanned: every whole file placed at cut c (G's text) and every hub unit placed at c (`unitsOf` of the cut's rebuilt text). A
reference is one of:

* `x.M` property access where the receiver is not a native StoreBrain (excluded receivers: `brain`, `this.brain`,
  `store.brain`, `native`, `this.native`, `storeBrain`). Typical receivers that count: `engine`, `ctx.engine`, `tx`, `exec`, `target`.
* a non-type import of M from a store-members module.
* a string literal in `Pick<...Engine..., 'M' | ...>`: the narrowed type names the member (compile-time only; class "type-only").

Findings are deduplicated per file or unit and member. Skipped: the defining file's own references, `store-members/index.ts`,
and the default ignore globs `pglite-engine.ts`, `postgres-engine.ts`, `engine-sql/**`, `test/**`, `scripts/**`, `rust/**`
(`--include-tests` scans `test/**`).

### Rule B: a capability guard asks for a capability the Rust engine reports only later

The Rust engine reports `servedCapabilities()` = (classes of members that are not `'implemented'`) minus (classes with a member
that is not in STORE_MEMBERS), then closed over `CAPABILITY_REQUIRES` in one pass. `latemember.ts` replays that for every cut
(`capsAt[c]`), using the member-table rows placed by c (`members/*.ts`) and the members served by c. A guard that sits in a file
or unit placed at cut c and asks for a capability not in `capsAt[c]` is a finding; the note names the lagging member and the cut
from which the capability appears. Guards recognised: `requireTransactions`, `servesTransactions`, `requireManagedPersistence`,
`managesWorktrees`, `requireRawSql`, `servesRawSql`, `lacksRawSql`, `rustOwnerServesPersistence`, `hasCapability(e, 'cap')`,
and `.capabilities` reads. A capability that G itself never reports is skipped.

This is the check that explains the p14 failure: `journal.ts:760` (`claimNextWrite`, cut 5.1e) calls `requireTransactions`;
the `transactions` capability is held back by one member, `beginSnapshotRead`, whose unit is placed at 8.5.

### Rule C: a placed file uses a function or value whose unit is placed in a later cut (late unit)

`import { N } from './m.ts'` (non-type, relative) in a file or hub unit placed at cut c, and a use of `N` there (call or value
reference; type positions and `a.N` property names do not count), where the plan places the unit of `N` in hub module `m.ts`
(`function|var|const|let|class:N`) at a cut u > c. Until u the cut carries master's version of `N`, or none. This is not a
store-member lookup: it is the plain "the caller sees an older unit" case, and it is what hides behind a function that exists
in both versions (forwardWholeOperation: master has it, G's version adds `requireOwnerJournal` and the remote-caller check).
Dynamic imports (`await import()` destructuring) are not followed. A module that is a whole file placed later is not checked
(tsc fails on it in the cut).

### Rule D: a placed file names a member whose route-table entry is placed in a later cut (late route)

`owner-ipc/routes.ts` decides at run time how the owner socket treats each `BrainEngine` member: `LOCAL`, `REFUSE`,
`OWNER_IPC_REMOTE_READS` (hub keys `var:TABLE / member`). A file at cut c that names such a member (`x.member`, or a `Pick`
literal) while its entry in a route table is placed at r > c is a finding; the note says what the table changes (LOCAL: before r
the member is forwarded and a callback argument refuses; REFUSE: forwarded instead of refused; REMOTE_READS: a remote caller is
refused). It needs a reference in `src/`: a member that only tests or runtime tables reach is invisible to it (see Limits).

### Rule E: a member registry lists a member by name that lands in a later cut (registry)

`src/core/persistence/purge-path-members.ts` and `fact-purge-path-members.ts` (`REGISTRY_FILES` in `latemember.ts`) list, as string
literals, every `BrainEngine` member the page purge and the fact purge call. `requirePurgePathServed` is derived only from those lists: a Rust
brain refuses the whole purge, before it writes anything, at the first listed member the engine does not serve (`phase=claim` or
`phase=preparation reason=engine_capability_missing ... does not support <member> yet (it needs the <class> capability)`). No call site is involved,
so rules A to D do not see it. Rule E treats each string literal in a registry file that names a store member as a reference at the registry's
cut; the finding is the same "served later" test as rule A. To cover another registry, add its path to `REGISTRY_FILES`.

### Allowlist

`late-member-allow.tsv` next to the script (a missing file is fine). One line per accepted finding, tab separated:
`file<TAB>member` (rules A, C, D and E), `file<TAB>*` (every member in that file), or `file<TAB>capability:<cap>` (rule B). Put the reason in a `#` comment
line above. Use it only for a finding that is proven unreachable on the Rust arm in that cut.

### Limits (read these before trusting a clean result)

* Rule D and the route-table path: `withManagedPersistencePaused` has no caller in `src/` at G (its only users are the engine class
  and tests that call `eval-harness-reads.ts` directly), so no static reference exists to flag; only a run that calls it through the
  owner socket in a cut where `var:LOCAL / withManagedPersistencePaused` is not yet placed shows the difference.
* It cannot judge reachability. A guard or call may sit in code that no test or user path runs in cut X. The dynamic check
  covers that.
* A reference through a variable or a cast it cannot see (`guardEngine(engine)` and friends) is only caught through the member
  names in the cast's `Pick<...>`. `knowledge-guard.ts` does not call `beginSnapshotRead`: it narrows to six members that are all
  placed at 5.1g to 5.6.
* Name collisions are limited by the receiver rule, not removed: `getSource` on a non-engine object named `engine` would count.
  On p14 every receiver listed was an engine handle (checked by reading the 24 lines with an unusual receiver).

## Dynamic check: `dyncheck.ts`

    bun dyncheck.ts --plan <cut-plan.json> (--cut <id>[,<id>...] | --all) [--repo <git repo, default cwd>]
        [--jobs N (cuts at once, max 3, default 3)] [--test-jobs N (tests at once inside one cut, default 1, max 4)]
        [--ahead [--ahead-all] [--ahead-fails]] [--fanin N (default 40)] [--tests a,b] [--only a,b] [--select-only]
        [--retry N (default 1)] [--out <dir>] [--trunk <dir>] [--keep]

Exit 0 clean, 4 a test fails on the cut and passes on trunk, 5 infrastructure error (cut or addon build failed), 2 usage.
Environment as in `p14v/run.sh` (`CUT_TYPESCRIPT`, `TMPDIR=/var/tmp/trunk2/s8tmp`, bun and cargo on PATH). `dyncheck.ts` does not
edit `run.sh`; it re-implements its steps: cut the tree with `cut.ts` into `<out>/w-<id>`, symlink `ms7/node_modules`, hash the
Rust sources (sha1 of `*.rs`, `Cargo.*`, `*.toml` under `rust/`, 16 hex), use or build `/var/tmp/trunk-target/r5-addons/<hash>.node`
(build under `flock /var/tmp/trunk2/cargo.lock`), copy it to `rust/target/addon/`, export `GBRAIN_TEST_RUST_ENGINE_ADDON`,
`GBRAIN_RUST_ENGINE_ADDON`, `GBRAIN_TEST_RUST_ADDON_REQUIRED=1`, run `timeout 900 bun test --timeout 120000 <file>`. `DATABASE_URL`
is removed from the environment, so Postgres arms are skipped.

### Which tests a cut runs

* S1 own: the test files the plan places in this cut.
* S2 subject: test files in the cut tree that directly import (static import, export-from, `import()`, `require`) a non-test
  file that this cut changes against the cut before (the set `cut.ts <id> --list` prints). The test text is the one the cut
  carries, which is master's text when the plan places the update later: that is the raw-sql-skip case (6.7). A changed file
  imported directly by more than `--fanin` tests (engine.ts, pglite-engine.ts, utils) is skipped and listed in
  `log-<cut>/skipped-fanin.txt`: a failure there would say nothing about one test, and S1/S3 and the cut that owns the test
  cover it. Without the cap 6.5 selects 4400 tests.
* S3 carry: engine-parity tests the plan placed in an earlier cut of the same part (same number before the dot). They must stay
  green while the rest of the part lands (credential-grant-writes, placed 6.3, at 6.5).
* S4 ahead, only with `--ahead`: engine-parity tests the plan places in a later cut of the same part (`--ahead-all`: any later
  cut), with G's text injected into the cut tree, when every relative import of the test resolves in the cut tree. They answer
  "what will the next cut's tests say about this cut". The feature a later test covers may be absent from the cut, so the
  default arm is often red too; an S4-only red is reported `ahead-red` and does not fail the cut unless `--ahead-fails`.
* X: `--tests` adds files; `--only` runs exactly these (fail-first runs, reruns).

### Arms

Every test runs on the default arm. A test whose text matches `GBRAIN_TEST_RUST_ARM`, `parityArms`, `engine-parity/harness` or
`from './harness'` runs a second time with `GBRAIN_TEST_RUST_ARM=1` and the cached addon.

### Verdict

Trunk baseline: G's text of the same test file on the G tree (default `latechk/trunk-<G10>`, `trunk-G` is reused for
`b8820dcf10`) with the G addon, per arm. Results are cached in `/var/tmp/trunk2/latechk/trunk-cache/` by (G, arm, blob of the
test, path). A case is a `(pass) name` or `(fail) name` line of bun test; a file that fails without case lines is the pseudo
case `FILE_ERROR`, a run killed at 900 s is `FILE_TIMEOUT`. A test+arm is RED when (failing cases on the cut) minus (failing
cases on trunk) is not empty and it fails again on `--retry` reruns. A test absent from G has no baseline (`nobase-red` or
`nobase-green`, informational). `red-on-trunk-too` is not a failure of the cut.

Output under `--out` (default `/var/tmp/trunk2/latechk/dyn/<timestamp>`): `results.tsv`, `log-<cut>/selection.tsv` (test and rule),
`log-<cut>/*.log` (every run), `trunk.<arm>.*.log`. Worktrees are removed (`git worktree remove --force`) unless `--keep`.

### Parallelism and runtime

At most 3 cuts at once (`--jobs`, capped at 3), one test at a time inside a cut unless `--test-jobs` is raised. Trunk baselines are
computed once per test and arm and reused by every cut and every later run. Measured numbers are in
`/var/tmp/trunk2/latechk/REPORT.md`. Creating a cut tree takes 40 to 80 s on this loaded machine (load average near 30).

## Files in this directory (handover, Sun Dec 6 2026)

- `latemember.ts`: the static check with rules F and G and the `--baseline` gate (round p16 R6). It loads `units.ts` from this directory or from `..`.
- `latemember.test.ts`: fail-first cases, `bun test ./latemember.test.ts` (26 pass here). Cases on real plans read p14, p15 and R6 plans under `/var/tmp/trunk2/`; set `CUT_TYPESCRIPT` to a TypeScript `lib/typescript.js`.
- `dyncheck.ts`: the dynamic check. It runs `cut.ts` from this directory or from `..`. Its scratch root is `DYNCHECK_SCRATCH` (default `/var/tmp/t3`, the successor trunk's machine; it was `/var/tmp/trunk2` on the machine that wrote it), so reports, the trunk cache, the cargo lock and the default `TMPDIR` sit under `$DYNCHECK_SCRATCH/latechk`, `$DYNCHECK_SCRATCH/cargo.lock` and `$DYNCHECK_SCRATCH/tmp`. `DYNCHECK_NODE_MODULES` (default `/code/garrytan/gbrain/node_modules`) gives `CUT_TYPESCRIPT`. The addon cache stays `/var/tmp/trunk-target/r5-addons`. Other `/var/tmp/trunk2` paths in this file describe the runs of that machine.
- `late-dump-members.ts` and `late-members.b8820dcf10.json`: the member-map dumper (run it in a G tree) and its output for G `b8820dcf10`.
