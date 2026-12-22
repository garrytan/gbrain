**The stable channel stops when its promotion record is out of date.**

### Fixed
- When `stable-record` and the stable tag name different promotions, the daily check stops and every forward promotion is refused. Restoring that branch from an outdated copy could otherwise let stable move twice in a day or forget a withdrawn release. A rollback still works, and it warns that withdrawals may be missing.
- The release guide now gives the exact steps to restore a deleted `stable-record` branch, and says to compare the withdrawn and barred releases afterwards. The daily check cannot notice when only the latest of those edits is lost.
