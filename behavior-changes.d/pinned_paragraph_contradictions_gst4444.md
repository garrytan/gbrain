---
kind: add
---
Pinned answers now cite the paragraph each sentence used, so an edit elsewhere on a cited page no longer makes the sentence stale; answers written before this release cite whole pages until their next refresh. A sentence whose evidence is unchanged but which a newer note or fact in its scope contradicts now reads stale with the reason contradicted and lists the conflicting citations, and its next refresh recomputes the answer in full. Two zero-LLM reads are new: gbrain conflicts <slug> (MCP find_conflicts) lists where your notes and facts give an entity's attribute different values, and gbrain entity-timeline <slug> (MCP entity_timeline) lists its dated events in order, each with page, paragraph or fact citations.
