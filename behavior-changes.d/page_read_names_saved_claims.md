---
kind: add
---
get_page now says which rows of a page's Facts table are not your own notes. A claim an agent saved with remember lands in the table of the page it is about, so a sentence from someone else's transcript used to read as part of your page. The new saved_claims field lists the row numbers, who said them (text from outside, an agent, or you through your agent) and when they were saved. The page text, search results and stored facts are unchanged, and a page without such rows has no new field. fetch returns the same under metadata. The content_origin description of remember, put_page and capture also changed: text you pasted, forwarded or attached, such as a meeting transcript, is tool_output, and only what you say in your own words is user_said.
