**On the Rust engine, a forgotten fact is forgotten in Git too when one of the pages with it is in a folder that Git doesn't get.**

### Fixed
- `gbrain forget` on the Rust engine kept the whole save on this machine when one page with the same words was in a folder that `gbrain.yml` lists under `storage.db_only`. Another brain on the same repository went on giving the fact as current. The other pages and the withdrawal go to Git now, and the page in that folder stays out of it.
- Words that are only on such a page still leave no trace in Git.
- In a source for one person (`private_to`), such a forget still stays on this machine as a whole.
- This doesn't send out what an earlier version kept on this machine.

Contributed by @DaCal90.
