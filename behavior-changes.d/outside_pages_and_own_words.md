---
kind: default
---
Agents now see more clearly what is your own word and what came from outside. get_page returns from_outside before the text of a page that came from outside, such as a transcript a connector brought in, and fetch returns it under metadata. Something you told an agent reads "you told your agent this" instead of "you told your agent this (not yet confirmed)", so a script that matches the old label has to match the new one; the trust tier is still agent_written. A page or claim from outside in one of your own sources reads precedence external instead of curated; run gbrain sources set-precedence to set another class for a source. The content_origin description of remember, put_page and capture counts a pasted text you say you checked as user_said.
