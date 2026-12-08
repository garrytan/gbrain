**The Rust store dependency check follows indirect imports instead of letting them bypass the planned crate boundaries.**

### Fixed
- Resolve namespace aliases, glob imports, chained re-exports, literal macro paths, Unicode identifiers, and paths inside attributes to their defining storage domain.
- Check source loaded through literal module paths and include targets, including files outside the source directory.
- Run fail-first boundary regression tests in Rust CI and keep test modules under the dependency check.
- Correct the existing dependency count from 680 to 685. Five pre-existing edges were hidden by the old resolver. Known loss: the shrink-only ratchet starts five higher than the old file claimed; no runtime dependencies change.

The store dependency guard now rejects unsupported source-loading and macro forms instead of approximating Rust expansion. Strict serde paths and macro-argument scanning close the additional bypasses. Rust CI also runs when install dependencies change.

Macro policy checks now compare domains, preserve ordinary names beside generated names, and validate nested conditional serde paths.

File modules passed through macro arguments are now refused, mixed `cfg_attr` module paths are checked, serde `borrow` lifetimes no longer cause false rejections, and a macro that is never used no longer blocks an unrelated import. Modules that a macro declares through a variable or inside its arguments are now refused, a name that a macro re-exports can no longer hide its owner, a test-only attribute on a macro no longer marks the next module as test-only, and a plain function call no longer counts as a use of a macro with the same name. Every module declaration and every `pub use` inside macro tokens is now refused, and a source file that no module declaration reaches now fails the check, so a macro can no longer load a file the check never reads. A glob import of an enum no longer hides a struct with the same parent, and `#[serde(crate = "serde")]` is no longer refused. A serde `bound` path through a module with a non-ASCII name is no longer refused, and an attribute that contains the identifier `STRING` no longer crashes the check.

Test code inside a file that starts with `#![cfg(test)]` now counts as test code, and a `use` inside macro tokens now resolves the paths beside it. Serde `bound` and type paths that name another crate no longer cause false rejections. A macro path that starts at the crate root with `super::`, a `self` or `super` glob inside a macro body, and a raw identifier shaped like a keyword are now refused. A module path that points at a pipe, a directory or a file outside `rust/` is now refused before the check reads it, so the check can no longer hang on such a file. An import written inside macro arguments, such as `assert_eq!({ use crate::kv::Generated; ... }, 0)`, now counts as an import, so it can no longer reach an item a macro generates.
