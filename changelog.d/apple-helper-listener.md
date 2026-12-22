**GBrain checks that GBrain Helper is running for your own macOS user before it connects.**

### Fixed
- On a Mac, iMessage sync and Apple Contacts connect to a helper on the same Mac only when it runs as the user who runs `gbrain`. Otherwise the command says that no program of the current macOS user is listening, and sends nothing. Run `gbrain` as the user who installed GBrain Helper.
