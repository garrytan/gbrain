---
kind: fix
---
The conversation archive no longer copies sessions that ran in the folder of a source you took out of default search (--no-federated, gbrain sources unfederate, or an archived source) into an archive that default search reads. Claude Code deletes its own session files after 30 days, so if you want to keep those sessions, archive into a source that is out of default search too: gbrain config set transcripts.archive.source <id>. Days archived earlier stay until you delete them; the run names them. Also, gbrain dream and the autopilot no longer store a registered source's files a second time when they run on a folder above or inside it, or on an archived source's folder. Pages stored that way earlier stay and are no longer updated.
