**`gbrain embed <slug> --background` embeds the page you named.**

### Fixed
- `gbrain embed <slug> --background` printed a job id, but the job had lost the page name and always failed, so the page stayed without embeddings. The job now carries the page, and two pages get two jobs. `gbrain embed --background` without a page or a flag is refused at once instead of queueing a job that can't run. Supersedes #15023. Contributed by @Barack-zero-to-one.
