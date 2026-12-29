---
kind: fix
---
gbrain access apply now counts deleted pages among the pages a change opens, with a deleted number in its JSON, because restoring one brings it back as open as the rest of its folder. gbrain repair hidden-derived-pages now also holds a page made from a note whose purge you ordered but gbrain refused because the note was already in the trash or gone; --slug brings it back.
