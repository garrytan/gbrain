---
kind: fix
---
gbrain config unset --pattern now removes the keys kept in ~/.gbrain/config.json as well as the database rows, the same keys the single-key unset removes. A pattern covering embedding_disabled now really turns embedding back on, where before it deleted the database row, reported success and left the file copy saying true. Patterns covering self_upgrade.*, file-plane keys such as backup.check_enabled, or consent.preapprove.* now remove them instead of answering that no key matches. On a mounted brain the host's file is not touched, as before.
