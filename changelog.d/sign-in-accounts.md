**You can connect two ChatGPT, Claude or Fireflies accounts side by side.**

### Added
- Name the second sign-in: `gbrain connectors auth chatgpt --account work`. `sync`, `status` and `logout` take `--account` too, and `gbrain sources add --kind meetings` or `--kind imessage` takes it to read with that key. Each sign-in keeps its own progress and its own "sign in again" mark.

### Fixed
- On autopilot, a chat service that refused every sync (ChatGPT behind a bot check, for example) could keep the next one from ever syncing. Each sign-in now gets its own job.
