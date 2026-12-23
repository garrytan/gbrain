---
kind: default
---
Page writes from the command line reach Git before the command exits. On a managed brain with Git durability on, a gbrain command that saves pages now commits and pushes them itself when no gbrain serve, jobs or autopilot runs on that host. Until this version they waited in a queue that only those processes emptied, so on a brain used from the command line alone the last pages stayed uncommitted. A command can therefore take a few seconds longer, at most 10, and it says on stderr when something has not reached Git yet. Turn commits off for a source with gbrain sources writer git-durability <source> --disable. gbrain lint --fix also no longer changes files in a clone added with sources add --url on an unmanaged brain or in a read-only mirror; it only reports there.
