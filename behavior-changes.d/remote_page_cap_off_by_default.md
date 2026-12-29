---
kind: default
---
A remote search or query without limit no longer stops at three pages found by meaning, because that hid the page ranked fourth or fifth. It returns as many pages as fit in one answer, best ranked first. To keep the old ceiling, run gbrain config set search.remote_page_cap 3. A value you already set still applies, and it now also counts pages that matched only some of the question's words.
