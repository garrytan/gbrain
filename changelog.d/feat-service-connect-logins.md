**The groundwork for connecting a service once with `gbrain services` and choosing which agents may read it. Logging in to a service isn't switched on yet.**

<!-- public-surface: no-behavior-change: adds the new command gbrain services with its own error codes; no existing command, flag or code changes -->

### Added
- This version refuses `gbrain services login`, because GBrain can't encrypt the saved login yet. A later release switches it on and says so. The rest describes what is ready.
- The owner can accept a login without encryption on their own computer with `gbrain services allow-unencrypted`. It asks in a terminal there; an agent can't answer it. `--off` takes it back.
- `gbrain services add`, `login`, `allow` and `list` approve a service, log in to it with OAuth and say exactly which tools each agent may use. The commands that give access ask you first. `deny`, `logout` and `remove` take it away at the agent's next call.
- `gbrain services serve --client <agent>` is the MCP server you add to Claude Code, Codex or another agent. The agent gets the service's answers and never sees the login. Only reading is supported.
- Logins renew by themselves through the credential vault. Two agents never renew the same login at once, and a login you removed can't come back.
- GBrain contacts only the addresses you approved, and only over HTTPS on a public network, except for a service on your own computer.
- [Connected services](docs/guides/connected-services.md) explains the setup and what it doesn't protect against.

### Fixed
- When GBrain stopped in the middle of renewing a login, two of its processes could both take over and send the same refresh token. Now only one can.
- On Windows, GBrain opens a sign-in page without going through the command shell.
