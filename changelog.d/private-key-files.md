**You can set up encryption on the dashboard's Credentials page, and keep private key files there.**

### Added
- **Set up encryption** shows you a new recovery key once. Save it in two places, paste it back, and everything saved on the page is encrypted from then on. No terminal needed. GBrain never writes the recovery key to a file, a log or a web address. `gbrain custody init` still works.
- **Private key files** keeps SSH keys and other files up to 1 MB, always encrypted. You can add, look at, copy, download, replace and remove them. They are the same ones `gbrain custody` stores, so `gbrain custody list` shows them too.
- The page says when a file has no backup away from the computer that runs GBrain. With storage set up, GBrain makes that backup itself.

### Security
- Anyone signed in to the dashboard as the owner can read these files. An MCP login can't. Files and the recovery key are shown only on a private address, as saved keys are, and every look is written to the request log with the file's name.
