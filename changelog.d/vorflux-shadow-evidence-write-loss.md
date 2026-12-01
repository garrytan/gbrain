**A recall score the shadow child cannot save now marks the evidence epoch as missing, instead of leaving a smaller sample with no sign that a score was lost.**

### Fixed
- When the shadow child could not append a vector recall score (a disk error, or a file standing where the recall folder belongs), the score was dropped and the epoch's recall@10 was read from the scores that remained, with nothing to say one was lost. The child now writes a loss record for that epoch (`recall_append_failed`, followed by the error code when there is one), so `gbrain engine shadow status` reads `evidence missing (<reason>)` and the swap plan reads criteria 2 to 6 as missing until a reseed opens a new evidence epoch.

<!-- behavior-change: shadow_evidence_missing -->
