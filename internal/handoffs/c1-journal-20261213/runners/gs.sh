export GSTACK_HOST=vorflux GSTACK_PREGATE_CI_CARRY=1 GSTACK_CODEX_NO_SANDBOX=1
set -a; . /home/ubuntu/.gstack/install-verdicts/5bb13c37073316986f94e8cc2114694dae484bd5df8bd17c71762fc361d78bd1/9c126ab739e73c702cd9cbd543243a76deaf483360b2ecfd53452d37c5fb72b8.env; set +a
export PATH=/home/ubuntu/.gstack/install-verdicts/5bb13c37073316986f94e8cc2114694dae484bd5df8bd17c71762fc361d78bd1/9c126ab739e73c702cd9cbd543243a76deaf483360b2ecfd53452d37c5fb72b8.launch:$HOME/.claude/skills/gstack/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$PATH
export CARGO_TARGET_DIR=/var/tmp/gstack-ship-target
export DATABASE_URL=postgres://postgres@localhost:55432/gbrain_m049_test
cd /var/tmp/c1/m049
