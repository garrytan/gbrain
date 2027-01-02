---
kind: breaking
exception: revert
---
`gbrain sources push`, and the push the session hooks start, put the work of whatever branch is checked out on the remote's default branch again, as in 0.60.897.0 and before. 0.60.898.0 pushed to the checked-out branch (#15145), and after some Git steps in a cloud session the notes were pushed nowhere and went with the machine. If you want work to stay off the default branch, keep it in a folder that the session hooks don't push, or name the branch: `gbrain sources push --path <folder> --branch <branch>`. The code `push_branch_unpublished` is gone.
