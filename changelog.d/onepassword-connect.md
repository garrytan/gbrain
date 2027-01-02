**GBrain can ask your own 1Password Connect server, so no daily limit counts, and `gbrain creds run` gives scripts and agents a saved key without asking 1Password.**

<!-- behavior-change: onepassword_connect_and_creds_run -->

### Added
- `gbrain creds 1password connect --server http://localhost:8080` connects to a 1Password Connect server that you run yourself, in both directions and with the same tags and refusals. With `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` set, `connect` alone is enough. If a service account is connected with the same vault, every key and every pick stays. If the server is down, your keys stay in use, GBrain says so, and it doesn't ask 1Password some other way. GBrain installs neither Docker nor Connect, and you don't need them for normal use.
- `gbrain creds run --env OPENAI_API_KEY=openai -- <command>` starts a program with a saved key in its environment. The program doesn't start if the key is missing, expired or switched off. Sign-ins, website logins and 1Password's own tokens are never given. It works only on the computer GBrain runs on.
- The guides for installing agents say how to bring keys in from 1Password, and that agents and scripts get keys from GBrain instead of `op`.

### Changed
- On the dashboard's API, `/admin/api/v1/onepassword/connect` takes `server`, and the status has `via`, which says whether GBrain asks 1Password or your Connect server.

### Fixed
- Three cases while a big job waits for 1Password's daily limit: a key whose tag you change stays in use until its new name has it; `gbrain creds 1password keep` gets your choice through at once; and after you put a token that may write into the token file, the hourly sync sends your picked keys by itself.
- A key of your own stays your own when you go over to another vault with `--move` and then stop sending it: no item there replaces it.
- A key you remove in GBrain no longer comes back from 1Password when two changes in a row didn't get an answer there. All five were reported by @DaCal90.
