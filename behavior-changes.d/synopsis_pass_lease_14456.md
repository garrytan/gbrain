---
kind: fix
---
A synopsis pass on a segmented page now holds the page embedding lease for the whole pass. A second pass started on the same page waits until the first finishes and then pays for nothing, instead of taking over the first pass's remaining segments and making the first return a transient "page changed during the synopsis pass" error.
