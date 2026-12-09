---
kind: fix
---
Standalone binary self-update via gbrain upgrade now exits with code 1 when the download or integrity check fails, and skips downgrades on the alpha channel when the installed binary is already newer than the latest published release.
