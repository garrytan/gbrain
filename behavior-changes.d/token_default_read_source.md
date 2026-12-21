---
kind: add
---
An access token that is granted several sources can now keep reads that name no source in its write source: `gbrain auth rescope --token <name> --default-read write-source`. A call that passes `source_id` or `source_ids` still reads any granted source, and `source_id: "__all__"` reads all of them. Every existing token keeps reading its whole grant until you set it.
