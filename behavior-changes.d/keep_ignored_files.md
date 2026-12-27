---
kind: fix
---
Updating a Git checkout (`gbrain sync`, `gbrain git commit-push` and its `--pull`, `gbrain sources refresh`, `gbrain sources reset-upstream`, `gbrain upgrade` of a source clone) stops when an incoming commit holds a file where this machine has its own file that Git does not track (ignored, or in a sparse checkout any new one) with other content, instead of overwriting it. `gbrain git commit-push` then exits 27 with the commit pushed and the file named under `blocked_files.local_only`; a script that treats every non-zero exit as "not pushed" should read `outcome`. Move or rename the file and run `gbrain git commit-push --pull`.
