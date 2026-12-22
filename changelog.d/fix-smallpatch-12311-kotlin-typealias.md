---
bump: patch
---

**Emit named type chunks for top-level Kotlin `typealias` declarations so they remain searchable and discoverable via `gbrain code-def`.**

### Fixed

- Added `type_alias` to the Kotlin top-level semantic AST node set in the code chunker so plain, visibility-modified, annotated, and generic Kotlin `typealias` declarations emit named `type` chunks alongside functions, classes, properties, and objects instead of being dropped from multi-declaration files (#12311, supersedes #12442, contributed by @DaCal90 and @Masashi-Ono0611).
