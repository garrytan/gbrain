**The required Rust addon check on a pull request now tests the pull request's own commit, not a merge of it with master.**

### Fixed
- The required Rust addon check used to check out GitHub's temporary merge of the pull request into master, so a change that only worked because of something already on master could pass. It now checks out the pull request's head commit (and the pushed commit on a push to master), in both checkout attempts, and a new step fails the job when the checked-out commit is not the one under test.
