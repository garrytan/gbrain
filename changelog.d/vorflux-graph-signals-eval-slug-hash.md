**The graph-signals eval now counts real answers instead of scoring every question as a miss.**

### Fixed
- The graph-signals eval test (`test/e2e/graph-signals-eval.test.ts`) now maps each retrieved page back to its raw session id with the same slug map the LongMemEval harness uses. Page slugs carry a hashed session id, so the old prefix strip never matched a gold session, recall@5 read 0 in both arms, and the quality gates passed on no data. On the mini fixture recall@5 now reads 1 in both arms.
- Two new checks fail if the eval scorer ever stops recognizing a gold session's page, or if recall@5 drops to 0 in either arm on the fixture.
