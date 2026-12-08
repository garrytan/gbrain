**The check that stops Rust pull requests from undoing master now finds every way a file names the Rust addon loader.**

### Changed
- The check reads TypeScript the way the compiler does instead of matching call text. A file that loads the addon loader through `require.resolve!()`, element access, `module.require`, `import.meta.resolve`, `createRequire()()`, `new URL()`, a JSDoc `import()` type or `@import` tag, backslash separators, a comment between `from` and the path, or a path built from constants now routes its pull request to inspection.
- Comments and plain strings that only mention the loader no longer route an unrelated pull request to inspection.
- Both master-preservation workflows install master's frozen lockfile, with install scripts disabled, so the check uses master's locked TypeScript compiler. If the compiler cannot load, the check fails closed with `typescript_unavailable`.
