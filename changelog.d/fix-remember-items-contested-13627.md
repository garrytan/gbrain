**Saving several facts at once now says when a correction is waiting for the owner or a secret was taken out.**

### Fixed
- `remember` with `items` answered only `inserted` for an item whose `replaces` names a fact the user confirmed. The old fact stays active until the owner decides, and a single `remember` says so with `contested`. Each item now carries `contested`, and also `held`, `gate` and `secrets_redacted`, whenever a single `remember` would (#13627).
- `gbrain remember` prints that the older fact stays until the owner decides, for one fact and for several. What is stored does not change. Contributed by @DaCal90.

<!-- behavior-change: remember_items_contested_13627 -->
