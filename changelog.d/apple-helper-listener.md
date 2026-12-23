**GBrain checks that GBrain Helper is running for your own macOS user before it connects.**

### Fixed
- On a Mac, iMessage sync and Apple Contacts connect to a helper on the same Mac only when it runs as the user who runs `gbrain`. Otherwise the command says that no program of the current macOS user is listening, and sends nothing. Run `gbrain` as the user who installed GBrain Helper. A tunnel to a helper on another Mac has to run as that user too, and listen on `127.0.0.1` rather than on every address.
- How serious: in an unusual setup, private messages or contacts could be exposed. No case is known. If you use GBrain Helper on a Mac, upgrade to this release.
