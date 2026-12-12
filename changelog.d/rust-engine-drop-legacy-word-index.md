**Rust brains no longer keep a second word index that nothing read.**

### Changed
- Rust brains move to a new store format. Each chunk write used to keep one record per distinct word for an old search that production keyword search never called; those records are gone, and the upgrade deletes them in one write transaction on the brain's first writable open. A build that stops at an earlier format refuses the upgraded brain, and going back means a re-seed. Brains made by `gbrain engine shadow seed` upgrade the same way.
- The Rust addon's `searchKeyword` method now answers exactly as `searchKeywordArm` with the query as both the match and the rank query. Keyword search through gbrain answers as before.
