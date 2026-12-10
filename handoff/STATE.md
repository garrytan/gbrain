# PR 11321 handoff 5 (brief EMBER-11321-r4-successor; Ember rulings r4-conflict and capy-cut)

PR: https://github.com/garrytan/gbrain/pull/11321, branch vorflux/master-privacy-writes.
PR head: 749c5d223139ac6ce35d85a7cd7fc3980e48188e (fast-forward pushes only).

## Done this rotation
- cfe53144ac: plain --no-ff merge of master 8411d32f02 (#11398, #11410). Reason: master changed the generated
  OpenClaw plugin bundle, GitHub showed the PR CONFLICTING and PR CI did not run. index.js resolved only by
  `bun run build:openclaw-plugin` (no hand edits, no markers). `git show --cc` lists only index.js; the PR-side
  diff against the new master is unchanged except the regenerated bundle's minifier names (Ye->Ke). Typecheck,
  plugin-slim + ship-policy-stamp + postgres-unit-arms tests (34 pass), regen-all, module-size, m1 7/14,
  carbon-fixbatch 30/60, segmented-and-caps 11/22: all green. CI on cfe53144ac: 48 success, 43 skipped,
  1 cancelled (Format, clippy, unit tests, cargo-deny — superseded by the next push), 0 failures.
- 749c5d2231: Capy LOW 01M9GRFTXHMGEBDG5W41CXDD4N (segmented-citation-lines.ts cut line). The streamed head is
  judged as the whole-body grammar judges the line: blank dropped tail = head alone; fail-closed only for a pipe
  bullet cut before its delimiter or a head that may still become a pipe bullet (OPEN_PIPE_HEAD_RE/_CN on
  oracleText). Tests in test/hidden-citation-review-m1.test.ts (3 new, "finding 1, Capy cut"): grammar-parity
  table (12 cases), receipts inline vs segmented (owner and member), cut hidden pipe bullet stays hidden.
  Red on cfe53144ac (2 fail pglite / 4 pg; test c passes as guard), green 10/20, revert red, mutation of the
  fail-closed branches reds the parity and stays-hidden tests. Gates: typecheck, module-size, function-size,
  engine-raw-sql-ratchet, engine-dynamic-import, regen-all, jsonb, getpage-scoped all 0; plugin rebuild no change.
  Suites green both engines: segmented-and-caps, carbon-fixbatch, edit-hidden-citations, links-and-floors,
  edit-page, write-authority-revocation.

## Finding -> SHA map
- m1 finding 1 -> 1efb21b168; Capy cut 01M9GRFTXHMGEBDG5W41CXDD4N (finding 1 follow-up) -> 749c5d2231
- m1 finding 2 -> 9ecfbe4118
- m1 finding 3 -> ruled GZT option A, pinned by fc18cfd6b9 (oracle-limits test)
- m1 finding 4 -> 21807891ab (+ step 5 test 6e561ca516)
- m1 finding 5 -> a11ef0b957
- earlier: carbon r7 8a4052eba9; r8 MUST 1 c2152556fd; full-CI four 4297e09942; Capy GZS/GZV fc18cfd6b9;
  verify (a)-(d) f79069348c; carbon r11 daa3ef47c9; master merges cbcda64a8c, de3a6013ae, cfe53144ac

## Open items
- Step 6 local full set (bun run verify etc.), step 7 CI green on the exact final head (749c5d2231 running),
  step 8 /ship (restore m1 from handoff-3/4, gstack >= 5b55109a3e5a, outside voice), step 9 PATCH Agent notes,
  step 10 READY with merge SHA cfe53144ac and its reason.
- Noted, not fixed (pre-existing, master grammar): TIMELINE_LINE_RE `(.+?)\s*$` is quadratic over a long
  interior whitespace run (8K 27 ms, 16K 107 ms, 32K 427 ms); a 70K run pushes edit_page past the synchronous
  prepare budget (write_pending). The Capy-cut tests use bracketed padding to stay clear of it.

## Rebuild
- Main checkout /code/garrytan/gbrain; Docker pr2-pg16 on 127.0.0.1:5550 (password x, DB gbrain_test).
- handoff/scratch/run.sh <dir> <label> <testfile> [args]: logs to /var/tmp/w11321/logs/<label>-{pglite,pg}.txt.
- handoff/logs: tails (20 KB each) of this rotation's logs.
