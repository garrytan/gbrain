---
kind: fix
---
A whole-page save (put_page, put_pages, capture) that brings its own Facts table no longer removes facts someone added to the page with remember or by editing its file, unless the writer had those facts in front of it. They go back into the table and the reply lists them in facts_kept with the command that removes each one. A page saved again without a Facts table now drops the automatic facts whose text is gone. Facts already retired or left over by earlier saves are not changed. To remove an added fact for certain, run gbrain forget <id> or delete its row in the page's file.
