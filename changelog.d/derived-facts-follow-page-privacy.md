---
important: security
---
**What gbrain takes from a private page stays private.**

### Fixed
- In a source kept in Git (`canonical: git`), a fact taken from a private page is now saved in the database only, also when it is about a person or project with an open page. It no longer goes into that page's file or `memory/unattributed`. You still find it with `recall` by its subject or its words.
- A fact stored on a private page is saved private, whatever visibility was asked for.
- `gbrain think --take` no longer writes a sentence on an open page when the answer was made from something its readers can't see. You still get the answer and the reason. Use `--save` to keep it on a private page, or name a private page with `--anchor`.
- `remember` saves a fact private when the person or thing it is about has no page in that source, but has a private page in another source you can read. The answer says so, and how to save the fact with that page or for everyone. If you ask for a visibility, you get the one you asked for.
- When `gbrain think --take` can't write its sentence, it prints the answer first and then the reason. Before, the answer was lost.
- `gbrain repair open-facts` no longer opens a fact that was crossed out.
- `gbrain repair visibility --apply` and `gbrain repair open-facts --undo` now also reach facts on `memory/unattributed` and in tables where you typed a line of your own. They change only that fact's visibility and keep your line.

### What to do after upgrading
- Run `gbrain repair visibility`, look at the list, then run it again with `--apply`. It makes older facts from private pages private.
- If you keep private pages in a source of their own, run `gbrain repair visibility --class other-source`. It lists open facts in your other sources about people and things whose page is private there. Facts you opened on purpose are in the list too, so read it before you apply it.
- Facts that are already in a file of a Git source stay in that file, marked private, and in the Git history. gbrain doesn't rewrite history. Anyone who can read the repository can read them.
- Sentences that `gbrain think --take` wrote before stay. Look for source `think` in your pages' Takes tables. To take one back, delete its line in the page's file and sync.

### Known limits
- Facts saved before a page became private stay where they are in Git.
- A fact saved without a subject, and facts saved by `extract_facts`, are not checked against private pages in other sources.
- Pages in a `storage.db_only` folder count as private here only when they are marked private.

<!-- behavior-change: private_page_facts_database_only -->
<!-- behavior-change: think_take_needs_open_input -->
<!-- behavior-change: remember_private_page_other_source -->
