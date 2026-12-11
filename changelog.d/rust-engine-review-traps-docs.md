**Rust engine reviewers get one question and a checklist of traps; the Rust engine plan adds speed and fuzz notes.**

### Changed
- Add a review checklist for Rust engine changes with the one question every reviewer answers, a table of JavaScript and Postgres behaviors where the Rust code usually differs from the code it replaces, and a list of where the shared helpers live.
- Add three speed-work notes to the Rust engine plan, and a rule that every fuzz crash input is kept as a regression case in the same change as its fix, reduced to a made-up input, never real brain data.
