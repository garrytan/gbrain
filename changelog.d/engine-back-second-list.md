**Moving to the Rust engine and back: an old call that is sent again changes nothing, and what was lost in rare cases on the way back comes along.**

Found with made-up notes. Most of it was reported by @DaCal90.

### Fixed
- **A call from before the move that an agent sends again with its `request_id` is refused and changes nothing,** on the Rust engine and after `gbrain engine back`. Until now it was carried out a second time and could bring an old text back or delete a newer one. `get_write_request` says that the call is over.
- **Rust engine: a page that is saved again without its `type` or `tags` keeps them,** and the answer says so. `tags: []` takes the tags away. If the same save opens a private page, it is refused until it says which tags everybody may read.
- **Rust engine: `gbrain forget <id> --source <id>` forgets nothing if the fact is of another source,** or the source doesn't exist. Until now it ignored the source.
- **The earlier text in `waiting.md` leaves out the facts, takes and links that the page has now.** Saving it took newer ones away.
- **`gbrain engine move`: when a page and its file were both changed,** so that `gbrain sync` holds the file back, you choose which of the two counts, as for any other page that differs.
- **`gbrain engine back`:**
  - A save that Git was too busy for at the start is brought along, also when somebody committed the page meanwhile.
  - A link that you took out of its page together with the whole table is gone afterwards too.
  - Facts of a page without a facts table stay valid when the page got a new table on the Rust engine.
  - A note that isn't UTF-8 no longer keeps you from going back. It is named.
  - A take that was replaced names the right successor, and a new take doesn't get the number of a removed one.
  - Purging several pages about one person gets to its end.
  - A second way back keeps what the first one put aside. An older file gets a name of its own.
  - The end also says how to make the embeddings of facts that were saved there.

The same cases, step by step, are in `test/rust-next-move-engine.test.ts`.
