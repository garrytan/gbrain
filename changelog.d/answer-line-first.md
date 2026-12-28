**Search and recall now show the passages of a page that match your question, not only the chunk the page was found by.**

<!-- behavior-change: matching_passages_shown -->

### Changed
- `search`, `query` and `recall` show, from each page that matches, the paragraphs that match the question best. Before, a row held the one chunk of about 3,000 characters that ranked the page, and the line with the answer often stood in another chunk of the same page. On 293 questions over three sets of long chats, the text an agent got from `recall` held the answer 237 times instead of 176, and from `search` 254 times instead of 205.
- A row says how many more passages of its page match (`more_matches`), and a line after the rows gives the `get_page` call that reads the page whole.
- `recall` answers over MCP are less than half as long on long pages (median about 9,900 characters instead of 21,600). An answer holds 8 pages, more when they are short, and names the rest with the call that returns them; `limit` still sets another number.
- The CLI's one-line previews in `gbrain search`, `query` and `recall --query` print the passage that matches.
- This replaces the matching section that long pages got by default. `gbrain config set search.long_page_unit section` brings that back exactly; a value you had set is kept.

### Docs
- `synthesize`: says that it makes its own model call on gbrain's key, what that cost in a test, and that an agent's own cost total leaves it out.
