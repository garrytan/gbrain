**Release stdin and stream listeners when hardened Git streams settle.**

### Fixed
- `hardenedGitStream` now clears its `stdin` reference as soon as it hands input to `feedStdin`, uses a module-level error handler and synchronous fast path for string and `Buffer` inputs, aborts iterable backpressure waits, destroys `child.stdin`, and detaches child and stdout listeners on settle so a transiently pinned subprocess or stream cannot retain caller payloads.
- `test/hardened-git-held-chunk-gbra133.test.ts` and `test/sync-tree-reuse-gbra133.test.ts` now retry `collected()` briefly (up to 200 ms, well below the five-second idle timer and ten-minute reuse expiry) so transient JavaScriptCore background `JITWorkList` compilations under shard load do not flake WeakRef assertions, and `test/hardened-git-held-chunk-gbra133.test.ts` adds a deterministic regression test proving `stdin` release and listener detachment while `ChildProcess` remains reachable.
