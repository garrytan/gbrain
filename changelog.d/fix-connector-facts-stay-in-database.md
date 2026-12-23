**A fact about a page a connector writes is kept in the database, not in the page's file.**

### Changed
- gbrain no longer adds facts to a page that a connector writes: a Google contact, event or mail thread, a GitHub issue, a meeting, a Slack day, an iMessage chat, an Apple contact or a published work. This holds for facts you save and for facts gbrain finds itself. A page you wrote yourself keeps its Facts table.
- `remember` says so in its reply (`database_only` and `note`). `recall`, `forget` and replacing a fact work as before. A copy of the files alone does not contain these facts, so rebuilding a brain from its files loses them; a database backup keeps them.
- A Facts table that such a page already has stays and is still read, and `forget` still strikes its rows. A fact gbrain was holding on `memory/unattributed` for a page that a connector then writes moves out of that file and into the database under the page's name. Git history keeps earlier versions of a file.
- With `gbrain access members-read-lineage on`, a labelled-only member no longer reads a new fact about a connector page that names them: gbrain shows such a member only facts from a Facts table on that page. Any other member the page names reads the fact, also without that setting; nobody the page leaves out does.

<!-- behavior-change: connector_page_facts_in_database -->
