**Writer status, sync status and job stats no longer read a brain's whole write history each time they are asked.**

### Fixed
- `gbrain sources writer status`, `gbrain sync status` and `gbrain jobs stats` counted open work, the last ten minutes or the last day by reading every request or job the brain ever finished. On a brain with a million finished writes, one status read went through several gigabytes while searches waited for the same disk. They now read only open rows and the time asked about. On a made-up brain with a million finished writes and 400,000 jobs, in 8 kB blocks: writer status 1,006,321 before and 2,814 after, sync status 151,929 before and 75 after, job stats 229,169 before and 16,928 after. The answers are the same.
- The list of writer versions in `gbrain sources writer status` still covers every request the brain keeps. The first read after this update goes through all of them once and saves its answer; later reads add only what is new.
- A write that finished after its lost owner was released no longer shows up as a blocker in `gbrain sources writer status`.
