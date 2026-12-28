---
kind: add
---
An installed skill can now say which gbrain propose jobs it does, with a gbrain_jobs list in its SKILL.md front matter (signal, a one-line job, what it requires: gmail, calendar or transcripts, and optionally its own minutes per unit). After you rebuild the skill index (gbrain skills index build), a skill that declares a job, and whose requirements your brain meets, is named for that job ahead of the word match. Its own minutes are shown as an estimate beside gbrain's and never change the ranking, and an install line is never shown. A skill without the field works as before. gbrain skills check lists any entry it cannot use.
