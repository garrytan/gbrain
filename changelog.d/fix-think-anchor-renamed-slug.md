**`think --anchor` and `think --take` follow a renamed page's old slug, as `get` does.**

### Fixed
- The anchor was read by exact slug: after a rename, the old slug gave `ANCHOR_PAGE_NOT_FOUND`, no anchor page in the prompt, no graph walk and a system prompt centered on a slug no page has, and `--take` failed with `page_not_found` after printing the answer. The anchor now resolves through the slug alias in the think's scope and visibility.
