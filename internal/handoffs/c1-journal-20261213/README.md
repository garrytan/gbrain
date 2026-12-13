TL;DR: GUARD-FIX-2 is pushed at 61b3577c52be78e8e0a96ac09847b3b3ea077ae5. Stop after handing off; successor starts merge-only carry sync.

We learned that complete module-level statements make the SQL contract visible. You should preserve byte identity and the ordering-model-first sequence.

# GUARD-FIX-2 checkpoint
- Parent cd4fab5fca4da0f7cf371fc5a311e7023103f3df; one fast-forward commit61b3577c52be78e8e0a96ac09847b3b3ea077ae5; no force.
- Full153 standing + frozen error + all-variant regression =155 files,2145 pass,0fail,6skip,1todo; all exit0.
- bun run verify:112 checks (111 pool +1solo),111pass,0fail,0timeout,1skip. Only moved-skills has no destination.
- Targeted fact/persistence suites35/0,446 expectations; typecheck and regen26/26 pass.
- Complete module-level facts-purge table:8 single-fact variants remoteFloor×truthy(pageSlug)×newest,3 reachable unlinked variants floor×truthy(pageSlug). No per-call $n composition. All18 input combinations (including null/empty/truthy pageSlug) have independent accepted-byte SHA256 and ordered-bind pins.
- 46 SQL+parameter captures compare byte-identical against accepted a26293562f. SHA25606c4c4668ee9ad7f10276817d41953854fb3cb289395cca7bbca4b3b831f723e. Earlier authoring run caught unescaped backslashes, fixed before commit; final cmp0.
- Guard CONSTANT_ALLOWLIST adds only REFRESH_BARRIER_MAX_WAIT_EXPR_SQL: src/core/engine-sql/persistence-owner-scans.ts: constant config read of persistence.refresh_barrier_max_wait_ms with a digit-pattern check; no request values. No EXEMPT_FILES/rule change.
- Isolated mutant removes DESC from a complete table variant:independent pin test0/1. Dynamic guard green299files. Adapter files unchanged; no new epoch effect in GUARD-FIX-2.
- SECRETS pass early push, GUARDS pass; policy=origin/vorflux/c1-journal@cd4fab5fca4d:.gstack/pregate.json.

# Binding successor order
1. Merge-only carry sync to exact2cebffe0029abbf0a6074f3656a278584277c6c1 (resolved; origin/carry advanced further to520df231..., do NOT silently merge latest).
2. ORDER-MODEL test-first own commit. Independent reference state machine, controlled microsecond clock, deterministic tokens, manually released promises; SQL arms must pass, Rust pins existing effects.ts954 refusal. Ties,lease equality,late completions,rearm,capacity,scan wrap/fairness,crash/retry coverage; mutants constant[] recovery,ignored ties,double expired claim,lost late completion minimum.
3. LINKS-A bounded database-only links. No whole-worker gate removal. Two preclaim scans;real native recovery scan;gated-mirror exposure;four missing links adapters;positive resolver/endpoint/privacy;source-basename cache served or explicitly refused test. Byte parity3arms; adapters only change generated digests; no write-map/compare change without ruling.
4. CensusD: forget-prepare111 and journal1224 remember-supersede;then journal873,memory-proposals193,worktree-refresh1243,projection235.
Map slicesB-E are plan only; each starts DECISION. ManagedGit/physical recovery wait fresh-init. LINKS-A must close swallowed resumeGatedMirrors via native scan and make trueUpRequests catch rethrow engine capability refusal, serving true-up later.

# Constraints
Personal brain access DENIED: no CLI/MCP brain-first calls. No PR. https://github.com/garrytan/gbrain/pull/11589 frozen/untouched. No rebase,squash,force,no scanner exemptions. All later heads bun run verify fullygreen; only moved-skills skip. Scope approval exists in parent sessionc4b7c015-a748-406a-89a1-292a3dbc69b9, rulings through rotation1. Do not restart approved planning. Follow Garry rules /memory/knowledge/garry-tan/when-working-for-garry-tan.md.

# Rebuild on a new machine
- Clone repository/branches; /var/tmp paths in runners are old-machine paths, update them and ROOT before use.
- Bun1.4.5; bun install (node_modules in active worktree was symlink to original). Rust addon build:TMPDIR=/var/tmp bun run rust:build. Gate addon /var/tmp/addons/c1-link-status-final.node rebuild from source; no binary included.
- Postgres17+pgvector scratch cluster /var/tmp/pg/data,port55432,databasegbrain_test,userpostgres. Recreate disposable DB; DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test;GBRAIN_TEST_ALLOW_DATABASE_URL=1;GBRAIN_TEST_RUST_ARM=1;GBRAIN_TEST_RUST_ENGINE_ADDON=<absolute addon>.
- No personal brain DB or private corpus. No cloud VMs created. No services automatically available to new machine; gstack receipts/caches live under checkout .git/worktrees/* and $HOME/.gstack and must be re-created.
- Main checkout /code/garrytan/gbrain is superseded branch; active implementation /var/tmp/c1/push-rebuild. Never use arms.sh unmodified:it cd's original checkout.
- Detached baseline/mutant worktrees carry no unique commits. Their scratch test sources are not product changes; runner/evidence selected here. Do not apply leftover mutant patches.
- verify-master worktree tracks old locally known master31059ba; actual remote master advanced. Do not use that local ref as current master.
- Runner gate list includes original150 +new3 publication +new frozen error +new variants. Correct addon/path and include guards. Reserved Postgres test DB is disposable; avoid concurrent parity processes against same DB.
- Existing held boundaries: Rust background worker gate stops before SQL;38raw call map attached;empty no-mention batch final SQL committed vs Rustqueued is known loss, not fresh-init success.15unverified full link-effect fields remain in VALID-TIME checkpoint.

# Branch inventory
- vorflux/c1-journal:61b3577c52be78e8e0a96ac09847b3b3ea077ae5 (active,pushed).
- vorflux/c1-journal-replaced-local:ba3ed64086d59664ffccdc464263c601d5d89d17 (superseded,do not merge;preserved by non-force push after generator-only stale manifest refresh. Secrets warn,guards pass;see archival retry receipt).
- master:31059ba37177c502280c911d0b6c1e02bc70c593 (no unique local commits;remote master newer).
- vorflux/c1-journal-handoff-20261213:report branch based on61b3577;final SHA in chat report to avoid self-reference.

Next session must read reports/effect-worker-map.md and both checkpoint reports; evidence/outcomes.tsv and results.json carry machine-readable gate proof. Runner captures preserve exact SQL, no provider credentials.

https://github.com/garrytan/gbrain/commit/61b3577c52be78e8e0a96ac09847b3b3ea077ae5

Handoff scan first refused a census JSON field named key holding the executeRawDirect site label (not a credential). Renamed the report field to site_label without altering evidence text; no scanner exemption or secret rotation.
