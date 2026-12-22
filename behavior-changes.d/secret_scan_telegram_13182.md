---
kind: fix
---
The built-in secret scanner now detects Telegram bot tokens (rule telegram_bot_token): bare, in KEY=, JSON or Bearer form, and inside a /bot<token>/ API URL. They are redacted in transcript imports (Hermes chats included), retrieval output and `gbrain repair secret-spans`, and `gbrain sources push` refuses a file that holds one. A Bearer or unquoted KEY= value written as <id>:<secret> is now redacted whole; before, it was missed or only the part before the colon was redacted. Pages imported earlier are not rewritten. `gbrain doctor` asks once for a fresh `gbrain transcripts audit-secrets` run (read-only, no model or network calls), which lists the pages that still hold a token; revoke such a token with BotFather, then redact the page with `gbrain repair secret-spans`.
