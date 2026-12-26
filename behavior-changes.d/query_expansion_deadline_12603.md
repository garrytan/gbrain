---
kind: fix
---
With search.expansion on, a query now waits at most 10 seconds for the expansion model and then searches the original words, with a note on stderr. Before, a provider that did not answer made gbrain query fail after 180 seconds with no results. If your expansion model is slow, for example a local model that loads on first use, set GBRAIN_AI_EXPANSION_TIMEOUT_MS to a higher number of milliseconds.
