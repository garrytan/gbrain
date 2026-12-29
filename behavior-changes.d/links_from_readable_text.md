---
kind: fix
---
Graph links, their context and mentions now come only from the text a page's readers get. A link inside a private or withdrawn fact, or in the takes table, no longer becomes a graph link, for you as well; put it in the page's own text if everyone who reads the page may see it. Links already stored are rebuilt by the next background pass over stale pages, or at once with gbrain extract --stale.
