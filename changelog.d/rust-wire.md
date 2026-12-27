**Save, edit, delete and restore pages, and remember and forget facts, on the opt-in native Rust engine.**

### Added

- On a brain with `"engine": "rust-next"`, `gbrain put`, `edit`, `get`, `delete`, `restore`, `remember`, `forget`, `write-request`, `write-conflicts` and `cancel-write-request` work, and so do their MCP tools. A save is confirmed once it is on disk, can be read at once, and is committed to Git within seconds with who made it and why.
- A repeated `request_id` saves once. An edit leaves every other byte of the file as it is.
- A member saves to the source of his key and to his own. An entry of `http_tokens` can have a `name`, the `source` it saves to, and `read_only`. `gbrain serve --save-to <source>` names it for a stdio server, and `--access read-only` shows and does only what reads.
- Private facts on an open page stay where they are when somebody who can't read them saves the page, and the answer doesn't tell him about them. Only the source's owner changes the facts table with `put` or `edit`; everybody else uses `remember` and `forget`.
- A page marked `visibility: private` stays private when somebody saves it without the mark. Saving something private in a source of others is refused, with the source to use instead. A private page is in no commit unless its source is for private pages (`private_to`).
- A fact that was forgotten isn't saved again in the same words. A page that an agent wrote says so (`trust_tier: agent_written`).
- A connection that speaks for several people can't save with this engine: it works for one person.
- `gbrain-engine create … --sources <file>` makes a brain whose pages are the files in Git repositories. It commits there by itself, follows what others commit, and pushes only if the file says so.
- Whoever changes a page without naming a source, and can read one of that name only in another, is told which, and no second page is made.
- If the same lines were changed in Git meanwhile, Git's version counts, and the save is kept until somebody merges the two. Whoever made it, or the source's owner, can give it up.

### Fixed

- If the opt-in engine is killed in the instant after it has moved a branch, its saves go into Git right after the next start. Git's lock on `HEAD` kept them waiting for up to a minute.
- `edit_page` refusals (`edit_no_match`, `edit_ambiguous_match`, `edit_protected_span`, `edit_invalid`) are registered error codes now: the answer no longer calls them a server error or advises `gbrain doctor`.

<!-- public-surface: no-behavior-change: the save commands answer from the rust-next engine only when config.json names that opt-in engine; every other brain saves as before -->
