**Open threads now mark a commitment the assistant stated as `(assistant said)`, so it no longer reads as the person's own.**

<!-- behavior-change: open_threads_assistant_said -->

### Fixed
- An entity card's commitment thread built from a saved fact now carries the fact's speaker (`attributed_to`, an additive optional field on the `open_threads[]` entries of `entity` and `context_pack`). The `context_pack` "Open threads" lines, the `delta` "Thread updates" lines and the `gbrain entity` text prefix an assistant-attributed thread with `(assistant said)`, as the pack's fact lines already do. Before, one pack marked the fact under "Entity facts" and showed it unmarked under "Open threads". Threads from the user, from someone else or with no recorded speaker render as before.
