---
kind: default
---
`gbrain sources push`, the automatic backups after a turn, and `gbrain bootstrap` no longer refuse a repository that is public or can't be checked. You get one warning per repository and the backup goes on. A backup that was stuck for this reason goes out with the next push, so if you use a public repository and don't want your workspace there, make it private first. Imported iMessage days still stay out of a repository known to be public, also when they are already committed. `push.allow_unverified_remote` now turns off the check and its warning.
