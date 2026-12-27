---
kind: fix
---
`gbrain delete <slug> --purge` of a page made from an email thread, event, contact, meeting or GitHub item now keeps that item out of the brain when it changes or is renamed at its source; before, only its old text was kept out. The sync says when it skips one. To let it back in: gbrain pages unpurge <slug>.
