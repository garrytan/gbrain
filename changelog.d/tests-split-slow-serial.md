**No serial test file comes near its 300-second limit anymore.**

### Tests
- `test/agent-journey-upgrade.serial.test.ts` was stopped at 300 seconds in a full run although every test that ran had passed. It is now three files. The other serial files that took 200 seconds or more in a full run are split the same way: the agent journeys, enforced member mode, the BrainBench poisoning probes, embedding recovery, `gbrain migrate` with takes, and `gbrain reinit-pglite`.
- Every case still runs, with the same assertions.
- Journeys that only need an existing brain set it up without the first-run memory check of `gbrain init`, which creates and queries a second brain. That check keeps its own tests.
