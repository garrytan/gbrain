**Dream synthesize on a managed brain no longer reads the whole job history once per finished transcript.**

### Fixed
- On a managed brain, Dream synthesize uses one indexed lookup to find the finished jobs for transcripts it already synthesized so it can finish publishing their pages. This replaces the job-table scan it used to run for each finished transcript. The separate completion-history reads are unchanged. If `gbrain jobs prune` removes one of those jobs during the run, Dream leaves it out instead of failing or synthesizing the transcript again (#11044).
