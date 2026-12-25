**The stdin inactivity-reset test keeps its timing margins wide enough for a loaded runner.**

### Fixed
- `test/interaction.test.ts` wrote a chunk every 50 ms against a 120 ms inactivity deadline; a 70 ms event-loop stall on a busy runner made the reader time out and the test fail. Chunks now arrive every 150 ms against a 1000 ms deadline while the total (1.2 s) still exceeds it, so the test still proves inactivity resets on every chunk.
