. /var/tmp/gs.sh
for v in $(compgen -v | grep '^OPENAI_API_KEY__' | sort); do [ -n "${!v:-}" ] && export OPENAI_API_KEY="${!v}" && break; done
P=$RUN/p7
gstack-review-dispatch sent --ledger $P/review-ledger.jsonl --role outside-voice --sent $P/outside-voice.prompt.md
gstack-outside-voice run --runner codex-cli --prompt $P/outside-voice.prompt.md --out $P/outside-voice.out --gate review --pass p7 --timeout-ms 2400000 --cwd /code/garrytan/gbrain
echo rc=$?
