**The link graph keeps to what each reader may read.**

### Fixed
- Links, backlinks, graph walks, rankings, orphans, wanted pages, entity cards and context packs follow the text that states a link, on PGLite and Postgres. The owner and the command line on your own machine see every link, as before, and a link that open text states stays open to everybody.
- After the upgrade the usual upkeep looks through every page once for names and reads the links of the pages that hold private or closed rows again; `gbrain extract --stale --catch-up`, run twice, does it at once. It calls no model, changes no page and costs nothing. Reads are right from the start; until such a page has been read again, other readers may miss an open link that stands beside a private note. What the change history recorded about links before the upgrade stays with the owner on pages that hold or held such rows.

Contributed by @Kkkkkuro
<!-- behavior-change: links_follow_their_text -->
