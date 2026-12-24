**Another Mac app can include GBrain Helper's code under its own name.**

### Added
- `apple/helper` offers `HelperCore` as a Swift library. An app names itself with `HelperIdentity.use` and gets its own config folder, log, attachment folder and keychain item, so it never shares keys or files with GBrain Helper. It can also choose which sources other machines may read. See [Use it in your own app](apple/helper/README.md#use-it-in-your-own-app).

### Fixed
- After an update, GBrain Helper no longer stops answering when you have send keys saved. macOS asks for your login password before a new build may read them, and the helper used to wait for that before it started. Now only sending waits. `install.sh` brings up the question: type your login password and click **Always Allow**. If you missed it, run `gbrain-apple-helper send-key allow` at the Mac. No send key is lost.

Everything else in GBrain Helper works as before, with the same signature, permissions, files and send keys.
