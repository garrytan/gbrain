**Search and query stop telling an agent to filter to a page type when the query only contains that type's word inside an identifier such as `source_id`.**

<!-- behavior-change: filter_hint_snake_case_identifiers -->

### Fixed
- A `search` or `query` containing a snake_case identifier such as `source_id`, `note_id` or the environment variable `GBRAIN_SOURCE_BOOST` got a `search_filter_hint` notice saying the query names the page type "source" (or "note"), with a next step to repeat the search restricted to that type. An agent that follows it drops the pages that actually answer the question. An underscore now joins a word, as it already did for the date hint, so an identifier is no longer read as a type name. A type written on its own, in the plural, with spaces or hyphens, or with its own underscores (`agent_action`) still gets the hint.
