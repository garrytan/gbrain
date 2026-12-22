---
kind: fix
---
On a brain without managed persistence, a fact extraction that is still waiting now only counts for the version of the page it was queued for. If you save the page again before the job runs, for example with gbrain sync --no-extract or gbrain import, the job ends as superseded and nothing is sent to the paid model. Before, the job sent the newer text. Fact extractions still waiting from a version before v0.60.880.0 don't say which version of the page they were for, so they end as superseded too. Your pages are unchanged and you don't have to do anything: each page is offered again the next time it changes. To extract one now, run gbrain jobs submit facts-absorb --params '{"slug":"<slug>"}'.
