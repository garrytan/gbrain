**Commands wait for a busy `gbrain serve` instead of failing after two seconds (#12324, #12391), and `gbrain sync` works beside it.**

### Fixed
- On a local PGLite brain, `gbrain get`, `search`, `put`, `remember`, `sync` and the other commands a running server answers used to fail with "The local persistence owner is unavailable" when the server was in the middle of a long call. They now wait up to 60 seconds for it, or until their own `--timeout`. If the server still doesn't answer, a write says that it was not sent and changed nothing.
- A read that reaches its `--timeout` beside a running server now prints `gbrain <command> timed out.` and exits 124, as it does without one. It used to exit 1 and say that an acknowledgment was lost.
- `gbrain sync --source <id>` of a Git source no longer ends with `writer_coordinator_required` while a server is running. It imports the checkout as it is and says that it didn't pull, as it does without one (#12386).

<!-- behavior-change: busy_serve_waits_12324_12391 -->
