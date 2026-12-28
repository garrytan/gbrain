---
kind: fix
---
When the database stops a save or a delete because it takes too long, gbrain pauses and tries it again, up to five more times. During such a pause, later saves of other pages now go ahead instead of waiting for all of the tries. A later save of the same page, sync, grouped saves, remember and forget keep their place, and an interrupted save still ends as write_interrupted after its last try.
