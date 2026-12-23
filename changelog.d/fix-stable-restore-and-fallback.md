**The stable channel stops when its promotion record is out of date.**

### Fixed
- When `stable-record` and the stable tag disagree, the daily check stops and every forward promotion is refused. Restoring that branch from an outdated copy could otherwise let stable move twice in a day, or let it move to a release that was withdrawn or barred. The tag's message now carries a checksum of both lists, so losing only the latest edit is noticed too. A rollback still works, and it warns that withdrawals may be missing.
- The release guide now gives the exact steps to restore a deleted `stable-record` branch.
