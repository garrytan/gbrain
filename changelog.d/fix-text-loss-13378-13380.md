---
important: data-loss
---
**Four commands no longer drop text they were not asked to change.**

### Fixed
- `gbrain questions unpin` (and pinning again by id, and the nightly cycle after a remote unpin) keeps the owner's timeline, other frontmatter keys and changed title on the question page. Only the page's status changes. Before, they were removed from the file and the database. Contributed by @DaCal90 (#13378).
- A second `gbrain report` of the same type in the same minute is saved as `…-2.md` instead of replacing the first. A report alone in its minute keeps its name.
- `gbrain frontmatter validate --fix` removes a mismatched `slug:` only from the frontmatter, and nothing below it. Before, an empty `slug:` took the title or the closing `---` with it, a `slug:` line in the body was deleted, and blank lines were squeezed, code included. `gbrain repair frontmatter --include-ambiguous` no longer squeezes blank lines either. Contributed by @DaCal90 (#13380).
- `gbrain doctor --fix` puts the brain-first callout below the frontmatter in a skill with Windows line endings. Before, it went above, and the skill lost its name, description and triggers. It also no longer lands inside a code block under the title.

**If one of these already dropped text,** `gbrain history <slug>` or Git still has the earlier page, `frontmatter validate --fix` kept a copy under `~/.gbrain/backups/frontmatter`, and a skill is fixed by moving the callout below the closing `---`. A report that was replaced is only in Git if it was committed first.
