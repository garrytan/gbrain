---
important: security
---
**Telegram bot tokens pasted into a chat are now redacted on import and found by the secret audit and repair.**

<!-- behavior-change: secret_scan_telegram_13182 -->

### Fixed
- The secret scanner had no rule for Telegram bot tokens, so a token pasted into a Hermes chat was stored unredacted, `gbrain transcripts audit-secrets` did not list the page and `gbrain repair secret-spans` reported it clean. The new `telegram_bot_token` rule covers the bare token, assignments, JSON, `Bearer` headers and `/bot<token>/` API URLs in every lane that scans for secrets (#13182).
- A `Bearer <id>:<secret>` header and an unquoted `KEY=<id>:<secret>` value are now redacted whole. They were missed, or lost only the part before the colon.
- After `gbrain repair secret-spans` redacted a page, the audit could list it again because it read a marker such as `<REDACTED:github_token:ss_...>` as a new credential. Those markers now read as clean.

If the audit lists a page with `telegram_bot_token`, revoke the token with BotFather first, then run `gbrain repair secret-spans` on that page. Imported pages are never rewritten on their own.
