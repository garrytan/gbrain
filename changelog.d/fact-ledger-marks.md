---
bump: patch
important: data-loss
---

**Forgetting or purging "margin was -12%" no longer takes "margin was 12%" with it.**
<!-- behavior-change: forget_keeps_other_sign_v361 -->

### Fixed
- `gbrain forget`, the `forget` tool and `gbrain forget --purge` now tell two facts apart that differ only in a minus sign, `<`, `>`, `$`, `%` or the mark between two numbers. The other fact stays saved, also in the page's Facts table, and `remember` accepts it afterwards. Before, forgetting one ended the other or made gbrain refuse it for good. `gbrain delete <slug> --purge` works the same way and no longer stops with `purge_similar`. (#13216)
- Everything you forgot or purged before this version stays forgotten. gbrain did not record then whether you meant "-12%" or "12%", so it keeps blocking both. If you want one of them back, save it in other words, such as "margin was plus 12 percent".
- Capitals, quotes, commas and periods still make no difference to a forget. When another fact differs only there, `gbrain forget` stops and names it, as before.

### Known limits
- If several gbrain servers share one database, upgrade all of them. Until then an older one still treats both signs as one fact: what it forgets or purges counts for both. If you use it to forget "margin was 12%" after "margin was -12%" was forgotten, it fails with `storage_error` and changes nothing. When it renames or merges a person or company, what was forgotten there counts for both signs afterwards.
- The Rust engine's shadow copy (off by default) still ignores signs when it compares forgotten facts.
