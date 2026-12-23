**A web page that signs the owner in can now connect services and choose which agents may read them.**

<!-- public-surface: no-behavior-change: adds owner-only routes under /admin/api/v1/services; no existing route, command, flag or code changes -->

### Added
- `/admin/api/v1/services` on `gbrain serve --http` does what `gbrain services` does: list, approve a service, log in, save a key, show its tools, allow or remove an agent, log out. A login starts and finishes in two calls, so the owner can sign in on a phone. Only the owner's admin session opens these calls; an MCP token never does. `features.connected_services` in `/admin/api/v1/capabilities` says that a server has them.
- The page shows when each agent last used a service.
- The owner can accept saving without encryption on the page too. It has to show the same sentence as the terminal.
