**Password-manager share links carrying decryption keys in the URL fragment are now detected and redacted by the built-in secret scanner.**

<!-- behavior-change: secret_scan_share_links_10896 -->

### Security
- Added host-anchored `password_manager_share_link` rules for 1Password, Bitwarden Send, Proton Pass, Keeper One-Time Share, and Yopass share links so the URL fragment decryption key is redacted while preserving the host and route context (#10896).
- Kept non-secret URLs, Bitwarden Vault navigation routes, documentation placeholders, and unrelated hosts untouched with bounded linear-time patterns and key validation.
- Bumped `TRANSCRIPT_SECRET_AUDIT_VERSION` to 8 so `gbrain doctor` prompts once for a fresh read-only `gbrain transcripts audit-secrets` check across previously imported conversations.
