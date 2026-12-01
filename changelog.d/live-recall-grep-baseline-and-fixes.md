### Live recall grep+read baseline, scorecard redactor fixes, and judge-check reopen fix

- [docs/benchmarks/2026-12-01-live-recall-grep-baseline.md](docs/benchmarks/2026-12-01-live-recall-grep-baseline.md)
  and [docs/benchmarks/2026-12-01-live-recall-grep-baseline/](docs/benchmarks/2026-12-01-live-recall-grep-baseline/)
  publish the audited `grep`+`read` baseline over remote-accessible pages of Garry Tan's own brain on
  `gbrain v0.60.791.0` (98 kept paraphrase tasks: 73.5% correct / 60.2% grounded for `claude-opus-5-5` and 52.0% /
  36.7% for `particle-1`, with redacted public scorecards and cross-date comparison to November 9 Arm B).
- [eval/runner/live-recall/redact-scorecard.ts](eval/runner/live-recall/redact-scorecard.ts) and
  [eval/runner/live-recall/task-scorecard.ts](eval/runner/live-recall/task-scorecard.ts) strip private export
  file counts, byte sizes and hashes from public scorecards while keeping `export_deleted`, replace the static audit
  label with `Owner audit:`, and render the actual evaluated second-judge arms instead of a hardcoded list.
- [eval/runner/live-recall/tasks.ts](eval/runner/live-recall/tasks.ts) reuses the opened brain and active grep export
  directory across `runJudgeCheck` label-floor extension steps so auto-extension no longer aborts with
  `LR_NO_DATABASE_URL` after `openPostgresBrain` clears the database URL variable, covered by keyless tests in
  [test/eval/live-recall-tasks.test.ts](test/eval/live-recall-tasks.test.ts) and
  [test/eval/live-recall-grep.test.ts](test/eval/live-recall-grep.test.ts).
- [README.md](README.md) and [docs/README.md](docs/README.md) link both the live-recall `grep`+`read` baseline and
  the [cost-and-speed frontier re-judge](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) (#710), and
  [CLAUDE.md](CLAUDE.md) updates the `run-systems` judge-default note.
