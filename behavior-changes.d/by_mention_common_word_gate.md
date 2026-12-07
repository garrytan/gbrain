---
kind: default
---
Plain-text auto-mentions now suppress single-word common English words, stopwords, punctuated words, pure numbers, and built-in DEFAULT_IGNORE_LIST names even when capitalized or when a page with that exact title exists. Opt individual single-word names back in with gbrain config set mentions.allow '["name"]'. Explicit wikilinks, markdown links, manual add_link edges, and multi-word aliases are unchanged. To clean up existing noisy plain-text auto-mentions in bounded batches, preview with gbrain repair prune-noisy-mentions and apply with --apply.
