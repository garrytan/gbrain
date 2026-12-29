**`gbrain pages move` works in a source with hundreds of thousands of facts, and a page that would get new readers is marked private first.**

<!-- behavior-change: pages_move_new_readers -->
<!-- behavior-change: held_drift_far_from_results -->

### Fixed
- `gbrain pages move` out of a very large source no longer stops with `write_interrupted` after a statement ran out of time. It looks through the facts once, and every other statement then touches only the facts of that page. Several checks on facts of renamed pages, also used when a page is renamed or purged, look names up by index instead of reading every rename once per fact, and managed writes run without PostgreSQL's JIT, which spent seconds compiling checks that found nothing.
- A page moved to a source that more people or connections can read is marked `visibility: private` first, also when nobody had registered the old source as private. The preview says in one line who the new readers are; `--open` moves the page without the mark. If somebody gets access while the page is on its way, the move stops and changes nothing.
- `gbrain pages move` waits for an unfinished move of the same page the other way, and the removal of a page's old file is refused once a page lives in that file again.
- `search` and `query` no longer call every answer partial because of pages sync kept as they are (`file_drift`). Such a page counts when it is in the answer, when the question says its whole name, or when nothing was found.
- `gbrain doctor` counts the held files of each source by cause and says that no maintenance run repairs `file_drift` holds by itself.
