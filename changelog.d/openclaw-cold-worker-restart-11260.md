**Skill suggestions in OpenClaw come back faster after a gateway starts on a busy machine.**

### Fixed
- The OpenClaw skill plugin took three missed turns as a sign that its background worker was stuck, also while that worker was still loading. It then stopped the worker, waited a second or more and started over, so on a busy machine several quick turns after a gateway start could keep suggestions away for a long time. A worker that is still loading is now left to finish. One that never finishes, or hangs later, is still replaced. (#11260)
- To get the fix, rerun the `gbrain setup openclaw` command you installed with, with the same flags, and restart the OpenClaw gateway once. `gbrain doctor` reminds you while an older plugin version is installed, and now says what that version is missing.

### For contributors
- The two tests in `test/openclaw-skill-plugin.test.ts` that failed on busy machines now wait for events instead of racing a 150 ms timer.
