---
bump: patch
important: regression
---

**Two different facts no longer merge into one because they sound alike, in English or any other language.**
<!-- behavior-change: facts_merge_same_wording_13216 -->

### Fixed
- Saving a page and the nightly `gbrain dream` consolidate step no longer merge facts that only sound alike. Both now merge two facts only when their text is identical. The one exception is a fact with a recorded metric in consolidate, such as monthly revenue, which works as before. Before, both merged facts whose embeddings were close, so "takes her pill before breakfast" and "takes her pill after breakfast" became one fact and the other was lost. The same happened when two people swapped places, or when one word such as "only" was added. A page save also dropped "The temperature is -5 degrees" when "The temperature is 5 degrees" was saved, because its lookup ignores case and most punctuation. (#13216)
- The same rule covers every language. The older check read only English words, so French, German, Spanish, Japanese, Finnish and Vietnamese facts were merged even more often. (#13167)
- `gbrain repair generations --kind consolidation --mode restore` now also works on a managed brain. Its preview listed the merged facts there, and the apply then refused them. A fact in the page's Facts table also gets its row reopened.
- Forgetting a fact no longer silently ends another one that differs only in capitals or punctuation, such as "is -5 degrees" beside "is 5 degrees" or "5%" beside "5". `gbrain forget` and the `forget` tool now stop, change nothing and name the other fact by its id, even when a newer fact had already closed it. After you agree to end both, run it again with the new `--also` option and those ids, for example `gbrain forget 40 --also 41`; the tools take the same ids in `also`. A remote agent can't use that to end a fact you confirmed. The previews of `gbrain forget --purge` and `gbrain repair duplicate-facts` name such facts before you confirm. (#13216)
- `gbrain remember` now saves a fact that differs from a saved one only in a minus sign, `<`, `>`, `$`, `%` or the mark between two numbers. Before, saving "margin was 12%" after "margin was -12%" answered "already knew this" and stored nothing. `gbrain recall` and search now list both facts, where they showed only the newer one. The same holds for the plus or minus of a rating or blood group ("BBB-" beside "BBB"), a loss in parentheses ("(12%)") and feet beside inches. Facts that gbrain reads by itself from pages, meetings, chats and emails are kept the same way, and saving one for a company or person no longer ends its opposite that was saved without a name. Capitals, quotes, commas and periods still make no difference. (#13216)
- Two promises that gbrain reads in your email no longer replace each other because they sound alike. "Pay Acme the invoice for April" ended "Pay Acme the invoice for March". Only a promise with the same text is now saved once. When a longer email thread is read again and the same sentence comes out in other words, the new wording replaces the old one if it keeps all of its words. Otherwise both stay, and the old one stays open after you close the promise until you forget it. (#13216)
- `gbrain delete <slug> --purge` now stops and changes nothing when it would also remove a fact on another page that differs only in such a sign. It names that fact. This and `gbrain forget` also stop for a fact on a deleted page that you can still restore. (#13216)
- When the consolidate step or a restore changes one fact's end date in a page's Facts table, the other rows of that table stay exactly as they were. Consolidate also leaves a group alone when one of its facts was edited while it ran. (#13216)
- `gbrain facts relink` no longer ends a fact as the duplicate of one that differs in capitals or punctuation. (#13216)

### Changed
- Some duplicates will now stay. When two facts say the same thing in different words, gbrain keeps both, because no simple rule can tell a rewording from a different fact. In our made-up comparison set the older check merged most rewordings, and the new rule merges none. `dedup_vetoed` counts the pairs that were kept. `gbrain config set facts.dedup_veto off` brings the old merging back, with its losses.
- The consolidate step no longer ends an older fact when a newer one says something close to it. "Prefers remote work" now stays beside a later "Prefers office work", as "Lives in Oslo" already did beside "Lives in Bergen". Facts with a recorded metric, such as monthly revenue, still end when the value changes.
- `gbrain recall` prints how old each fact is, since an old and a new version of a fact can now both be listed.
- `gbrain remember` still replaces an older fact of the same kind as before, except one that differs only in such a sign.
- A change you make yourself still ends the old fact, whether you use `correct`, `remember` with `replaces`, or edit the row in the page's Facts table. That now also works when only a sign or a mark such as `%` changes, where `remember` with `replaces` used to answer "already knew this" and keep the old fact.

### Known limit
- Forgetting and purging still can't tell "margin was -12%" from "margin was 12%". Forgetting one now stops and names the other. To keep the other, first save it in words, such as "margin was plus 12 percent" or "margin was minus 12 percent", with `remember` and `replaces`. After "margin was -12%" is forgotten, "margin was 12%" is still treated as forgotten too: `remember` refuses it, and a page that says it doesn't bring it back. Earlier versions did the same. When you save a number that can go below zero, writing "minus 12 percent" avoids this.
- `gbrain remember` still replaces an older fact of the same kind that is very close to the new one, such as "Pay Acme the invoice for March" when you save the one for April. The older fact stays in the history. Facts gbrain reads by itself never do this.
- These four also happen in earlier versions, and a later release fixes them:
  - A forgotten fact with `<br>` in its text is active again after the next edit of its page, as a copy with a line break. `gbrain recall` shows the copy; forgetting that one too ends it for good. (#13047)
  - A fact that starts and ends with `~~` is lost when the brain is rebuilt from its files, because the file shows it as struck out. (#13047)
  - `remember` with `replaces` overwrites the old fact's note in the page's Facts table.
  - The reason you give to `gbrain forget` is gone after the next edit of the page.

### To restore facts that were merged
- Run `gbrain repair generations --kind consolidation --mode restore --since 30d`. It writes nothing. It lists the groups that the consolidate step merged and prints the command that restores them. Read the list first, because it also holds merges that were right. Add `--key` to restore one group. Apply it once: a second preview lists the restored groups again, and applying that one undoes the restore. A group with a fact you have since forgotten, corrected, purged or made private is not restored, also when only a copy of that fact on another page was purged; the list marks each of these as refused.
- Merges made before 0.60.402.0 were not recorded, so they cannot be restored.
- A fact that a page save dropped as a duplicate was never stored, so no command can bring it back. Its text is still in the page, and the next edit of that page reads it again.
