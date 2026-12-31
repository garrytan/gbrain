**On the Rust engine, what was made from a private page is private for as long as that page is.**

### Fixed
- On the opt-in Rust engine, marking a page private now also closes what was made from it for other readers: atoms, events, summaries and pages that name it in `derived_from`, however and whenever they were saved. They get no mark of their own and open again when you take the mark off. `gbrain engine move` and `gbrain engine back` keep that.
- Atoms, questions and concepts that GBrain made are for the owner alone on the Rust engine too, until they say `visibility: world`.
- `gbrain engine back` no longer stops at a private page that was restored on the Rust engine after its file was taken out of Git, in a folder that GBrain only reads. The page comes back into the database.
- `gbrain engine back` names a private page that was deleted on the Rust engine and whose file is still in such a folder, so you can remove it before a full sync makes the page live again. Both reported by @DaCal90.
