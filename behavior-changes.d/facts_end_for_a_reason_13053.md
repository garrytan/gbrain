---
kind: fix
---
get_page returns quoted page text to agents in a fence of at least five backticks instead of three, so a code block an agent adds keeps its closing line and the facts below it stay. A save that puts a page's shared facts table inside a code block now holds the facts for you to decide instead of ending them. When a page states a fact that was saved before the page existed, the page's row takes over that fact instead of storing a second copy, so correcting the row corrects the fact.
