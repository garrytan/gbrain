**On a Rust brain, a member's write can no longer create over a private page the member cannot read.**

### Fixed
- A member's `ontology_propose` (and `household_add`, by the slug its title makes or the subject page it names) first asks whether the page exists. On a Rust brain that read applied the member's privacy filter, so a private page read as "no page" and the write went ahead as a create over it. The existence check now also asks the unfiltered boolean read `readPageHiddenFromCaller`, which returns only whether a hidden row exists and never its content, and refuses with the same `pageNotVisibleError` / `page_not_found` answer PGLite gives. A new parity file, `test/engine-parity/member-writes-on-hidden-pages.test.ts`, holds the member's write tools to that refusal on every arm.
