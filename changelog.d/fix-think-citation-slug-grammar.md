**`think` reads the citation markers of pages whose slugs have dots, underscores, colons or non-Latin letters.**

### Fixed
- The `[slug]` and `[slug#row]` marker regex kept the ASCII slug shape from before #3417. When the model left the structured citations empty, every citation of a page such as `people/张伟`, `notes/v1.0.0` or `notes/q3_review` was lost, and a structured citation of one drew a false `CITATIONS_STRUCTURED_NOT_INLINE` warning. The regex is now built from the page slug grammar.
