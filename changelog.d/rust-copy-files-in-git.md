**In a copy of your brain on the opt-in Rust engine, you and your agent can now open pages, change them and save facts.**

### Changed
- `gbrain engine copy --to <folder>` makes a Markdown file of every page, in Git repositories of the copy's own. `get`, `put`, `edit`, `delete`, `remember` and `forget` work there, and `gbrain serve` gives an agent the same. Before, a copy could only be searched. Your Postgres brain is only read, and nothing you change in the copy reaches it.
- Private pages stay out of the commits, whichever source they are in, and so does what you mark private in the copy later. Whoever a source is shared with reads what is open in it, and only the brain's owner what is private. An open page's file leaves out private facts and takes that somebody holds; they are kept beside the page, and `get` tells its owner.
- A change to a page keeps the facts, takes, links and timeline entries that came from Postgres as they were.
- The end of the copy names the pages that can't have a file, such as one whose name can't be a file's name (`people/müller`, `calendar:event-1`). They can be found and not opened, and whoever names one is told so. In `--json`, `about` replaces `search_only`, and `files` is new.
- A copy that an older release made still opens, for searching only. To change pages, make a new one in an empty folder.

### Fixed
- On the Rust engine, opening a private page to everybody with a text that leaves out its facts or takes table is refused, until the text says which rows everybody may read.
- On the Rust engine, open pages reach Git at once also when thousands of private pages are waiting.
