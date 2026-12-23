---
kind: default
---
GBrain no longer pushes a page into the conversation when a last name is its only match, because a last name alone says too little about whom you mean. This covers Claude Code, Codex, OpenCode, OpenClaw, gbrain watch and volunteer_context at their default settings. A page is still pushed when the conversation gives the full name or an alias, so add a last name to a page's aliases if you usually use it for that person. Looking someone up by last name, for example with gbrain entity, works as before, and an explicit lower min_confidence such as 0.5 still returns last-name matches. To push them everywhere again, set "retrieval_reflex_surname_push": true in ~/.gbrain/config.json or export GBRAIN_RETRIEVAL_REFLEX_SURNAME_PUSH=1.
