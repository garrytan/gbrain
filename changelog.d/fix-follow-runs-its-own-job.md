**`gbrain jobs submit --follow` runs only the job you submitted.**

### Fixed
- `gbrain jobs submit <name> --follow` and `gbrain doctor --remediate` ran everything already waiting in the queue first, including paid work such as facts extraction that was held back for later. They now run only the job they submitted and its children, and leave the rest waiting. (#12400)

<!-- behavior-change: follow_runs_own_job_12400 -->
