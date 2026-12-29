---
kind: fix
---
Links typed `invested_in` only because a page linked to, or named, a "portfolio" page become plain mentions; an investment stated in the text keeps its type. After the upgrade every page re-extracts its links once, brain-wide and without model calls: the regular cycle does it 30 minutes per run, and `gbrain extract --stale --catch-up` finishes it in one run on the brain host. Until that is done, "who invested in X" may still show the old links.
