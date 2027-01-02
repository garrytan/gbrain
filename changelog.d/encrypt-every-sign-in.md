---
important: security
---
**Once encryption is on, the sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage are encrypted too, also the ones you already had.**

<!-- behavior-change: connector_sign_ins_encrypted -->

### Changed
- Turning encryption on (`gbrain custody` or the dashboard) used to cover the keys saved with `gbrain creds` and leave these sign-ins as readable files in `~/.gbrain/connectors/`. Now they move into the encrypted file by themselves, after an update too. Nobody signs in again.
- The readable file goes only after the encrypted sign-in was read back and has worked once. `gbrain custody doctor` and the dashboard name what is still readable and why.
- `gbrain creds decrypt` also gives these sign-ins back to an older GBrain. Run it before you go back to one; without it, the older version shows the services as not connected until you return.
- `gbrain connectors logout` leaves a key you saved yourself with `gbrain creds set` and says so. An Apple Contacts source that names the iMessage token file keeps syncing after that file is encrypted. Found by @DaCal90.

### Added
- The connections API says for each provider whether everything saved for it is encrypted (`saved_key_encrypted`), and keeps several sign-ins of one service apart (`slack:<account>`).

Without encryption nothing changes. It works the same on PGLite, Postgres and the Rust engine.
