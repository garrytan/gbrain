---
kind: fix
---
Search and query no longer add a search_filter_hint notice telling the agent to repeat the search restricted to a page type when the query only contains that type's word inside an identifier, such as source_id, note_id or GBRAIN_SOURCE_BOOST. An underscore now joins a word, as it already did for the date hint. A type name written on its own, in the plural, with spaces or hyphens, or with its own underscores (agent_action) is hinted as before. Such a query can now get the date hint, or the note that the top results are almost all one type, where the type hint used to come first.
