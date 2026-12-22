---
important: security
---
**Telegram bot tokens pasted into a chat are now redacted on import and found by the secret audit and repair.**

<!-- behavior-change: secret_scan_telegram_13182 -->

### Fixed
- The secret scanner had no rule for Telegram bot tokens, so a token pasted into a Hermes chat was stored unredacted, `gbrain transcripts audit-secrets` did not list the page and `gbrain repair secret-spans` reported it clean. The new `telegram_bot_token` rule covers the bare token, assignments, JSON, `Bearer` headers and `/bot<token>/` API URLs in every lane that scans for secrets (#13182).
- A `Bearer <id>:<secret>` header and a random-looking unquoted `API_KEY=<id>:<secret>` value are now redacted whole. They were missed, or lost only the part before the colon. `gbrain sources push` can now refuse a file for such a `Bearer` header too.
- Running `gbrain repair secret-spans` twice could damage a marker such as `<REDACTED:github_token:ss_...>`, after which `gbrain secrets restore` could not put the original back, and the audit could list a redacted page again. A marker is now never changed.
- `gbrain repair secret-spans` and a push that redacts secrets search other copies only for whole credentials. Text beside one (a `.`, a `/`, a URL path) could be taken for a second credential, and the same characters were then replaced in the page's older versions or the other unpushed files.

### Changed
- `gbrain repair secret-spans` now warns, on the preview and the apply, to replace each real credential where it was issued, and lists the copies it does not rewrite. They are page files and Git history, earlier backups and exports, write receipts, older versions of a large page, and an older version whose credential is no longer on the live page. The docs said retained page versions were never rewritten; inline ones are.
- `gbrain transcripts audit-secrets` offers that repair as a next step, with the `--rules` it needs, and says which hits need an edit instead.

### Action needed
- Run `gbrain transcripts audit-secrets` once after upgrading. If it lists a page with `telegram_bot_token`, replace the token with BotFather first: it was stored in readable form, and redacting the page does not make it safe. Then run `gbrain repair secret-spans` on that page. Imported pages are never rewritten on their own.
