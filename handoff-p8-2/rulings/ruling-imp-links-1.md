EMBER-p8-imp-links-1 = A. Build lineGrammar, wanted, temporalBody on replaceDerivedLinks in part 8.
1. Donor first: vorflux/part8-backup-914f9cfd1b files store-members/link-refresh.ts, store-members/wanted-links.ts, engine-sql/wanted-links.ts, core/wanted-links.ts, core/wanted-links-store.ts. Donor commit 848ca507b7 (WIP) - do NOT cherry-pick whole. Check part8-master-cut-1..7 for a smaller commit, cherry-pick -x where code matches master TS. Hand-port rest naming 848ca507b7. Never merge backup.
2. Reuse part 8's relationship-refresh design; no second link-refresh path. Conflict -> one DECISION.
3. Test-first per option, red/green/revert-red on 3 engines.
4. Byte-identical links output: getLinks, backlinks, temporal getLinks; import-command 4/4 equal.
5. Own B1 line. If part 8 own increment > ~15K lines, DECISION before split.
Next checkpoint: part8-imp + 7b 9f7deeca95 + flagreg + fxe + store-boundary fix. Full verify after every merge. Report checkpoint SHA, contents, and whether replaceDerivedLinks options are in it.
