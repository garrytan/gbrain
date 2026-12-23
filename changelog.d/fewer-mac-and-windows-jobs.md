**Full test runs start far fewer macOS and Windows jobs, which were the longest waits before a merge.**

### For contributors
- The macOS typecheck runs nightly, on release pull requests and on the exact release commit. A release isn't published until it passes there. The `macos-validation` label still runs it on any pull request.
- A merge train starts macOS jobs only when the pull requests it adds change a file they cover, not when a pull request in front of it does. A landing whose tested run needed no macOS job starts none on `master` either.
- The Windows console and ACL probes run as steps of the Windows native cells instead of in four jobs of their own. The console probe runs nightly. The ACL probe and `win32-arm64` run when the change can affect locks, backups or the platform, on every release and nightly.
- The export surface test takes less than half the time, with the same expected output.
