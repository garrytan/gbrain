# Port of a2-final-env.sh: a2 addon, bun on PATH, per-worktree cargo target.
export PATH=$HOME/.bun/bin:$HOME/.cargo/bin:$PATH
export GBRAIN_RUST_ENGINE_ADDON=/var/tmp/m3/a2/rust/target/addon/gbrain_engine.linux-x64-glibc.node
export GBRAIN_TEST_RUST_ENGINE_ADDON=$GBRAIN_RUST_ENGINE_ADDON GBRAIN_TEST_REQUIRE_RUST_ADDON=1
export CARGO_TARGET_DIR=/var/tmp/m3/a2/rust/target CARGO_PROFILE_TEST_DEBUG=0
