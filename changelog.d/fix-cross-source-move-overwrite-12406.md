---
important: data-loss
---
**Classic sync no longer overwrites an unchanged page when a file moves between two sources of one repository.**

### Fixed

- Moving a file from one classic source's folder into another's now adds it to the second source. Before, an unchanged page there whose source path matched the file's old Git path was renamed and given the moved file's text. Moves inside one source still keep their page. To bring back a page an earlier sync replaced this way, run `gbrain sync --full`. (#12406)

Contributed by @DaCal90.
