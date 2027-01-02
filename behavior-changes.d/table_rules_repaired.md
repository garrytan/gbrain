---
kind: fix
---
GBrain now checks that its ten main tables still have their primary key, defaults and links to other tables, and puts back what is missing when it brings the schema up to date, which every upgrade does. Only a table that was once copied and swapped by hand is affected. Saving waits while a table is repaired (about 40 seconds for two million timeline rows on a fast disk). No row is deleted: rows of pages that no longer exist, and timeline entries that had been taken out of their page, are kept in the database table gbrain_repair.set_aside. `gbrain doctor` names a table it could not repair, and `gbrain repair table-rules` shows what is missing.
