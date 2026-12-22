---
kind: fix
---
Conversations that match an exclusion are now kept away from atom extraction as well as synthesis: transcript files, meeting transcripts and imported conversation pages. The built-in words medical and therapy are always excluded, and your own dream.synthesize.exclude_patterns adds to them instead of replacing them; to turn a built-in word off, name it in dream.synthesize.disabled_default_exclusions. If that list or cycle.extract_atoms.budget_usd cannot be read or is not valid, these steps send nothing and the run says how to correct it. Atoms made earlier from such conversations stay until you remove them.
