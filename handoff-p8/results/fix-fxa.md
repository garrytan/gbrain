# fix-fxa (Astra 6.3 part 8)

Pushed head: 7f74a344b0cc38aac5203de3be126bd789b6523a on vorflux/part8-fxa (base 2ec10be9e7). check-master-preserved exit 0. typecheck 0, cargo fmt --check 0, clippy -D warnings 0.

| ID | red SHA | green SHA | red log | green log | revert-red log | notes |
|---|---|---|---|---|---|---|
| P8-G1-1 | c92cbe7ba2 | 7f74a344b0 | /var/tmp/p8/logs/astra/P8-G1-1_2-red.log | /var/tmp/p8/logs/astra/P8-G1-1_2-green-{1,2,3}.log (8 pass x3) | /var/tmp/p8/logs/astra/P8-G1-1_2-revert-red.log (base addon, 2 fail), diff P8-G1-1_2-revert.diff | Also removed unserved markNeedsRederive from the case's method list |
| P8-G1-2 | c92cbe7ba2 | 7f74a344b0 | same | same | same | Cross-engine value is now the page set; each engine still checks its own order against the output-column oracle (PGLite/Postgres order flipped when writes crossed a second boundary) |
| P8-G5-11 | 2c138af72a | 9b645cd752 | /var/tmp/p8/logs/astra/P8-G5-11_12_13_18-red.log, ...-rust-red.log | /var/tmp/p8/logs/astra/P8-G5-11_12_13_18_22-green.log, ...-rust-green.log | /var/tmp/p8/logs/astra/P8-G5-11_12_13_18-revert.diff; revert-red evidence is the red logs (same tests on unfixed source) | no separate cargo rerun of the reverted source |
| P8-G5-12 | 2c138af72a | 9b645cd752 | same | same | same | stored_bytes is a number on PGLite, BigInt on Postgres; test normalises with Number() |
| P8-G5-13 | 2c138af72a | 9b645cd752 | same | same | same | |
| P8-G5-18 | 2c138af72a | 9b645cd752 | same | same | same | |
| P8-G5-22 | 535535bb13 | 535535bb13 | /var/tmp/p8/logs/astra/P8-G5-22-red.log | /var/tmp/p8/logs/astra/P8-G5-11_12_13_18_22-green.log | /var/tmp/p8/logs/astra/P8-G5-22-revert-red.log | test-oracle finding, red and green are one commit |
| P8-G5-47 | 490269a45d | 490269a45d | /var/tmp/p8/logs/astra/P8-G5-47-red.log, P8-G5-47-red-locale.log | /var/tmp/p8/logs/astra/P8-G5-11_12_13_18_22-green.log | /var/tmp/p8/logs/astra/P8-G5-47-revert-red.log | test-oracle finding; defect in P8-G5-47-defect.diff |

Stopped on: none (all current items done). Not started: none beyond the above. Uncommitted non-green work: none.
Caveat: cargo fmt was applied to the G5 test files after the cargo green run (whitespace only); cargo green log predates it.
