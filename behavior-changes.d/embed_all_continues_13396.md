---
kind: fix
---
gbrain embed --all now goes through every page instead of the 100,000 most recently changed ones, and it continues a stopped run instead of paying for the finished pages again. The price question then starts with "continues the embed --all run that began ...", with the pages done and left; ask the user before you approve it, and add --start-over only when they want every page embedded again. The command now exits 1 when pages are left at the end or when another embedding run holds the source, so run the same command again later. If an earlier version ran embed --all on a brain with more than 100,000 pages, preview what is still missing with gbrain embed --stale --dry-run, which calls no provider.
