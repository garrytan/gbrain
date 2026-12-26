**Search stays quick on a large Postgres brain when the query has a Korean, Japanese or Chinese word.**

### Fixed
- The saved-facts match no longer runs the visibility and withdrawal checks on every saved fact when a query holds a CJK word of three or more characters. It picks the facts that share a word first. The same facts come back in the same order.
