**On a Mac, the opt-in Rust engine no longer puts off a commit when Git tidies up at the same moment.**

### Fixed

- If `git gc` removed a folder of objects while the engine was putting them on disk, macOS could report that as an error, and the saves waited for the next try. None was lost. A folder or an object that is gone is skipped now.
