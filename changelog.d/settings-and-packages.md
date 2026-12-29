---
important: security
---
**Two safety settings accept every spelling of "on", and a skillpack holds only its own files.**

<!-- behavior-change: safety_settings_and_skillpack_files -->

### Fixed
- `import.require_configured_root` and `search.mcp_keyword_only` are on with `yes`, `on`, `1` and `TRUE` too, like GBrain's other switches. Until now only `true` worked.
- `gbrain skillpack pack` leaves hidden files such as `.env` out of the tarball and names them. `.gitignore` goes in as before.
- A skillpack from Git with a link that points outside the pack is refused before anything in it is read. The message names the link.
- `gbrain schema use` and `gbrain schema downgrade` change only the schema pack in `config.json`. Your database address and keys from the environment are no longer written there.
- `gbrain publish --password <password> <page>` publishes the page, whatever the order, and `--password=<password>` works too. Without a password, `--password <page>` makes one and prints it.
- `gbrain decide enable --recommended` asks unless it changes nothing: also before it allows a kind of text you turned off, or names a provider that other slots wait for.
- `gbrain init --help` says what `--key` is: an OpenAI key, not a Supabase key.

Contributed by @DaCal90
Contributed by @Barack-zero-to-one
