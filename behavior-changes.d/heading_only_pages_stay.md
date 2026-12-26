---
kind: fix
---
The nightly facts phase of gbrain dream (extract_facts) keeps a top-level page with no text under its heading, and its file, when the page's title, its first heading or the heading above its facts says something other than the page's own name that the matching page does not say. It used to move the facts to the matching page and delete the page and its file. The page's facts stay on it too, and the phantom audit log records not_phantom_has_residue with the reason. To fold such a page in, move its text to the other page yourself; the next run then merges it as before. Pages that hold only a name are still merged.
