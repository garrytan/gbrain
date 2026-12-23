**Pages the nightly steps write keep the private mark of the page they were made from.**

<!-- behavior-change: dream_keeps_private_mark -->

### Fixed
- A reflection made from a conversation marked private is saved private too, whether the mark is `visibility: private` or one of its older spellings. That also holds for a transcript file that belongs to such a conversation. If the transcript has its own page, that page decides. Reflections from other conversations stay as open as they were, and the step no longer suggests private pages to them as links.
- Pattern pages are made from the reflections everyone who reads the source can read. If one of those is marked private while the step runs, the pattern is saved private.
- A nightly job that is picked up again after a stop finds the private page it already saved, instead of writing it a second time.
