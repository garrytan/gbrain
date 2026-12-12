**Every allow in the Rust workspace now says why, and every unsafe block says why it is sound.**

### Changed
- Add a shared lint table to the Rust workspace. The Rust engine clippy check now fails an `#[allow]` without a reason and an `unsafe` block without a `// SAFETY:` comment. Every crate opts in, so a new allow or unsafe block needs a written explanation to pass.
- Give each existing `#[allow]` in the Rust engine a reason that names the real cause, and add a `// SAFETY:` note to each unsafe block. Allows that clippy did not need are gone, including seven on the store's chunk helpers.
- A count guard for new hand-copied trim, lowercase, whitespace and float-printing rules in the Rust store is not part of this change. A smaller check-only count guard follows in its own pull request.
