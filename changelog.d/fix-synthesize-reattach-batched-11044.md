**Dream synthesize on a managed brain no longer slows down as the job history grows.**

### Fixed
- On a managed brain, each synthesize run looks up the finished jobs of transcripts it already synthesized so it can finish publishing their pages. It used to run one slow lookup per transcript, and each one read the whole job table, which took seconds per transcript on a brain with about a million jobs. It now runs one indexed lookup for all of them. Results are the same, and transcripts whose old jobs were pruned are still skipped as synthesized (#11044).
