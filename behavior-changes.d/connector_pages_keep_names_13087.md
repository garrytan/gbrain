---
kind: action
---
A Google Calendar event, Google contact or Apple contact that is renamed or rescheduled now keeps the page it has, with everything added to it, instead of moving to a new page. So the date in a calendar page's name can be an old one. A script that finds meetings by the date in the name should use `gbrain list --where event_date=2026-12-22 --source-id __all__ --json` instead. Calendar pages saved by an older version may have no `event_date` yet; `gbrain sync --source <id> --full` adds it to every event Google still lists in the sync window. Pages an earlier version already moved stay where they are, and changing a source's contacts directory now applies to new contacts only.
