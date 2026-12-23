---
kind: fix
---
Forgetting or purging a fact no longer takes another fact with it that differs only in a sign, such as "margin was 12%" when you forget "margin was -12%". A minus before a number, <, >, $, % and the mark between two numbers now count. Everything forgotten or purged before this version stays forgotten with either sign, because gbrain did not record which one was meant. gbrain delete <slug> --purge no longer stops with purge_similar. If several gbrain servers share one database, upgrade all of them: an older one still treats both signs as one fact, and it fails with storage_error, changing nothing, when asked to forget a fact whose opposite was already forgotten.
