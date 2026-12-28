---
important: security
---
**What gbrain takes from a private page stays private.**

### Fixed
- In a source kept in Git (`canonical: git`), a fact taken from a private page is now saved in the database only, also when it is about a person or project with an open page. It no longer goes into that page's file or `memory/unattributed`. You still find it with `recall` by its subject or its words.
- A fact stored on a private page is saved private, whatever visibility was asked for.
- `gbrain think --take` no longer writes a sentence on an open page when the answer was made from something its readers can't see. You still get the answer and the reason. Use `--save` to keep it on a private page, or name a private page with `--anchor`.
- `gbrain repair visibility --apply` and `gbrain repair open-facts --undo` now also reach facts on `memory/unattributed` and in tables where you typed a line of your own. They change only that fact's visibility and keep your line.

### What to do after upgrading
- Run `gbrain repair visibility`, look at the list, then run it again with `--apply`. It makes older facts from private pages private.
- Facts that are already in a file of a Git source stay in that file, marked private, and in the Git history. gbrain doesn't rewrite history. Anyone who can read the repository can read them.
- Sentences that `gbrain think --take` wrote before stay. Look for source `think` in your pages' Takes tables. To take one back, delete its line in the page's file and sync.

### Known limits
- Facts saved before a page became private stay where they are in Git.
- Pages in a `storage.db_only` folder count as private here only when they are marked private.

<!-- behavior-change: private_page_facts_database_only -->
<!-- behavior-change: think_take_needs_open_input -->
