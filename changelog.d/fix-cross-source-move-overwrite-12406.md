---
important: data-loss
---
**Classic sync no longer overwrites an unchanged page when a file moves between two sources of one repository.**

### Fixed

- Moving a file from one classic source's folder into another's now gives it a new page in the second source. Before, an unchanged page there whose source path matched the file's old Git path was renamed and given the moved file's text. Moves inside one source still keep their page. If an earlier sync replaced a page this way, `gbrain sync --full` brings its file back as a page. The replaced page's timeline, links and other saved records stay with the moved file. (#12406)

Contributed by @DaCal90.
