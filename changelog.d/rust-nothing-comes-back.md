**`gbrain engine move` and `back` keep what was never in Git out of it, give each page its own file's text back, and stop before the disk is full.**

### Fixed
- **Folders that `gbrain.yml` lists under `db_only` stay out of Git on the opt-in Rust engine, however their names are written.** New pages in a folder such as `Meeting Notes/` or `R&D/Café` were committed there, and pushed if the source pushes, because their files are in `meeting-notes/` and `rd/cafe/`. If you moved a brain with such a folder, look at what `git log -- meeting-notes` shows.
- **A page that a move had saved to your repository isn't saved there a second time.** With `--where-different page`, the engine committed the moved text once more when it started again, over what was saved since. So text that somebody had taken out was back in the page and in Git.
- **`gbrain engine back` reads each page's own file.** If two files made the same page, such as `Quux Note.md` and `quux-note.md`, it could take the other one's text, or delete a committed file.
- **A contact that Google renamed while the brain was on the Rust engine keeps its one page after `gbrain engine back`.** Once somebody had written on that page, the old brain no longer knew whose it was: the next sync made a second one, a purged contact came back, and one deleted at Google stayed. The same went for one whose page was deleted there. This holds for a brain that comes back with this version.
- **`gbrain engine copy` and `move` no longer fill the disk.** They stop with `disk_full` while 256 MB are still free, say how much they need, and go on where they were when you run the same command again. The old brain can be on the same disk, and it couldn't save any more either.
- `gbrain engine copy` and `move` work when you run them in a folder whose Git repository is broken or gone.

Contributed by @DaCal90, who found all of these and tried them on made-up brains.
