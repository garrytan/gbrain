**Prevent unresolved or held session transcripts from blocking healthy sessions during maintenance sweeps.**

### Fixed
- Freeze unresolved SessionEnd-first sessions over the running serve IPC so sessions that never ran a prompt turn still record their source instead of staying held as unresolved.
- Pre-classify held, conflicted, and inactive-writer corpus files before filling each sweep batch and save a machine-local scan hint under the local run directory so large backlogs of held files never starve healthy transcripts.
- Validate session records and progress sidecars across all session segments before freezing, recheck dream outputs under the claim lock, and defer source snapshot reads until an unfinished transcript is present.
