---
kind: fix
---
A fact you confirm (gbrain trust confirm) or save with remember now stays when the Slack message or meeting it came from is edited or deleted, when any page it was read from is deleted or purged, and when gbrain extract-conversation-facts reads the page again. A purge lists the confirmed facts it kept as kept_facts. When gbrain had already extracted the same fact from a page, remember now answers superseded with superseded_fact_id instead of duplicate: your fact replaces the extracted one. When a channel or meeting becomes private, a confirmed public fact that came from it still ends, as before; a private one and a remembered one stay.
