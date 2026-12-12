# Part 8 evidence 11: round 10 CHECKPOINT logs at 829c63a036

Head: vorflux/part8-stubfix2 829c63a036 (linear on 83b5cbb9da, 0 merges). This commit only adds this folder.

| Item | Logs |
|---|---|
| D1 deleteProbePageFacts proofs, IN-list shape (38d1a8da79) | logs/d1-mut/, logs/d1-ppf-green.log |
| D1 proofs, ANY shape (8fabe63668): green, M1 race, M2 literal and semantic, revert-red, d1extra, PCE alone | logs/d1b-mut/ |
| D1 guards and gates at 8fabe63668 | logs/d1b-gates/, logs/d1b/ (gates.sh tag d1b), logs/d1-guards2/ |
| canonical-writers rows, TEMPORAL_FIELDS pin, private-reads red/green/red, box ledger master+head | logs/d1c/ |
| private-reads triage (master 6d413dd17d, 83b5cbb9da, head; fresh addons) | logs/private-reads/ |
| D2-D4 red/green/revert | logs/d-rr/, logs/revred2/, logs/red/, logs/base-red/ |
| Earlier mutation proofs | logs/icr-mut.log, logs/iel-mut.log, logs/pjs-mut.log |
| Finish line round 11 (box ledger, pt34, gates, census at 38d1a8da79) | logs/fin11.summary, logs/box11-*.log, logs/final11-*.log, logs/gates11/, logs/census11.log |
| Census at final head 829c63a036 | logs/census12.log |
| 32-file parity list at 829c63a036 (pt34 minus PCE and box ledger), fresh DB gbrain_test_p8_fin12, addon p8-d1b | logs/final12-pt32.log, logs/final12-pt32.perfile.txt |
| Store boundary edges (base, head before the no_nul_pg fix) | logs/edges-base.tsv, logs/edges-head.tsv |

All Postgres runs use pgvector/pgvector:pg16@sha256:484e8380 (glibc 2.36).
