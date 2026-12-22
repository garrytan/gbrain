---
kind: action
---
If you use pinned questions about pages longer than about 250 words, refresh those once with gbrain questions refresh <id> --full (gbrain questions list shows the ids; each refresh is one paid model call). Until now a refresh read only the first 1,500 characters of a page, so a correction added further down could be missed and the old answer was published again as fresh. An answer that went wrong this way stays fresh until its page changes again or you refresh it. From this version a refresh reads the parts of a long page that bear on the question, and always the passage that contradicts the current answer.
