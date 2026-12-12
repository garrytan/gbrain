# Un-export proof (Addendum C), adapter file src/core/rust-engine/store-members/part7b-71b.ts
Un-exported listFenceRowGroups and readHeldAccessState, ran test/engine-parity/part7b-71b.test.ts on the Rust arm (base addon). Restored afterwards (git status clean).
```
error: [rust] expect(received).toEqual(expected)
(fail) listFreshExtractionOutcomes carries each row's context, which is how a noise-scrubber outcome reopens [183.95ms]
TypeError: [rust] e.listFenceRowGroups is not a function. (In 'e.listFenceRowGroups()', 'e.listFenceRowGroups' is undefined)
(fail) listFenceRowGroups groups fenced rows per page with their row numbers and whether all are expired, and keeps the cli rows apart [173.86ms]
TypeError: [rust] e.readHeldAccessState is not a function. (In 'e.readHeldAccessState(sourceId, entity)', 'e.readHeldAccessState' is undefined)
(fail) readHeldAccessState reads whether the access state is readable, an exact page rule covers the entity and a folder rule restricts it [169.33ms]
[rust arm] test/engine-parity/part7b-71b.test.ts: 26 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences
error: rust:listFenceRowGroups not reached
(fail) (unnamed) [0.43ms]
(fail) listFreshExtractionOutcomes carries each row's context, which is how a noise-scrubber outcome reopens [183.95ms]
(fail) listFenceRowGroups groups fenced rows per page with their row numbers and whether all are expired, and keeps the cli rows apart [173.86ms]
(fail) readHeldAccessState reads whether the access state is readable, an exact page rule covers the entity and a folder rule restricts it [169.33ms]
(fail) (unnamed) [0.43ms]
 26 pass
 4 fail
```
(the listFreshExtractionOutcomes failure is the known native context gap on the base addon, fixed in 67a3d2d29d)

## Closure members (listExistingPageFacts, listAdmittedPageDateFields un-exported, Rust arm)
```
TypeError: [rust] e.listExistingPageFacts is not a function. (In 'e.listExistingPageFacts(SRC, "people/a")', 'e.listExistingPageFacts' is undefined)
(fail) listExistingPageFacts lists a page's fact rows by row number then id, without a cli row or a struck row that has no row number [293.62ms]
TypeError: [rust] e.listAdmittedPageDateFields is not a function. (In 'e.listAdmittedPageDateFields(refs, scope)', 'e.listAdmittedPageDateFields' is undefined)
(fail) listAdmittedPageDateFields keeps the named live pages the scope admits, and answers a ref listed twice twice [190.82ms]
(fail) (unnamed) [0.25ms]
 0 pass
 3 fail
```

## listSlugHolderSourceIds un-exported, Rust arm
```
TypeError: [rust] e.listSlugHolderSourceIds is not a function. (In 'e.listSlugHolderSourceIds("people/x")', 'e.listSlugHolderSourceIds' is undefined)
(fail) listSlugHolderSourceIds lists the sources holding a live page of the slug, ordered by source id, and not a deleted or other page [289.60ms]
(fail) (unnamed) [0.87ms]
```
