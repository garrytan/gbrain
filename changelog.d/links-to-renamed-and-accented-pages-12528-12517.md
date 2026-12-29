**Links to a renamed page, or to a page with an accent in its name, are no longer deleted.**

### Fixed
- After a rename, notes that still use the old name keep their link to the page. `gbrain extract links`, `extract links --source db`, `extract --stale`, the background upkeep of `gbrain serve` and writes from agents over the network deleted that link and listed the old name as a wanted page. They now follow the rename, as sync already did. A new page at the old name still gets the link, and a name no page ever had is still listed as wanted. Contributed by @DaCal90 (#12528, #13723).
- A meeting that lists a renamed person by the old name gets its links again. Before, the old name held back all links of that meeting.
- A page whose name has an accent (`notes/café`) or a double hyphen (`notes/a--b`) keeps its links and timeline entries. `gbrain extract links`, `extract timeline`, `extract all` and the sync of a brain without managed writes looked for such a page under a plain name, found none and dropped them. Contributed by @DaCal90 (#12517).
- **To bring back links that are already gone,** run `gbrain extract links --source db` once. It reads the links again from the text of your pages and calls no model. Links in frontmatter need `--include-frontmatter` as well. Timeline entries come back with `gbrain extract timeline --source db`.
