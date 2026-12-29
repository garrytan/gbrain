---
important: security
---
**Nightly work now keeps to the source a folder belongs to.**

<!-- behavior-change: archive_and_cycle_keep_to_the_source -->

### Changed
- The conversation archive leaves out sessions run in the folder of a source you took out of default search (`--no-federated`, `gbrain sources unfederate`, or an archived source), unless the archive itself is out of default search too. To keep them, choose such a source: `gbrain config set transcripts.archive.source <id>`. The run says which sources it left out, and names days it archived earlier.
- `gbrain dream` and the autopilot no longer store the files of a registered source a second time when they run on a folder above it, inside it, or on an archived source's folder. Your other notes in the folder still sync.

Contributed by @DaCal90.
