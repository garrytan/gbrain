**Delegated managed sync no longer stalls the server event loop on Git repository checks.**

### Fixed
- Run `syncGitAsync` through `execFileBounded` with process-tree cleanup and caller abort support, preserving the hardened Git arguments, environment scrubbing, 30-second timeout, and non-connection timeout error shape.
- Switch the proven delegated managed sync `rev-parse` reads (`managedGitTopLevel` in `resolveManagedSyncContext`, `pinPass`, `syncGitTopLevelAsync` in `sync-prepare` and `sync-pass-fold`, and `headOfSource`) off synchronous `execFileSync` so slow Git calls keep HTTP routes responsive, unwind cleanly as a resumable stop on `SIGTERM` or abort without leaking sync locks or child processes, and keep normal commit sync intact.
