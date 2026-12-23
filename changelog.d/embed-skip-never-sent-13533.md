---
important: security
---
**gbrain no longer sends the text of a page marked `embed_skip` to your embedding provider, nor the facts, takes and pages it makes from that page by itself.**

### Fixed

- `gbrain repair safe-chunks --apply` sent the text of a page marked `embed_skip` to the embedding provider, and `gbrain reindex --markdown` did the same on a brain with managed writes. Both now rebuild the page for keyword search and leave its text on your machine. (#13533)
- Facts and takes from a marked page were sent as short separate texts by the nightly fact extraction, `gbrain embed --stale` and `gbrain takes embed`. They now stay on your machine, also when you add the marker after they were saved. (#13533)
- Editing a marked page with `put_page`, `edit_page` or `remember` removed the marker, and its text was sent on the next embedding run. The marker now stays. To remove it, delete the line in the page's file and sync, or import the page again without it. (#13533)
- Dream pages, atoms, concepts and chronicle events made from a marked page are now marked too. Pattern pages leave marked reflections out. (#13533)
- `gbrain remember` no longer sends a fact you save on a marked page. (#13533)
- A changed code or image file whose page is marked is imported without sending it, and the image page keeps its marker. (#13533)
- `gbrain reindex --multimodal` sent the text of marked and deleted pages. It now leaves them out. (#13533)
- A marker you add while a command is running now counts. `gbrain embed`, the background backfill, the repairs and contextual reindex jobs check it before every request, retries included. (#13533)
- An empty `embed_skip:` line now marks the page everywhere. Before, some commands treated it as no marker and sent the page. (#13533)
- Checking dream pages against a marked transcript no longer sends the transcript to the embedding provider. (#13533)
- If `config.json` is damaged, nothing is sent for embedding until it can be read again. Before, a setting that turned embedding off there was ignored. (#13533)

### Changed

- The experimental Rust engine, which is off by default, gets no new vectors for facts and takes, because it can't say which page they came from. Existing vectors and keyword search stay, and `gbrain doctor` keeps counting those facts as missing vectors. (#13533)

### What the marker doesn't cover

- Text copied from a marked page into another page is sent with that page. This includes pages you make with `gbrain think --save` or `gbrain enrich`. Mark that page too. (#13533)
- Dream pages, atoms, concepts and events made before this version, or before you added the marker, aren't marked. Mark them too. A dream page made from a transcript file, not from a page in your brain, has no marker to take over. (#13533)

Text that was already sent can't be taken back.
