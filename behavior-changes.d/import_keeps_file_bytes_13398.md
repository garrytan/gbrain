---
kind: fix
---
gbrain sync and gbrain import no longer rewrite your notes. Earlier versions wrote each imported note back in gbrain's own form, which dropped comments, leading zeros, date formats, indentation and Windows line endings, even when nobody had edited the note. The brain keeps the text it read for 30 days after an import, or 7 days on a very large brain. To get it back, tell your agent to follow "Get back text an older version changed" in docs/guides/multi-source-brains.md. Do it soon, because that text is deleted afterwards.
