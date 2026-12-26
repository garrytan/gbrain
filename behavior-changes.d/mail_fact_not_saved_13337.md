---
kind: fix
---
A loops_extract job whose commitment was saved as an open loop but whose fact the person's page refused now returns status facts_not_saved instead of extracted, with a message and a facts_not_saved list that names each page and where its Facts table can't be read. The job still completes and is not retried, because a retry would pay to read the same mail again; repair the page, then save the fact with gbrain remember. An entry with a request_id is a fact that was still being saved when the job ended; check it with gbrain write-request. A fact you forgot stays out and is still reported as extracted. Scripts that read this job's result and test for status extracted should accept facts_not_saved as "the loops are saved, a fact is not".
