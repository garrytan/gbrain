**Writer status, sync status and job stats no longer read a brain's whole write history each time they are asked.**

### Fixed
- `gbrain sources writer status`, `gbrain sync status` and `gbrain jobs stats` counted open work, the last ten minutes or the last day by reading every request or job the brain ever finished. On a brain with a million finished writes, one status read went through several gigabytes while searches waited for the same disk. They now read only open rows and the time asked about. On a made-up brain with a million finished writes and 400,000 jobs, in 8 kB blocks: writer status 1,006,321 before and 2,814 after, sync status 151,929 before and 75 after, job stats 229,169 before and 16,928 after. The answers are the same.
- The list of writer versions in `gbrain sources writer status` still covers every request the brain keeps. On a brain with more than 5,000 of them, a running `gbrain serve` goes through all of them once after this update and then saves the answer once an hour; status reads add only what is new.
- A write that finished after its lost owner was released no longer shows up as a blocker in `gbrain sources writer status`.
- `gbrain sync status` no longer goes through every request to name the ones that hold back a sync's last step: 252,736 blocks before and 4 after on the same brain.
- After a sync, and when old checkpoints and paid-call records are cleared, GBrain found the page a record names by comparing its id as text, which can read every page of the brain. It now looks the page up by its id.
