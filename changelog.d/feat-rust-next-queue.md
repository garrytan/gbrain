**Let the opt-in Rust engine keep a brain in Git: confirm a save at once, commit it within seconds, and make the database again from Git.**

### Added

- Add `gbrain-sources`, `gbrain-git` and `gbrain-pages` under `rust-next/stage1-integrated/`. A save is on disk and readable when it is confirmed, and goes to Git in one commit with whatever else waits, under the name of whoever made it. Nothing uses them yet: PostgreSQL and PGLite stay GBrain's engines.
- Follow what people and other programs commit. If both sides changed the same lines, Git's version is live and the save is kept until somebody merges the two.
- Keep a save when an editor that still had an older text open puts that back. Two cases aren't noticed: an edit of exactly the lines the save had changed, and, after the store was made again, saves from before that. The save's text is in Git's history either way.
- Keep a save that a Git command takes out of the branch without having seen it, as `git rebase --abort` and `git stash` can when it's committed while they run.
- Let a page keep its private mark, its withdrawn claims and its earlier names when a person moves or renames its file in Git, also in a store that is made again.
- Keep a held save until somebody settles it, whatever happens to its page meanwhile.
- Keep private pages out of Git, except in a source that is private as a whole (`private_to`), which needs a repository of its own. A new private fact on an open page is refused, because the whole file would go to Git.
- Leave files to the user that the repository ignores or encrypts. Saves to them wait until he commits them.
- Move a page from one source to another in one step, for example into a private one and back. It keeps its links, facts and mark. The old repository's history keeps the text.
- Push only if the user turns it on. A repository's `pre-push` hook runs; its hooks for commits don't, and the source's status names them.
- Make the store again from the repositories and one small file beside it. Claims keep how far they are trusted, withdrawn and purged ones stay away, private ones stay private, and an embedding whose text is the same is taken over from the search index. Git brings back everything except the embeddings, so back up the index's folder too if you don't want to pay for them twice.
