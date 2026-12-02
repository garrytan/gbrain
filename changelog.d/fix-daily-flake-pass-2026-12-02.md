**Linux child-process termination, streaming body-scan memory checks, and upgrade-matrix cell teardown now handle exit races and handle cleanup deterministically.**

### Fixed
- Treated Linux `X` and `x` dead-task states in `/proc/<pid>/stat` as exited alongside `Z` zombies in `src/core/bounded-child-exec.ts` and process-tree tests so a descendant mid-reap during `release_task()` is no longer misread as still alive.
- Warmed up `BodyScanner` and settled JavaScriptCore's post-GC baseline in `test/large-pages/body-scan-memory.test.ts` before sampling live heap deltas so prior PGLite test garbage no longer causes false spikes above the 4 MiB cap.
- Tracked and destroyed active CONNECT proxy and upstream sockets on `startGithubFixture.stop()`, cleared and unref'd exit timers and stream readers in `StdioMcp.close()`, terminated descendant processes on cell teardown, and flushed stdout before explicit exit in `scripts/upgrade-matrix.ts` so passing upgrade-matrix cells no longer hang until job timeout.
