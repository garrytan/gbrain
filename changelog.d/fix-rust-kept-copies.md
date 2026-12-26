**Saves in two folders of one repository no longer block each other in the opt-in Rust engine.**

### Fixed
- When someone put a page back to what it said before a save, or a Git command took a save out of the branch, the engine keeps a copy of that save. Two sources that are folders of one repository, with the same file name in both, got the same number for that copy, so the second source stopped following Git. Each copy now has a number of its own, also when the branch goes the same way twice. Nothing uses this engine by default.
