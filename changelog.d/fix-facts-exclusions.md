---
important: security
---
**Automatic facts no longer come from conversations an exclusion keeps out, and `gbrain facts catch-up` makes facts that were skipped.**

<!-- behavior-change: facts_exclusions_13603 -->

### Fixed

- Fact extraction now leaves out conversations that match an exclusion. Before, their text went to the facts model even when they contained `medical` or `therapy`, which are excluded by default. This covers saved and compacted sessions, conversation pages, and meeting, Slack, email and iMessage pages, by their text, timeline, raw transcript file, slug or title. The exclusions are read again right before each call. (#13603)
- **A meeting with a medical company no longer gives automatic facts by default.** Notes with the same words still do. To turn a built-in word off, name it in `dream.synthesize.disabled_default_exclusions`. (#13603)
- A session counts as one conversation: an excluded word in any of its saved files keeps all of them out. They wait, unsent, and are read once the exclusions allow it. (#13603)
- A page whose `derived_from` or `source_slug` names an excluded conversation gives no automatic facts either. If a note doesn't say what it was made from, gbrain can't tell, and it's used as before. (#13603)
- If the exclusions can't be read, no text is sent for facts, and the page or session waits. (#13603)
- Sessions that waited while `facts.extraction_enabled` was `false` go through the exclusions once it's on again. While it's off, session files that haven't been read are no longer deleted, and afterwards each one gets the full waiting time again, counted from the first sweep that finds extraction on. On a machine where no sweep runs, they stay. (#13603)

### Added

- `gbrain facts catch-up` makes the facts of pages that were skipped because extraction was off, a conversation was excluded or a write had no authority. It shows the pages, the reasons and the highest cost first, and pays only with `--apply`, up to $1 unless `--max-usd` names another amount. The cost is for the model that will run, and names it. `--since <date>` also takes pages changed since then that have no record. Excluded conversations are always left out. (#13603)
- Each page skipped for one of these reasons now has a record of why. Before, a new page saved while extraction was off had none. (#13603)

Text you hand over yourself, for example with `extract_facts`, is still sent. Facts made earlier from excluded conversations stay until you remove them.

Contributed by @DaCal90.
