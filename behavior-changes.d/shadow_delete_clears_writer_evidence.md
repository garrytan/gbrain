---
kind: fix
---
On a Postgres brain, gbrain engine shadow stop --delete now also deletes the writer evidence rows of every shadow on that database (engine_writer_observations, engine_writer_sessions, engine_writer_coverage_gaps) and leaves one evidence_deleted row. Any other shadow on that database then fails the swap check with evidence_deleted until it runs stop --delete and start to open a new evidence epoch. A plain stop deletes nothing. If the database cannot be reached, stop --delete warns writer_evidence_left and still completes.
