**A write-comparison test that failed at random no longer races its own next write, and the standing-rules guide says who should switch on the session-start rules section.**

### Fixed
- The write-comparison test for `remove_link` through the operation layer failed at random (one `add_link` sample read as moved). Each sampled write reads its result back after the call returns, and any later page or link write from the same process before that read-back rightly marks the sample moved, because the write counter cannot tell another edge from the write's own. The test sent its next `add_link` without waiting, so on a slow runner that next write landed first. Each call now waits for its own sample before the next one, and the assertions are unchanged; a forced delay on the first read-back fails the old test on PGLite and Postgres and passes the new one.

### Docs
- `docs/guides/standing-rules.md` explains why the session-start standing-rules section stays off by default (in Claude Code and Codex it helped only with ways-of-working rules; rules about roles and values were already followed without it) and says to switch it on with `gbrain config set rules.session_start on` when most of your rules are ways of working.
- company-brainify's history purge (`HISTORY-PURGE.md`) puts the commit-push retry note beside the `gbrain git commit-push` command it is about.
