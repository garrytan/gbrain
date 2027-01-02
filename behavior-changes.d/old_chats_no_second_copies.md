---
kind: fix
---
gbrain connectors sync chatgpt|claude and gbrain transcripts ingest of an official ChatGPT or Claude export no longer save a conversation a second time when a page from another program's older export already holds it. The page is found by the provider's conversation ID, or by title, day and messages together, in any source of the brain, and is never changed. Messages it lacks are saved on a page of their own that points to it. A conversation that only looks like an older page is not saved until you decide: gbrain connectors status <provider> lists it, and gbrain connectors sync <provider> --same <ID,ID> or --as-new <ID,ID> settles it. A conversation whose page was purged, in any source, stays out until gbrain pages unpurge.
