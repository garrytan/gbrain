**`gbrain doctor` no longer reports a healthy brain as connected to the wrong database when PgBouncer uses its own name for it.**

### Fixed
- PgBouncer can publish a database under another name than the server does. With the direct address only in `~/.gbrain/env`, `gbrain doctor` compared the two names, reported `connection: fail`, and `gbrain doctor --alert` exited 17. It now warns that it couldn't verify the address, and the alert stays clear. Two different names on one server, or behind Supabase's pooler, still fail. Reported by @DaCal90 (#13330).

Contributed by @DaCal90
