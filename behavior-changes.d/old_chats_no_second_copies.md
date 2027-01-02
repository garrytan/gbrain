---
kind: fix
---
gbrain connectors sync chatgpt|claude and gbrain transcripts ingest of an official ChatGPT or Claude export no longer save a conversation a second time when a page from another program's older export already holds it. The page is found by the provider's conversation ID, or by title, day and first messages together, in any source of the brain. New messages are added at the end of that older page (gbrain revert takes them back). A conversation that only looks like an older page is not saved until you decide: gbrain connectors status <provider> lists it, and gbrain connectors sync <provider> --same <ID,ID> or --as-new <ID,ID> settles it.
