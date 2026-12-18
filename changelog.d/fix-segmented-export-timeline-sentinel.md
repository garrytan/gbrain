**A page over 1 MiB whose text ends with its own dated `## Timeline` section keeps that section in its text through export and re-import.**

### Fixed
- The streamed serializer of a segmented page (`gbrain export`, and the page file a write renders without reading the body back) ended the body without the empty `<!-- timeline -->` that `serializeMarkdown` writes after such a section (#7738), so importing or syncing the file moved the section from the page's text to its timeline. It now applies the same check the segmented append already used.
