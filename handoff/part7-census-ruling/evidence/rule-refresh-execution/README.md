# Stable-head SQL-pin census handoff

Run completed against the five exact heads in `results.json`, using the original 39 suite paths plus Rule 1 metadata, recall, J, and K pins when present. `purge-plan-sql-pin` is already part of the original union and supplies the Rule 1 O audit on cut 7.3.

- `run-sqlpin-rule-refresh.py`: execution script (one Bun process per suite, 60s test timeout, 300s outer cap).
- `sqlpin-39-suites.txt`: original union input.
- `results.json`: raw per-ref/per-suite pass/fail/error/ABSENT output.
- `matrix.tsv`: flattened case-count result matrix.
- `logs/`: all 181 per-suite logs.
- `render_sqlpin_rule_refresh.py`: artifact renderer used for the final Markdown/JSON.
- `SHA256SUMS`: integrity hashes for the key inputs/scripts.

The original master baseline at 72d115ef232ad86ee825659ed41d651aaa8a0645 was intentionally reused, not rerun. No source, golden, or helper changes were made by this census refresh.
