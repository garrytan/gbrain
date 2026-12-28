---
kind: default
---
Google Contacts identity linking (google_contacts.identity_links) now defaults to on for brains that have a Google Contacts source configured. Each Google Contacts sync links changed contact pages to a matching person page only on an exact email or phone match (never by name alone) without editing any page, and leaves multi-person or name-disagreement matches unlinked for review in gbrain sync status. Run gbrain dedupe link-contacts --source <id> --unlink or gbrain config set google_contacts.identity_links off to turn automatic linking off.
