**You can connect two ChatGPT, Claude or Fireflies accounts side by side.**

### Added
- Name the second sign-in: `gbrain connectors auth chatgpt --account work`. `sync`, `status` and `logout` take `--account` too, and `gbrain sources add --kind meetings` takes it to read with that key. Each sign-in keeps its own progress and its own "sign in again" mark.
- You choose where an account's conversations go: name it once with `gbrain connectors sync chatgpt --account work --source <id>`. Every later sync uses it, and `auto_sync` and `sync --all` include the account from then on. Until then nothing of it is brought in. After a new sign-in under that name you name it again.
- The first sync of a sign-in leaves out conversations whose page you deleted from that source, and says how many. `--full` brings them back.

### Fixed
- On autopilot, a chat service that refused every sync (ChatGPT behind a bot check, for example) could keep the next one from ever syncing. Each sign-in now gets its own job.
