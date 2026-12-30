**The link graph keeps to what each reader may read.**

### Fixed
- Links, backlinks, graph walks, rankings, orphans, wanted pages, entity cards and context packs follow the text that states a link, on PGLite and Postgres. The owner and the command line on your own machine see every link, as before, and a link that open text states stays open to everybody.
- After the upgrade the pages' links are read again once with the usual upkeep, or at once with `gbrain extract --stale --catch-up`. It calls no model, changes no page and costs nothing. Reads are right from the start; until a page has been read again, other readers may miss an open link that stands beside a private note.

Contributed by @Kkkkkuro
<!-- behavior-change: links_follow_their_text -->
