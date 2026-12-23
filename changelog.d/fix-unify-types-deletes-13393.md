---
important: data-loss
---
**`gbrain jobs submit unify-types` deletes a page only after the link or alias that replaces it is stored, and never touches a page of the same name in another source (#13393).**

### Fixed
- A page that only records a relationship is deleted once its link has been read back from the database, in the same transaction. When one of its two pages does not exist, or is itself being replaced by this upgrade, the page now stays, is not counted as converted, and is named in the warnings of the preview and of the run. Before, it was deleted without a link and counted as converted.
- A redirect page is deleted only when its old name leads to the page it names. One whose name already redirects somewhere else now stays and is named.
- Without a source, each page is replaced within its own source. Before, links were only written in the `default` source, a page of the same name in every other source was deleted too, and redirect pages outside `default` were skipped.
- `source_id` limits the job to one source, as the guide says. It used to be ignored, so every source was migrated. A setting the job does not know, or a source that does not exist, now stops it before any change.
- A page also stays, and is named, when a link added with `gbrain link` or another redirect depends on it, when its note could not be kept on the link or the redirect, or when its text is stored in parts because of its size. Before, the purge removed those too.
- When a page starts with a Markdown link, that link is the one used. A `[[wikilink]]` further down used to win. Web addresses, images, comments and escaped brackets are skipped. A page whose first link is not complete, or is written another way, such as `[text][1]`, stays and is named.
- `gbrain jobs submit unify-types` now keeps pages that not everyone may read. The job's result only says how many there are, and gives the `gbrain list` command that shows them.
- `gbrain jobs submit unify-types` queues the job as `unify-types-checked`, so a worker that still runs an older version cannot pick it up.
- A schema pack that retypes pages into, or out of, a type whose pages it also turns into links or aliases is refused before any change, because the preview could not show which pages would go.
- The preview names the same pages and counts as the run, and a rule that stops at its per-run limit says so.
- The guide gives the restore command that works for a deleted page, `gbrain restore <slug> --source-id <source> --force`.

Reported by @DaCal90, whose cases are part of the tests.
