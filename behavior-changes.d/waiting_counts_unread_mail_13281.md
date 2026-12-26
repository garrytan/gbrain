---
kind: fix
---
gbrain waiting and open_loops no longer say "You are clean" while Gmail threads of the last 30 days were saved but not read for promises (the sync stopped, the day's amount was used up, no chat model key was set, or the job died). They now answer completeness "partial" with unread_mail, a count of threads per source, also on a brain without a chat model key. Nothing is read or paid for because of this; your agent can read the saved mail itself. With loops.extraction_enabled false nothing is counted.
