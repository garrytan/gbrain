**Connect a service such as Circleback once, and choose which of your agents may read it: `gbrain services`, or a page that signs you in as the owner.**

<!-- public-surface: no-behavior-change: adds the new command gbrain services with its own error codes and owner-only routes under /admin/api/v1/services; no existing command, route, flag or code changes -->

### Added
- `gbrain services add`, `login`, `allow` and `list` approve a service, log in to it with OAuth and say exactly which tools each agent may use. The commands that give access ask you first. `deny`, `logout` and `remove` take it away at the agent's next call.
- `gbrain services serve --client <agent>` is the MCP server you add to Claude Code, Codex or another agent. The agent gets the service's answers and never sees the login. Only reading is supported.
- Before the first login you choose how it is saved. Where you set up `gbrain custody`, it is encrypted. Otherwise GBrain refuses until you accept saving without encryption, with `gbrain services allow-unencrypted` in a terminal on that computer or on the page. An agent can't answer that. `--off` takes it back.
- Logins renew by themselves. Two agents never renew the same login at once, and a login you removed can't come back.
- GBrain contacts only the addresses you approved, and only over HTTPS on a public network, except for a service on your own computer.
- `/admin/api/v1/services` on `gbrain serve --http` does the same for a web page: list, approve a service, log in, save a key, show its tools, allow or remove an agent, log out. A login starts and finishes in two calls, so you can sign in on a phone. Only the owner's admin session opens these calls; an MCP token never does. `features.connected_services` in `/admin/api/v1/capabilities` says that a server has them.
- The page shows when each agent last used a service.
- [Connected services](docs/guides/connected-services.md) explains the setup and what it doesn't protect against.

### Fixed
- When GBrain stopped in the middle of renewing a login, two of its processes could both take over and send the same refresh token. Now only one can.
- On Windows, GBrain opens a sign-in page without going through the command shell.
