---
important: security
---
**Member facts and enforced member mode follow the same rules as reads.**

### Fixed
- `extract_facts` compares a new fact only with facts its caller can recall, so what a member says is saved and the member can recall it. A private fact that a member repeats is saved again each time. The owner's commands and connections compare with every fact, as before, and so do facts taken from pages and transcripts.
- With `GBRAIN_ENFORCED_MEMBER` set, `put`, `sync` and every other command that names a source use the same source rules as reads and answer `target_not_readable` for any other source. `put --file` takes a file that fits one request (24 MiB) under this mode.

<!-- behavior-change: member_writes_land -->
