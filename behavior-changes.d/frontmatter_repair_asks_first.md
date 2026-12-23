---
kind: default
---
gbrain repair frontmatter and gbrain frontmatter validate --fix now show every line they would change and leave the file alone until you agree. For repair frontmatter, agreeing means running the preview with --include-ambiguous and applying the command it prints; the default mode no longer selects quoted values, null bytes or nested quotes. For validate --fix, agreeing means adding --yes; without it nothing is written and the command exits 1 while a change waits, so scripts that ran --fix alone need --yes.
