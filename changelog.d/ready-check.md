**A finished change now runs the tests most related to it before it joins a merge group.**

### Changed
- `ready-check.yml` merges a finished pull request into current `master`, runs each changed test file 10 times and then the 60 minutes of tests most related to the change once. A test that also fails on plain `master` doesn't count against the change. It is started by hand or by the merge lane, and it is not a required check.
- A push to a pull request runs each changed test file once instead of 10 times.
