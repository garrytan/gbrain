---
kind: fix
---
On a brain with several members, a member's credential can no longer take other readers away from an existing page with put_page: dropping someone from readable_by, naming readers on a page that named none, and making a page private (also by a type that is private by itself, such as question or atom) are refused with readable_by_invalid. It may still add readers, take itself out and choose the readers of a page it creates. The owner's credential, the local CLI and a member in a source bound to that member change readers as before. If a member should be able to do more, change the readers on the brain host.
