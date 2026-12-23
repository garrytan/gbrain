**The tests for memory, facts and the doctor now fail when those parts break.**

### For contributors
- 27 test files about recall, facts, takes and the doctor had a check that stayed green while the code behind it was broken, or one that never ran that code. The checks now fail on that break, or are gone where another test already catches it.
- `extract-facts-guard-rollup.test.ts` moved into `extract-facts-phase.test.ts`, where it runs on a real database.
- Take dates given as a year alone still stop the doctor's count of abandoned takes (#13491). A test marked as a known failure now shows it.
