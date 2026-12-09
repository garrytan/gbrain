# Trial-2 preparation: blocked on inherited prerequisite failures

Trial-2: aa99f5258061bab88807c2e932162e108c7a4233. It starts at d249e55ee0 and has one --no-ff merge of exact 2151f1d7d117642586cf5a2f54c7e72c395ee0c1, then one --no-ff merge of the local cut classification fix.
Remote cut remains 3ede5a19c4. Original trial remains d249e55ee0.
Local cut fix 2d1b7338a9 classifies 5 read-only calls and 15 currently unmapped writes. It preserves fail-closed invalidation, adds no new shadow feature, and loosens no tests. Cut fail-first 0/1; fixed write-map coverage 4/0, 202 assertions; reverted production source 0/1 again. No cut push until Ember reports the review pair.
Trial-2 seven registry files: 237/0, 1600 assertions. Whole store-boundary suite has one stale documentation-count assertion. Exact part5 head reproduces expected 685 pairs/8601 import sites mismatch; cut baseline passes. Owner part5; not changed here.
Trial-2 no-undo 2/29 dropped changes: prerequisite release merge removed changelog.d/ci-omit-native-locks-smoke-dynamic-ci.md and changelog.d/feat-flip-hot-memory-ranking-recency-head.md. No waiver and no restoration guessed.
Trial-2 typecheck passes before classification-only change. Three-engine parity/source locks pass 44/0, 685 assertions at aa99. Fresh addon engineBuild matches source, saved locally in /code/.plans/part6/trial2-addon-identity.json.
Full local test.yml suite NOT started: step2 is not green due inherited boundary-doc failure. No CI dispatch, PR, comment, rebase, force push, amend, stash, or master merge.
Initial registry run 470/6: one classification error, one boundary-doc failure, four hooks failed because scratch Postgres was stopped. Started only disposable PG17 then reran seven files successfully. No production DB/config/lock touched. Scratch Postgres now stopped; 0 VMs left.
Draft title: Rust supports typed diagnostics and source maintenance
PR-BODY-DRAFT.md is prepared but not publishable until remaining gates and reviews finish.
https://github.com/garrytan/gbrain/tree/aa99f5258061bab88807c2e932162e108c7a4233
