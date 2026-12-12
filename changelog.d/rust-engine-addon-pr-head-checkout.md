**The required Rust addon check on a pull request now tests the pull request's own commit, not a merge of it with master.**

### Fixed
- The required Rust addon check used to check out GitHub's temporary merge of the pull request into master, so a change that only worked because of something already on master could pass. It now checks out the pull request's head commit (and the pushed commit on a push to master), in both checkout attempts, and a new step fails the job when the checked-out commit is not the one under test.
- Because the check now tests the pull request's own files, a branch cut before master added one of the check's test files fails early with a message that names the missing file and says to merge master into the branch. A pull request event with no head commit also fails instead of falling back to the merge.
