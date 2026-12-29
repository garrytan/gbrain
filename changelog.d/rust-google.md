**On the opt-in Rust engine `gbrain sync` keeps pages for your Gmail threads, contacts and calendar events.**

### Added
- With `"engine": "rust-next"`, `gbrain google connect` connects a Google account and `gbrain sources add <id> --kind google --account <email>` makes a source for it that only you read. `gbrain sync` then saves a page for each thread, contact and event and keeps it up to date. What you write on such a page, its tags, dated entries and private mark stay, and a page you delete isn't made again. `--redact-credentials` leaves codes and passwords in mail out. It doesn't run by itself on that engine yet.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently; it refused them before -->
