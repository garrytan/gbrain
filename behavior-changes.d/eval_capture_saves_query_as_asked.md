---
kind: default
---
Searches captured for replay (`eval.capture`, off unless you turned it on) are saved as you asked them. Before, emails, phone numbers, card numbers and tokens in the query were replaced with `[REDACTED]` first, and the original was not kept; rows captured earlier stay as they are. Set `eval.scrub_pii` to `true` to keep the old replacement. The skill optimizer's memory file and proposed scripts are saved as written too, and the receipt's `opt_memory` no longer has `blocked`.
