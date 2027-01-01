---
important: data-loss
---
**On the Rust engine, no confirmed save stays behind when you go back to PGLite or Postgres, and a part of a long page no longer replaces the page.**

### Fixed
- **Going back with `gbrain engine back` while agents save.** A program that was waiting for the brain could open it after everything had been brought back. What it saved then was confirmed, but only in the Rust engine's folder, which nobody uses any more. Now such a save is refused, and the answer says to restart that `gbrain serve` or agent. Saves from before that moment came along already.
- **`gbrain engine back --discard` closes the folder it leaves.** An agent that wasn't restarted went on saving into it. Now it's told to restart. If the folder can't be closed, the command says so. To open it again, delete `moved-back.json` in it.
- **Long pages.** An agent that had read only a part of a page and sent that back with `put_page` or `capture` deleted the rest, and got no notice. As on the other engines, a page of more than 256 KB is now replaced only with its `expected_revision`, also with `force`, and a text of less than half its size is refused with `page_shrink_refused` unless `put_page` has `allow_shrink: true`. Saves from the command line aren't asked for that. `put_page` and `capture` refuse `expected_revision` together with `force`, as there.
- **Empty texts.** An empty text in place of a page that says something is refused, unless `allow_empty: true` (`--allow-empty` on the command line) is set.

If you went back with an earlier build of the Rust engine while something was saving, keep its folder: what was confirmed too late is still in it.

Contributed by @DaCal90.
