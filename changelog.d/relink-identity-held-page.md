**A page sync was holding is let go once a repair has made it equal to its file, and later syncs are quick again.**

### Fixed
- Sync could hold a page for good when its file changed in Git, that commit was reverted, and the page was then repaired or written again. `gbrain get` went on calling the page partial, and every later `gbrain sync` read the whole source. Sync now checks such a page once more: it lets the page go when page and file agree, and otherwise holds it at its current version. It never puts the file's text over the page. With `sync.holds=fail`, a page written again that still differs from its file now stops the sync, as any other conflict does. Contributed by @DaCal90.
- Two runs of `gbrain facts relink` at the same time could leave a fact linked to its person or company, while its history said that no match was found. A late "no match" no longer replaces a saved link, and the run reports that fact as changed. Contributed by @Masashi-Ono0611.
- `gbrain facts relink` no longer takes a model's draft as its answer when the final answer was cut off right after it began. Contributed by @Masashi-Ono0611.
- `entity_identity_link` refuses `source_id: null`, as `entity_identity_unlink` does. It used to link the page in your default source instead. Contributed by @Masashi-Ono0611.
