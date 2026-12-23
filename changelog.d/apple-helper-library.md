**Another Mac app can include GBrain Helper's code under its own name.**

### Added
- `apple/helper` offers `HelperCore` as a Swift library. An app names itself with `HelperIdentity.use` and gets its own config folder, log, attachment folder and keychain item, so it never shares keys or files with GBrain Helper. It can also choose which sources other machines may read. See [Use it in your own app](apple/helper/README.md#use-it-in-your-own-app).

GBrain Helper works as before, with the same signature, permissions, files and send keys.
