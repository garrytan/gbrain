---
kind: fix
---
remember without valid_from now dates the fact by the day stated in provenance, when it states exactly one valid day that is not in the future. Before, such a fact had no event date (or the date of its page), so event-time windows (recall since) left it out. The date is written to the facts row and to the valid_from cell of the page's facts table. A stated valid_from still wins, and existing facts are not changed.
