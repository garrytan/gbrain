---
bump: patch
important: data-loss
---

**Forgetting or purging "margin was -12%" no longer takes "margin was 12%" with it.**
<!-- behavior-change: forget_keeps_other_sign_v361 -->

### Fixed
- `gbrain forget`, the `forget` tool and `gbrain forget --purge` now tell two facts apart that differ only in a minus sign, `<`, `>`, `$` or `%` at a number. The other fact stays saved, also in the page's Facts table, and `remember` accepts it afterwards. Before, forgetting one ended the other or made gbrain refuse it for good. (#13216)
- Everything you forgot or purged before this version stays forgotten. gbrain did not record then whether you meant "-12%" or "12%", so it keeps blocking both. If you want one of them back, save it in other words, such as "margin was plus 12 percent".
- Capitals, quotes, brackets, commas and hyphens still make no difference to a forget: forgetting "the code is 1234" also covers `the code is "1234"`. If nobody can tell whether a minus is meant ("was-12", "Q3 - 12%", "($12 million)"), the forgotten fact stays forgotten either way.
- When another saved fact would go too, `gbrain forget` stops and names it, and so does `gbrain delete <slug> --purge` when that fact may mean something else ("BBB-" beside "BBB"). `gbrain forget --purge` names it in its preview.

### Known limits
- If several gbrain servers share one database, upgrade all of them. Until then an older one still treats both signs as one fact: what it forgets or purges counts for both. After "margin was -12%" was forgotten or purged, an older one fails and changes nothing when it should forget "margin was 12%" or save a page where the row of that fact would be lost or changed. When it renames or merges a person or company, what was forgotten there counts for both signs afterwards, so a saved "margin was 12%" there is forgotten too.
- A claim longer than 4,000 characters, and every claim in a database that isn't UTF-8, is still forgotten without regard to its signs.
- An amount in LaTeX math, such as "$12\\%$", counts as different from "12%". If you forget one, forget the other too.
- The Rust engine's shadow copy (off by default) still ignores signs when it compares forgotten facts.
- If you copy the database with Postgres logical replication, upgrade the replica's schema first. On Postgres 16 the replica still stops when a person or company with forgotten facts is renamed or merged, or a source with forgotten facts is removed. On Postgres 18 those actions fail on the main database, and nothing is changed, until you set `publish_generated_columns = stored` on the publication. Streaming replicas and backups work as before.
