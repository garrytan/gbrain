---
kind: fix
---
gbrain integrations show, status, and test now exit 2 with an invalid_params error when no recipe argument is supplied, and exit 1 when a recipe ID is unknown or ambiguous, while printing gbrain integrations list --json and an exact-ID example on stderr. Explicit --help and -h flags still exit 0.
