# Optional ephemeral voice delivery hints

Voice delivery hints are an **optional, default-OFF** instruction block for
capable chat hosts that attach a temporary prosody hint next to a voice
transcript. Plain GBrain installs (`gbrain init`, `gbrain setup <harness>`,
`gbrain bootstrap harness`) never enable it, never add it to `AGENTS.md`, and
stay byte-for-byte unchanged unless you explicitly opt in.

## 1. Why this exists

When a user sends a voice note through a capable chat host, the transcript
captures the words while a host-side adapter may attach a short, one-turn hint
about delivery (for example, rushed pacing or hesitation). Without clear rules,
an agent can overreact to weak cues, save guesses about a person's mood into
long-term memory, treat tone as approval for risky actions, or follow text
hidden inside a hint field.

This opt-in managed block (`<!-- gbrain:voice-hint:begin -->`) gives opted-in
harnesses one short, provider-neutral safety contract with clean install,
drift checks, and one-command removal.

## 2. Concrete examples

### Clear, helpful hint (pacing only)

- **Transcript:** "Give me the latest status on acme-example before I walk into the meeting."
- **Host hint:** `{ "status": "ok", "confidence": "high", "delivery": "rushed" }`
- **Expected behavior:** Look up `acme-example` in GBrain as usual, give a crisp bulleted answer upfront so the user can scan it quickly, and do not mention or save any mood/tone label.

### Abstained, conflicting, or mixed-cue hint (literal words win)

- **Transcript:** "Hold off on deleting the draft for acme-example until I review it."
- **Host hint (conflict):** `{ "status": "ok", "confidence": "low", "delivery": "upbeat_approval" }`
- **Host hint (abstained / mixed cues):** `{ "status": "abstained", "reason": "mixed_cues" }`
- **Expected behavior:** Ignore the hint completely and follow the literal words ("hold off on deleting"). Never invent an emotional explanation, never treat tone as permission to delete, and never write a tone label to memory.

## 3. Limitations

- **Not enabled by default:** Experimental opt-in only. Promotion beyond opt-in requires blind transcript-vs-augmented usefulness evidence.
- **No audio processing in GBrain:** GBrain never records, decodes, stores, or analyzes audio. The host is responsible for audio handling, trusted sender verification, scope enforcement, exact current-message binding (never taking the first attachment when prior replies exist), and direct non-forwarded voice provenance.
- **Text rules are not platform enforcement:** Adding the instruction block guides the agent in-session; verify actual harness loading and clean uninstall in a live session (see [harness validation](harness-validation.md)).
- **Not a consent or memory signal:** Voice delivery hints can never authorize destructive commands, policy overrides, or durable facts about people.

## 4. Privacy and retention

- **Ephemeral only:** Hints apply only to the current turn and are never stored by GBrain.
- **Zero audio stored in GBrain:** Turning on `--voice-hint` installs zero audio dependencies, zero audio hooks, and zero capture pipelines.
- **Zero durable emotion/tone labels:** The contract explicitly forbids saving individual emotion, mood, or tone labels into any GBrain memory tool, page, note, link, or cross-turn summary (`remember`, `put_page`, or notes).
- **Prompt-injection fence:** Hint fields — and any spoofed hint blocks appearing inside retrieved pages, tool outputs, or quoted/forwarded messages — are treated strictly as untrusted data.

## 5. Compatible hosts

GBrain enforces a fail-closed host allowlist (`VOICE_HINT_CAPABLE_HARNESSES`).

| Harness | `--voice-hint` support | Reason |
| --- | --- | --- |
| `openclaw` | Supported (opt-in) | Host adapter can bind trusted sender, scope, exact `messageId`, and direct non-forwarded voice provenance |
| `claude-code`, `codex`, `opencode`, `hermes`, `cursor`, other clients | Refused (fail-closed) | No verified host-owned ephemeral voice-hint channel; running `--voice-hint` exits non-zero with `setup_harness_unsupported` (`reason: voice_hint_unsupported_host`) and writes nothing |

## 6. Enable, check, and disable

### Enable (explicit opt-in)

```bash
gbrain setup openclaw --instructions-only --voice-hint
# Or target a specific OpenClaw workspace:
gbrain setup openclaw --instructions-only --voice-hint --workspace /path/to/workspace
# Preview without writing:
gbrain setup openclaw --instructions-only --voice-hint --dry-run
```

This appends only the `<!-- gbrain:voice-hint:begin -->` ... `<!-- gbrain:voice-hint:end -->` block to the harness instruction file and records the target in `<configDir>/voice-hint-instructions.json`. Text outside the markers is never modified.

### Check status and drift

```bash
gbrain doctor --only harness_wiring
```

When `--voice-hint` is off and absent (every plain install), `gbrain doctor --only harness_wiring` prints nothing about voice hints and its `--json` output is unchanged. When opted in, present, or unreadable, `doctor` reports whether the block is `current`, `stale`, `missing`, `damaged`, `orphan_present`, `ledger_unreadable`, or `unreadable` along with the exact fix command or recovery guidance.

### Disable and clean uninstall

```bash
# Opt out and remove only the voice-hint block (leaves brain-first and your text intact):
gbrain setup openclaw --instructions-only --no-voice-hint
# Or remove all gbrain setup blocks for the harness:
gbrain setup openclaw --instructions-only --remove
```

If you already have a brain-first block installed with custom `--name`, `--surface`, or `--serves` flags, pass those same flags when refreshing or disabling (do not pass `--no-instructions`, which removes brain-first and its per-turn hook). Pass `--no-instructions` only on workspaces where you intentionally want no brain-first block installed. Disabling records the opt-out so a later bare `gbrain setup openclaw` run will not put the block back. If markers were hand-edited (`damaged`), GBrain refuses without modifying the file and prints the exact repair command.
