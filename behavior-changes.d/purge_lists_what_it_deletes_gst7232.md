---
kind: breaking
exception: data-loss
---
`gbrain forget <id> --purge --dry-run` now lists every fact, take, held write, open loop, table row and linked timeline entry it would delete, also from the kept copies of deleted pages, the pages it would edit and the kept copies it would cut the fact's words out of. Show the user that list before you run the command it prints, because a fact that differs only in capitals or punctuation, such as `5ms` next to `-5ms`, goes too. The printed command names the brain and the source. If anything it would delete changed since the dry run, it exits 3 and deletes nothing. With a running gbrain server older than this version, the purge is refused until you restart that server. A plain `gbrain forget <id>` with `--expected-revision` is refused, since it isn't a purge.
