---
important: data-loss
---
**Classic sync no longer overwrites an unchanged page when a file moves between two sources of one repository, when a held rename is undone, or when a sparse checkout hides the page's file.**

### Fixed

- Moving a file from one classic source's folder into another's now gives it a new page in the second source. Before, an unchanged page there whose source path matched the file's old Git path was renamed and given the moved file's text. Moves inside one source still keep their page. If an earlier sync replaced a page this way, `gbrain sync --full` brings its file back as a page. The replaced page's timeline, links and other saved records stay with the moved file. (#12406)
- Undoing a rename that sync had put on hold now frees the held name. Before, the next file saved under that name could take over the original file's page, or delete it, even though the original file was back. This covers plain sync and `gbrain sync --full`, once the original file is committed again with the same text. (#12406)
- A new note that shares its frontmatter `id` and its title or file name with a note hidden by a sparse checkout, but has other text, now gets its own page. Before, it could replace the hidden note's page. (#12406)

Contributed by @DaCal90.
