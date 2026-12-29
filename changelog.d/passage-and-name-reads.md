**Passages in search results keep saying whose words they are, and a fact taken from a private page stays in the database when you correct it.**

### Fixed
- `search`, `query` and `recall` show the passages of a page that match your question. Each passage now carries the trust marks of the page and of the table row it was cut from, and the tool calls of imported chats are summarized before the cut, as they are when a whole part is shown. Contributed by @DaCal90.
- In a source kept in Git, a private fact that corrects one taken from a private page is saved in the database only, like the fact it corrects. A held one that you release is, too. When the page these facts are about is renamed and gets a new title in one commit, they follow it. Contributed by @DaCal90.
- With `min_trust` (or `trust.read_policy: filter`), the pages that say which names belong together are read under the same limit as the results. Contributed by @DaCal90.
