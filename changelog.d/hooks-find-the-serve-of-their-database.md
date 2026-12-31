**Claude Code hooks find the running `gbrain serve` of a Postgres brain again when the two spell the database's address differently.**

### Fixed
- On a Postgres brain, hooks and `gbrain serve` met at a socket named after the text of the database URL. When the serve got its URL from `GBRAIN_DATABASE_URL` and the hooks read it from `config.json` with, for example, `?prepare=false` added, each looked for a socket the other never made: sessions started without GBrain's first help, and nothing said so. The socket and its secret are now named after the database itself: host, port, user, database name and the settings that change what a query sees. Connection options, a left-out default port, the case of the host, percent-encoding and the password no longer matter.
- Restart `gbrain serve` after the upgrade so that it makes the new name. Until then hooks and serve find each other as before: a serve also keeps the old name, and hooks try it second.
- Who may talk through the socket has not changed: it is private to your account and asks for its own secret, and two brains on one machine never share one.
