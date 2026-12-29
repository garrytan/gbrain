---
kind: default
---
A page saved with an `access` or `confidentiality` value gbrain does not read as private (for example `access: personal`) no longer carries a `privacy_label_ignored` notice, and `gbrain doctor` no longer has that check. Who can read a page is unchanged: `visibility: private`, `readable_by`, folder rules and the recognized label values work as before. To list the pages that carry a label, run `gbrain list --where access=personal --json`.
