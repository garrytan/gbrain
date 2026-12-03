---
kind: default
---
gbrain doctor now defaults to a concise summary showing the headline scores plus failures and warnings only, instead of printing every passing and informational check. Pass --verbose to list all passing, informational, and skipped checks (gbrain doctor --only and gbrain doctor --json are unchanged). On a brain with embeddings disabled by choice (such as gbrain init --pglite --no-embedding), the doctor brain_score check no longer penalizes missing embeddings and instead scores the remaining active graph components out of 100. Also, skill_currency no longer claims to be running inside the gbrain repository when invoked from a global install outside a checkout.
