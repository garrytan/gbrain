**`gbrain whoami` on a Rust-engine brain reports whether the brain is shared, as it does on PGLite and Postgres.**

### Fixed
- On a Rust-engine brain, `gbrain whoami --json` printed `"shared": null` because the shared check ran raw SQL, which the Rust store refuses. Every engine now answers it through one typed read (`hasNonOwnerAccessHolder`): the brain is shared when an enabled member other than the owner exists, or a live access token or sign-in app is bound to another member. The Rust store reads its member, token and app records directly. PGLite and Postgres run the same statement as before, so their output does not change.
- A Rust-engine brain seeded from PGLite or Postgres now keeps which member each sign-in app belongs to. Before, the seed dropped that binding, so the copied brain could report `"shared": false` and list a bound app as unbound. A brain seeded by an older build keeps its apps unbound until it is seeded again.
