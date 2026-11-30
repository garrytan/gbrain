---
kind: fix
---
On a PGLite brain with an engine shadow that compares writes (gbrain engine shadow), the status, the swap plan and the swap report now say plainly that PGLite write compares are 0 and that PGLite brains cannot pass the write check (criterion 5) until order-safe capture lands. A PGLite brain still builds no write sampler, so saves cost the same as with the shadow off and criterion 5 reads missing (no evidence), never pass, even when the shadow holds a write tally an earlier build saved there. Criterion 5 also lists the write samples that were not compared, by reason.
