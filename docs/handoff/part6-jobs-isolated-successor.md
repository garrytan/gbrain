# Isolated jobs recovery draft — not a ready cut

TL;DR: This backup is deliberately incomplete. Do not merge it into A1 or WIP.
We learned that policy-only recovery fragments do not supply the jobs member registrations. You should finish the capability closure before claiming 6-B parity.

## Base and scope

- Base: current A1 `2a86c78d330f1ba8cb0e72a457fd4716f5b47c45`, with current master `16166ac15db5f528a9d1d4888f3482ed98acfc2b` plainly merged.
- Own source: exactly 90 added lines across active `owner-ipc/confirming-reads.ts` and `owner-ipc/routes.ts`.
- No dormant table wiring, native changes, remote admission, Part5 merge, RLS guard edit or SQL golden edit.
- Source scope is jobs-only: 25 local reads, 26 inspection/unknown/no-op decisions, limitation notes, runOperation receipt-reader holds and honest current-state advice.
- Test files are copied from the proven WIP, without weakening assertions. The notifier marker test file is new on this base because A1 does not contain that family.

## Reproduction and limitations

- Before the 90 source lines: scoped recovery/orphan tests: 0 pass, 9 fail.
- After the 90 source lines: 4 scoped policy tests pass; the attempted full socket run totals 12 pass, 30 fail.
- Socket failures are `TypeError: client[member] is not a function`: A1 lacks Part6 jobs/notifier/subagent member registrations. This is not a successful end-to-end cut.
- The run named a forwarded-writes suite absent from this base; it did not run that suite. Do not count it as covered.
- No isolated native parity, full semantic TypeScript or ship receipt exists.
- A1's tally file is absent. The attempted notifier tally edit stopped at its missing-file check after the 90 source additions; no tally file was created.
- Relevant WIP prerequisites include member registrations, SQL methods, adapters and dispatch. Do not register just enough fake methods to hide missing real implementations.

## Proven WIP control

- WIP `06689a391021c8f0634f3c3a53f27ac5bcab415a` passes the 25-reader remote-denial matrix and full recovery/socket suites: 71 tests, 689 assertions.
- Fresh WIP jobs/subagent and existing A2 proof: 66 tests pass, 1,516 assertions; real PGLite, Postgres and exact-build Rust.
- Fresh WIP recovered A2/marker proof: 26 tests pass, 634 assertions. Eight absent-registration refusals remain losses, not implementations.
- Marker proof populates 1,003 markers: the global 1,000-row window omits the target; the original-source read returns its exact committed marker.
- None of these WIP results proves this isolated draft.

## Binding holds

- Await only Ember's explicit Part5 PR-open head before Part5 integration. Never guess its head.
- Never merge the 12-wrapper backup, the repair-failures backup or the ae5e-based A2 backup tree.
- A1 and A2 remain NOT READY. No PR creation, CI dispatch, comments, master merge, force push, rebase, amend or stash.
- Approved continuation plan applies; do not re-plan or ask duplicate approval.

https://github.com/garrytan/gbrain/tree/vorflux/part6-jobs-recovery-successor
