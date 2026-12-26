**A page can move to another source, with everything that belongs to it.**

<!-- behavior-change: pages_move_295631 -->

### Added
- `gbrain pages move <slug...> --from <source> --to <source>` moves pages between two sources, each with its own Git repository. The page keeps its ID, links, facts, takes, timeline, versions and vectors, and its file goes to the other repository unchanged. The command shows what would move first, and prints the command that undoes it.
- Pages in a private source can link to pages in the default source without turning on `link_resolution.cross_source`.
- A move that was interrupted is finished by running the same command again; the preview says so.
