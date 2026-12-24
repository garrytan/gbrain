---
kind: breaking
exception: data-loss
---
`gbrain forget <id> --purge --yes` now also needs `--expect <revision>`. Run it with `--dry-run` first, show the user everything it lists, and use the command it prints. Without `--expect`, or if anything it would delete changed since that dry run, it exits 3 and deletes nothing. A script that purged with only `--yes --request-id` must add it.
