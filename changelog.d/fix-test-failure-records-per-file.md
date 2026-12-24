**Each test file starts with an empty list of sync failures.**

### Changed
- Test files that ran in the same process shared one folder for sync failure records, so a test that counts open failures could see another file's. Each file now gets its own folder.
