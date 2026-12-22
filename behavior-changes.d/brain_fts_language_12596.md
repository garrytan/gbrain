---
kind: fix
---
A brain built with GBRAIN_FTS_LANGUAGE is now searched in its own language by every process, also one that does not set the variable, such as an MCP server, autopilot or a cron job. Those processes used English and missed words that were on the page. A variable that is set still wins. gbrain reindex-search-vector without the variable now rebuilds the index in the brain's current language instead of English; to switch a brain to English, run it with GBRAIN_FTS_LANGUAGE=english. A running gbrain serve reads the language when it starts, so restart it after changing the language.
