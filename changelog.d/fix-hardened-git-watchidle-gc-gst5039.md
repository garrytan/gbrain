**Prevent post-close idle timer leaks in hardened Git streams and fix held-chunk GC test flake.**

### Fixed
- `hardenedGitStream` no longer arms a five-second exited-stdout idle timer or resumes stdout when a held chunk resolves after the stream has already settled, preventing post-close retention of the stream closure.
- `test/hardened-git-held-chunk-gbra133.test.ts` now runs full garbage collection from a fresh `setTimeout(..., 0)` callback once async continuation frames have returned so JavaScriptCore conservative stack scanning cannot pin the last read, and adds a regression test asserting zero post-close idle timers and prompt scope release.
