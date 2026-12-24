**Your private reflections get patterns too, on pages only you can read.**

<!-- behavior-change: dream_private_patterns -->

### Added
- `gbrain dream` now also looks for patterns in reflections that are marked private. It saves them on private pages in a folder of their own, `wiki/personal/patterns-private/`, apart from the open patterns. Open patterns still use only reflections others can read.
- Over a local MCP connection, job reads leave out the text of a job that works on private pages, unless the connection is the owner's. On the brain's own machine, `gbrain jobs get <id>` still shows it.
- To turn it off: `gbrain config set dream.patterns.private false`.
