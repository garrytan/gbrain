## EMBER-p8-11489 (received 2026-12-12 ~17:05 UTC)
Order: after stub CHECKPOINT and 11466 owner port. Applies at master merge (waits for 7b relay carrying EMBER-7b-port-11466-conv). Master now 618c4a5766.
- embed-consent.ts: chunks + chunkless statements return COUNT(*) AS n. Add n to members; PGLite/Postgres SQL byte-identical to master; Rust returns same n. Test-first 3 engines red/green/revert-red; own B1 line.
- held-embedding.ts: take master (heldApprovalUsd drops embedWouldSpend for embeddingsDisabled+isAvailable; adds effectiveEmbeddingRatePerMTok).
- embed.ts: take consent-plan + --no-images change.
- Same merge carries 82ce78ae2b (get-page-projection quotedPageMeta), 81632caf90 (owner.ts port 11466), 7b conversation-publication port (EMBER-c1-017).
- After merge: regen raw-SQL, page-body, silent-read baselines + bundle with generators (rows only shrink, no hand edits); full verify; B1 own/carried/inherited lines.
## Stub CHECKPOINT sent 2026-12-12 ~17:58 UTC (msg 11215787)
head part8-stubfix 83b5cbb9da, evidence-10 bd06a8a9d2. part8/part8-links untouched (d99c4150b9).
DECISION asked: A fix 26 part-8 reds now (rec), B queue after 11466, C 9 7b-inherited to 7b owner.
Lists: /var/tmp/p8/logs/stubfix/p8-own-red-final.txt, sweep-7b/red-7b.txt. wt-7b + wt-master + wt-ev10 kept.
