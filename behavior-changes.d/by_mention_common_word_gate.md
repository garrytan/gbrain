---
kind: default
---
The mention gazetteer (plain-text auto-mentions, typed NER extraction, and meeting-timeline entity mentions) now suppresses single-word common English words, stopwords, punctuated words, pure numbers, and built-in DEFAULT_IGNORE_LIST names even when capitalized or when a page with that exact title exists. Opt individual single-word names back in with gbrain config set mentions.allow '["name"]'. Explicit wikilinks, markdown links, manual add_link edges, and multi-word aliases are unchanged. To clean up existing noisy plain-text auto-mentions in bounded batches (leaving typed_ner and explicit links untouched), preview with gbrain repair prune-noisy-mentions and apply with --apply.
