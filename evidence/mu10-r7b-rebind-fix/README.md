# mu10 round-7b: the mid-call rebind MUST (neon delta + carbon delta), fixed

Fix range: `12a67a1dff1181aa0584ad61608cf4d9cac40fff..15d3b42373` on `vorflux/mu10-delta-review`
(one commit, `15d3b42373` "A served claim builds its record from the binding it verified, and the binding may
not move during the call"). Rulings: EMBER-mu-unitA-neon-fix (delta), EMBER-mu-unitA-carbon-fix (delta, lifts the
push hold). Both verdicts named one open MUST at `src/core/rust-engine/served/remote-claim.ts`; this round fixes
the union.

## The fix

- `storedRecord` receives the binding `verifyRemoteClaim` verified (`member`, plus the store's `may_act_for` read
  so an attested audience resolves exactly as before) and builds the record from it, so `remoteCallerAccess`
  never re-reads the binding live during the build: a rebind between the verification and the build cannot
  widen the record. Guard (a): on every plain frame (no actor, no audience) the built record's identity must
  still equal the once-read binding. Guard (b): after the build, the credential's member is checked live again
  and a fresh live binding read must still equal the once-read binding, so a single rebind or a demotion fails
  `member_mismatch`; a double rebind back passes and answers the record the verified binding builds (no promotion).
- `storedScopes` reads a non-null `allowed_operations` column fail-closed (garbage grants nothing), matching
  `src/core/ops/persistence.ts` (carbon N3).
- R6 asserts the store's remote policy on every arm, the served wire included (neon N2): a direct claim-check on
  the arm's claim engine (the served owner's on a served arm) reads the resolved record, and the same claimed
  record runs over the served connection.

## Revert table (guard -> file:line -> red cases; revert runs on the PGLite arm of the fix head)

| Guard | Where (`15d3b42373`) | Reverted alone | Red cases (token+client) |
|---|---|---|---|
| (a) record-vs-binding identity, every plain frame | `src/core/rust-engine/served/remote-claim.ts`, the `own.identity` vs `bound` check before narrows | `rv-a.log` | M3-2G x2: a rebind that returns inside the store record build runs the call (the record built empty, the final read matches again) |
| (b) post-build live binding equality + `boundMemberNotLive` | `src/core/rust-engine/served/remote-claim.ts`, the `memberIdentityFor` re-read vs `bound` | `rv-b.log` | M3-2B x2 (rebind + disable answers owner access), M3-2F x2 (a mid-call demotion from the owner keeps the owner's record) |

## Fail-first at `12a67a1dff` (`ev-failfirst-12a67.txt`, PGLite)

Red: M3-2C token+client (single rebind to the owner accepts the forged owner record — the neon 2C leak),
M3-2D token+client (double rebind promotes the forged owner record — the neon 2A / carbon 2A leak),
M3-2F token+client (a mid-call demotion from the owner keeps the owner's record — carbon 2D),
M3-2G token+client (the rebind that returns inside the build runs the call). 8 red, 41 green at the base head.
Green at the base head (guards, not regressions): M3-2A, M3-2B, M3-2E, R2-R6, R7.

## Green at the fix head `15d3b42373` (all 5 arms)

- `test/mu10-r4-claims.test.ts` 49/0: PGLite+PG17 (`ev-fix2-claims-final-embedded.txt` covers pglite, postgres and
  the embedded Rust arm in one run), served env and served config (`ev-fix2-arms-served-env.txt`,
  `ev-fix2-arms-served-config.txt` carry it in the core set).
- Core set (9 files): PGLite+PG17 **119/0** (`ev-fix2-arms-pg.txt`), embedded Rust **119/0**
  (`ev-fix2-arms-embedded.txt`), served env **120/0** (`ev-fix2-arms-served-env.txt`), served config **120/0**
  (`ev-fix2-arms-served-config.txt`).
- The 29-test regression set stays green: `delegated-execution.serial` **37/0** (`ev-fix2-delegated.log`) and the
  six remaining suites **45/0** (`ev-fix2-29.log`).
- Managed pins and the attested/served claim path (`ev-fix2-byteid-served.txt`, served env):
  `hidden-edit-boundaries` 4/0 and `stale-credential-binding` 5/0 managed pins match,
  `rust-served-remote-writes` 33/0, `rust-served-remote-whole-ops`, `rust-served-remote-doctor`,
  `access-qm-actor`, `auth-binding-attest-sources` all green. The pre-existing
  `served-remote-write-requests` pair (the `cancel_write_request` divergence, a ruled follow-up) is unchanged:
  **22 pass / 2 fail**, identical to `eb991de85a` and `bebc7552c3` — the trusted-local and owner HTTP output
  stays byte-identical to the reviewed range.
- Goldens (`ev-fix2-goldens.txt`): `export-surface-golden` 2 pass / 2 fail (the pre-existing pair, identical at
  `bebc7552c3`), `cli-goldens` green, `rust-owner-forwarded-writes` green; `qm-memory-propose` failed one case in
  the combined run and passed **35/0** standalone (a load flake, not a regression).

## Gates at `15d3b42373`

`bun run typecheck` PASS; `bun scripts/regen-all.ts --check` all artifacts fresh;
`bun scripts/check-master-preserved.ts --head HEAD` FAIL exactly the known A pair, 2/842
(`marker-sql.ts` move + `openclaw-skill-plugin.test.ts` split, content preserved at the new paths); the #11305
hand check PASS (the three named files absent as at `ad47a64a50`); `cargo test -p gbrain-store --lib`
**1958 pass / 0 fail**; `cargo clippy -p gbrain-store -- -D warnings` PASS; `test/rust-parity-tally.test.ts` 8/8
(in the core set); the reach rule for `served/remote-claim.ts` in `test/remote-admit-dispatchers.test.ts` gained
`engine.readMayActFor` (alphabetical position) and the suite is green.

## Environment

Same sandbox as the round-7 pair-fix evidence (`evidence/mu10-r7-pair-fix/README.md`): Bun 1.4.5, the addon built
from the branch's `rust/` tree, PostgreSQL 17 on 127.0.0.1:5432, isolated per-arm databases, revert runs
restored with `git checkout --` and the tree is clean after (`git status --porcelain` empty).
`/code/garrytan/gbrain` untouched (master).
