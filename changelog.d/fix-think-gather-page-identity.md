**`think` tells apart the pages of two sources that share a slug when it gathers.**

### Fixed
- The window path de-duplicated hybrid hits and dated-floor pages by slug only, so the dated page of a second source with the same slug as a result was dropped; with `--anchor`, a same-slug result from another source stood in for the anchor page of the think's own source. Pages are now compared by source and slug.
