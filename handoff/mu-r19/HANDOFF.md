# Round 19 handoff: multi-user Rust Unit B (`--as` read visibility to zero OPEN, round 5 findings)

Status: DRAFT, pushed early on a disk request (EMBER-mu-r19-disk-1). The rerun, served-set, cargo and census sections
are filled in when those runs finish.

## State
- Base `vorflux/mu-unitB` 060865e1b3. Head b2b0697c5e, pushed fast-forward from the linear branch `vorflux/mu-r19`
  (151 commits, 0 merges, no rebase, no force push, no PR).
- Not touched: `rust-engine/multiuser` and `vorflux/multiuser-trunk7-backup` (52cfac9222).
- No /autoplan, no /ship: internal fix round under the brief.

## Ratchet
- Scope: all of `src/` and `plugins/`. Baseline 516 rows, 749 reads, ceiling 749; ceiling-ops 184 (ops+verbs).
- Classes: WRITE-TRUST 195/294, TRANSPORT 254/379, COMMENT 67/76, OPEN 0.
- Scope-change commit S 3491526282 (alone); S+1 7fae1cfa5c names it. Sample: `sample15.md` (seed 20261219).
- Red test 953500bc51: 6/12 red, 18/0 green, 7/11 with the S script diff reversed.

## Files
- `inventory-r19.md`: counts, ratchet rules, de-duplicated round 5 findings, corrected row #283, Item 12, known gaps,
  needs_other_owner, was/now/why for all 208 old rows and 114 r18 open sites, and every row at head.
- `matrix.md`: item matrix (red -> fix commits, red/green/revert per arm).
- `scripts/`, `inv-tools/`: the runners and inventory tools.

## Pending at push time
- Base and head reruns (`scripts/rerun2.sh`), served env+config sets at b2b0697c5e (`scripts/served.sh`), cargo
  gbrain-store, census.
