---
kind: breaking
exception: security
---
On a brain with managed persistence, extract_entities now refuses a name that needs a new entity page with managed_extract_stub_unavailable, and saves nothing for that name or the names after it. There the new page, its lower trust level and a flagged timeline entry were separate saves, so a refusal between them could leave a page without its timeline entry or at the wrong trust level. Create the page with put_page, then run extract_entities again: a name whose page already exists gets its timeline entry and backlink, and names saved before are updated, not copied. This refusal stays until a managed brain saves each name as one write.
