---
kind: fix
---
The built-in secret scanner now detects and redacts decryption keys carried in the URL fragment of password-manager share links (1Password, Bitwarden Send, Proton Pass, Keeper One-Time Share and Yopass) while keeping the host and route readable, across `sources push`, write screening, transcript imports (including bare session echoes), and `gbrain repair secret-spans`. `gbrain doctor` asks once for a fresh `gbrain transcripts audit-secrets` run (read-only, no model or network calls) so already-imported conversation pages holding an unredacted share link are listed as affected.
