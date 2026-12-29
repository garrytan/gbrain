**`gbrain lint --fix` now follows your source's settings when you type it yourself.**

### Fixed
- Only the nightly run knew which files a source leaves out. Typed by hand, `gbrain lint <folder> --fix` also changed `README.md`, your skills and the files in `sync.exclude`, and on a managed brain it stopped with `writer_coordinator_required`. It now opens the brain that holds the folder, leaves those files alone, and changes a managed note in the page and the file together. A mounted brain counts too (#13005). <!-- behavior-change: lint_follows_source_13005 -->
- Linting a mounted PGLite brain no longer marks the database of your own brain as managed.
- Blank lines inside an indented code block stay.
- When another gbrain holds the brain, `gbrain lint` still runs and says that it could not check which files the source leaves out.
