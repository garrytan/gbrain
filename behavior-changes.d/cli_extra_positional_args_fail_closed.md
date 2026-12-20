---
kind: fix
---
CLI operation commands and gbrain recall now exit 2 with invalid_params when given unexpected extra unquoted positional arguments, instead of silently dropping trailing words and truncating writes (for example gbrain remember My partner is called Alice) or narrowing lookups (for example gbrain whois Alice Example). Wrap multi-word values in quotes, or pass flags on commands that take no positional arguments. Plain gbrain skills, gbrain skills list and gbrain skills list --json continue to list skills.
