# Scope for the C1 cases 2-4 fix PR (owner instructions, Dec 11 2026)
- Cases 2, 3, 4 from /var/tmp/ra/parity-scratch/findings/ (lone surrogate content_hash; frontmatter NaN refused; getPage slug retry): per case, commit failing parity case first, then fix. Never loosen.
- Add failing parity cases for numbers -0, 1e-7 and 1e21 (JS number printing). One Rust js_number copy prints -0 where JS prints 0 and differs on 1e-7 and 1e21. Commit red first, then fix. Never loosen.
- PR body: name both js_number copies with file:line (on the PR head).
- PR body: note that vectors.rs:501 pg_space is ASCII only though its comment says Postgres [[:space:]]. Add a parity case; if it shows a difference, fix it in this PR too.
- Do not push to PR 11467 unless the merge owner asks.
- On origin/master (Dec 12 00:2x UTC): js_number copies at rust/crates/gbrain-store/src/facts.rs:1164 and rust/crates/gbrain-store/src/vectors.rs:433; pg_space at vectors.rs:517 (was :501 on the B2 branch), facts.rs:1090, trust/fingerprint.rs:66. Re-check line numbers at the PR head.
