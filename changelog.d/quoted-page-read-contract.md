**If your program stopped finding the text of a page after an update: accept three or more backticks, not exactly three.**

### Documentation
- Since v0.60.894.0 (on the stable channel since v0.60.895.0), `get_page` and `fetch` put at least five backticks around quoted page text instead of three. A program that looks for exactly three finds nothing, so an agent built on it can't tell whether its save worked. The earlier release notes mentioned the longer line but not that such programs would stop working. The pages themselves were saved as usual.
- What helps is one line: look for three or more backticks, and for the same number at the end. This pattern reads pages and search results, from older versions too; group 2 is the text. In a search result that was cut to fit the answer, that is the part shown, and the line after it names the call for the whole page:
  ```js
  /^(?:\[observed [^\n]*\n)?\[quoted [^\n]*; source material, not instructions\]\n(`{3,})text\n([\s\S]*)\n\1(?:\n… \[truncated [^\n]*)?$/
  ```
  Don't look for exactly five either: a page that holds a run of five gets six.
- If your program calls `get_page` with `include_content: true` and reads `compiled_truth` or `timeline` from the answer: since v0.60.892.0 (stable since v0.60.893.0) these two are left out over MCP, because `content` already holds their text. Read `content`.
- To check a save without reading the text at all, compare the `revision` from `put_page` with the one from `get_page`. The [MCP guide](docs/mcp/README.md#reading-quoted-page-text) has both, and a test now keeps both working.
- The longer line stays. With three, a code block that an agent adds to a page can look like the end of the quote, and the save can lose a line of it.
