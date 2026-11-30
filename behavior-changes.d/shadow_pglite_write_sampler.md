---
kind: fix
---
On a PGLite brain with an engine shadow that compares writes (gbrain engine shadow), each sampled page or link write is now counted uncomparable as pglite_sampling_off instead of the write check reading capability_missing. Nothing is read before the write and nothing is held, so saves run exactly as with the shadow off. PGLite write compares are 0; PGLite brains cannot pass the write check (criterion 5) until order-safe capture lands. Criterion 5 now reads 0 of 1000 comparable write comparisons on PGLite, and the swap report lists the uncompared samples by reason.
