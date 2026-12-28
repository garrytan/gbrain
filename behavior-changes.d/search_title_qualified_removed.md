---
kind: breaking
deprecation: search_title_qualified
---
search.title_qualified is gone. A person or company named inside a longer question gets no extra raise; a question about its title still finds it. It was off unless you switched it on, and a retest in December 2026 showed that it did not make search clearly better. If you still have it on, search works without it and gbrain says so once; clear it with gbrain config unset search.title_qualified. No page or fact changes.
