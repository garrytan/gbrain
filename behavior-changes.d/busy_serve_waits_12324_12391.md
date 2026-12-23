---
kind: fix
---
On a local PGLite brain, a gbrain command that finds the running gbrain serve in the middle of a long call now waits up to 60 seconds for it, or until its own --timeout when that is shorter. It used to fail after two seconds with "The local persistence owner is unavailable". A read that reaches its --timeout beside a running server now prints "gbrain <command> timed out." and exits 124, as it does without a server; it used to exit 1 and say that an acknowledgment was lost. Scripts that tell a timed-out read from other failures by its exit code can use 124 in both cases.
