. /var/tmp/gs.sh
for v in $(compgen -v | grep '^OPENAI_API_KEY__' | sort); do [ -n "${!v:-}" ] && export OPENAI_API_KEY="${!v}" && break; done
P1=$RUN/p2
gstack-outside-voice run --runner codex-cli --prompt $P1/briefs/outside-voice.prompt.md --out $P1/outside-voice.out --gate review --pass p2 --timeout-ms 2400000 --cwd /code/garrytan/gbrain
