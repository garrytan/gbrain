# Part 6 successor: blocked at the master-only readiness requirement

TL;DR: The refreshed dependency trial passes. The master-only cut still lacks four prerequisite APIs.
We learned that the trial closes the compile gaps. Keep the cut free of part 5/5b ancestry.

## Pushed heads
- Cut: 3ede5a19c47f7fc1dd2dc97b79c253a8740ab39f. No scratch files, no part 5/5b ancestry.
- Refreshed trial: d249e55ee073ec563f8f37e6c3dcec24835b7861.
- Master: 427f5b2504e7c12a0ff6f9db759f4d315a5ad960, unchanged.
- Original handoff preserved on vorflux/part6-rotation-handoff at 33ea9fcfe5.

## Work and evidence
1. Moved the original handoff to its separate pushed branch. Original 3,043/42 source count excluded scratch.
2. Removed scratch from cut with one plain commit. No-undo passes 0/2.
3. Trial starts at exact 54a7a72451, merges exact eba73857b3, then cut with plain --no-ff merges.
4. Trial preserves old f7d76bc0d0 as an ancestry-only merge. Its old content does not overwrite the refreshed tree.
5. Reused prior composition only after applying each refreshed parent delta. Restored the missing runtime 47-method receiver-safe facade.
6. Found 48 missing diagnostics admission entries, all part 6, not 5b. Added explicit read/write entries to cut and trial.
7. Trial typecheck passes at final d249e55ee0. Cut typecheck has seven errors across insertOauthClient, insertAccessMember, tombstoneAccessMember (part 5), bumpPageRetrievals (5b-C1a).
8. Both cut and trial census/coverage/RLS/member-access suites pass 36/0. No RLS files or snapshots changed.
9. Trial three-engine parity and source-lock proof pass 44/0, 685 assertions at 3973793c02. Last d249 change narrows facade interface typing only; not runtime-retested.
10. Trial no-undo passes 0/29 at d249. Native binding files remain unchanged against master.
11. Fresh trial addon built here in 4m22s. engineBuild matches independently computed source digest 513e1e39c433a63a344eca31f94a504c41e7203420b5da237649f332e6ccb5b9. Binary SHA256 84c385fadd47a4ae6776650f06a7832fc9c90c717a3fec31057d9422ec4cbbee. Identical bytes to historical build are a reproduced result, not a copied addon.
12. Own cut source +3,091/-42. Trial own +2,907/-257 against accepted stack 5eadbffd66a995c214195600703632a8bcda3c19. Inherited source +15,717/-823 against master. No relocation credit.

## Honest failed attempts
- First checksum command used the wrong current directory. Repeated inside the bundle: all checksums passed.
- Initial trial guard: 34/2 due missing runtime facade and 48 missing admission entries. Corrected, then 36/0.
- One parity launch ran after a merge conflict because a command lacked set -e: 0/10 import errors. No semantic tests ran. Resolved markers, then complete 44/0.
- Restored facade initially extended all BrainEngine keys: one TS2320 duplicate signature. Narrowed exported Pick to its 47 actual methods; final typecheck passes.
- Original and restored-facade early typechecks ran without fail-fast shell handling. Only final scoped typecheck exit=0 is the final claim.

## Safety and next step
- Scratch Postgres17 at 127.0.0.1:5499, en_US.utf8, was initialized here and stopped after tests. Its disposable data remains /var/tmp/part6-pg.
- isolated-run.py uses an explicit environment allowlist, isolated HOME, and only the disposable URL. No provider credentials or operator GBrain settings reach tests.
- An initial required brain recall refused a legacy local lock. No lock, config, database repair, or retry occurred.
- Do not claim READY: no single master-only cut head passes typecheck while four prerequisite APIs remain outside its ancestry.
- Do not widen guards, import part 5/5b into cut, open PR, run CI, start reviews, or run /ship.
- Ember must resolve readiness against the dependency trial versus waiting for prerequisite landing. 6b access_control remains next, with dispatch refusal intact.
- No external VMs created. 0 VMs left; disposable local Postgres is stopped.
https://github.com/garrytan/gbrain/tree/vorflux/part6a-on-part5-trial
