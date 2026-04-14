# Bash Guidelines

## Background task output persistence

When running long commands (test suites, evals, builds) in the background, ALWAYS use `script -q` to force unbuffered PTY output. Ruby and Python block-buffer stdout when it's not a TTY — pipes and redirects (`> file 2>&1`, `| tee`) will eat the test summary line and make `grep "Finished"` fail even after the process exits.

```bash
# CORRECT — unbuffered, greppable output:
script -q tmp/last_rails_test.log bin/test-lane
script -q tmp/last_npm_test.log npm run test

# WRONG — output gets block-buffered, summary line lost:
bin/test-lane 2>&1 | tee tmp/last_rails_test.log    # ← NEVER DO THIS
bin/test-lane > tmp/last_rails_test.log 2>&1         # ← NEVER DO THIS
script -q tmp/last_rails_test.log bin/test-lane 2>&1 | tail -5  # ← NEVER DO THIS (piping script kills output)
```

- Store in `tmp/` (gitignored, survives session)
- Use `tmp/last_rails_test.log`, `tmp/last_npm_test.log`, `tmp/last_e2e_test.log`, `tmp/last_eval_test.log`
- When a background task completes but the task ID is no longer accessible, read the log file instead of re-running the suite
- NEVER say "that task is no longer accessible, let me re-run" — the log file has the results
- To check progress of a running background task, read the log file directly with `tail -5 tmp/last_rails_test.log` — do NOT pipe the original command through `tail`

## Avoid output buffering issues

- NEVER pipe `script` output — `script -q file cmd | tail`, `script -q file cmd | grep`, etc. are ALL wrong. The pipe re-buffers stdout, producing 0 bytes of captured output and making background tasks look hung (which gets them killed). `script` writes to the log file; read the log file separately.
- NEVER use `| tee`, `| tail`, `| head`, `| less`, `| more` with test commands — they cause block buffering
- NEVER use `> file 2>&1` with Ruby/Python commands — same problem
- ALWAYS use `script -q <logfile> <command>` with NO pipes for any command whose output you need to grep or monitor
- To check progress: read the log file directly (`tail -5 tmp/last_rails_test.log`)
- Use command-specific flags for limiting output (`git log -n 10` not `git log | head -10`)
