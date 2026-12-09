#!/usr/bin/env python3
"""Run local build/test tools without inherited credentials or brain settings."""
import os, pathlib, subprocess, sys
root=pathlib.Path(sys.argv[1]).resolve()
allowed={'PATH':os.environ['PATH'],'HOME':'/var/tmp/part6-home','TMPDIR':'/var/tmp','LANG':'en_US.UTF-8','LC_ALL':'en_US.UTF-8','CARGO_HOME':'/home/ubuntu/.cargo','RUSTUP_HOME':'/home/ubuntu/.rustup','CARGO_BUILD_JOBS':'4','DATABASE_URL':'postgresql://ubuntu@127.0.0.1:5499/gbrain_test','GBRAIN_TEST_ALLOW_DATABASE_URL':'1','GBRAIN_TEST_RUST_ARM':'1','GBRAIN_TEST_RUST_ADDON_REQUIRED':'1','GBRAIN_TEST_DISABLE_REDACTION':'1','GBRAIN_TEST_RUST_ENGINE_ADDON':str(root/'rust/target/addon/gbrain_engine.linux-x64-glibc.node')}
raise SystemExit(subprocess.run(sys.argv[2:],cwd=root,env=allowed).returncode)
