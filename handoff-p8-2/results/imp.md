# imp result (handoff, ruling H)

Branch vorflux/part8-imp, pushed head 3336cb8b45 (plain push; ls-remote matches). check-master-preserved: PASS 0/12.

## Commits (red / green / revert-red)
- b36a0654fd RED  import proofs (import-command, import-members, import-writes)      I1-red.log
- 6c20f712be GREEN six adapters (cherry-pick -x 2971fffe58, TS adapters only)         I1-green.log
  revert-red for the six adapters: DONE, I1-revert-red.log (import-writes 2 equal/6 refused, import-members 4/4; 2 tally pins fail), files restored
- 27705f1d6d RED  link page metadata reads (cli-reads-import.test.ts)                  I2-red.log
- 4d1ccc03df GREEN listLinkPageMetadata/ForSlugs + 3 raw-SQL call sites + member-access  I2-green.log, I2-revert-red.log (base addon: 3 fail)
- 3336cb8b45 Regenerate generated files (postmerge.sh)

## Rust-arm tallies (addon /var/tmp/p8/addon-imp-i2.node)
import-writes 8 equal/0 refused; import-members 8/0; cli-reads-import 10 equal/10 refused (trust-row members, dropped-99 a1); import-command 1 equal/3 REFUSED.
Tally pins: import-command {4,0,0} (red until links options land), import-members/writes {8,0,0}, cli-reads-import {10,10,0}.

## Not done / failing
- import-command 3 refusals: replaceDerivedLinks options lineGrammar, wanted, temporalBody (ruling EMBER-p8-imp-links-1 = A). NO code started; no uncommitted work.
- postmerge guards: 1 fail = check-store-boundaries "review 14" (the store-boundary fix the owner already named). typecheck inside postmerge was still running when handed off; standalone typecheck passed at 4d1ccc03df and the regen commit only touches generated files.
- engine-surface-coverage: listCatalogRelations/readCatalogSchemaVersion red, pre-existing (also at 6c20f712be).
- Not run: clippy (Rust change is one struct/fn in cli_reads/import.rs; cargo fmt --check clean). Shadow evidence/driver guard rows: write-map.ts already has rows for the six members; no new rows added.
- mf6 NOT started.
- Cargo target dir /var/tmp/p8/targets/imp not emptied.
- Mistake: one earlier broad `pkill -f "bun test"` that may have killed other agents' runs.

## Sizes (source lines)
Import slice: ~70 own, ~90 carried (2971fffe58 adapters). Links options: 0 so far. mf6: 0.

## Next step
Links options, test-first per option on 3 engines: read /var/tmp/p8/ruling-imp-links-1.md. Donor: origin/vorflux/part8-backup-914f9cfd1b store-members/link-queries.ts (prepareDerived, finishDerived, atomically), store-members/link-refresh.ts, wanted-links.ts; check part8-master-cut-1..7 for a smaller commit first. Reuse part 8's in-write relationship refresh (rust/docs/store/link_temporal.md); on conflict write lettered options. Then re-run import-command on Rust (must be 4/4), then clippy, postmerge, push. Then mf6.
Dropped-members table: /var/tmp/p8/results/imp-dropped-members.md (44 a1 / 35 a2 / 1 b / 19 c; readSourceState carried on part8-flagreg).
