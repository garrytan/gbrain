## Status

BLOCKED. This is a local PR-body draft, not a published PR. No /ship, CI dispatch, cross-model review or merge clearance is claimed.

## Named losses

- **People promotion receipt health:** Option (b), authorized by EMBER-parts89-94-receipt-path-b, removes the doctor receipt member change from 9.4. The doctor check matches master byte-for-byte. Rust refuses the reference raw read with `engine_capability_missing`; the doctor registry reports health unknown. PGLite reports healthy, empty receipts. The **unknown versus healthy, empty receipts byte difference remains open**. Neither matching doctor bytes nor matching reference refusal bytes is proved.
  - 9.4 remains **HELD at its pushed head**. Land the 5b-07 receipt sub-slice **before 9.4 or in the same landing slot, never after 9.4**.
  - Ember main routes the receipt sub-slice to the 5b lane. This session does not start option (a) or edit lifecycle files owned by 5.1a and 5.1e.
  - The seven held repair/doctor positives remain open. Receipt removal does not clear them.
  - The duplicate `insertPinnedQuestion` property in `src/core/rust-engine/owner-ipc/typed-member-classes.ts` causes TS1117. It remains open on held 9.4; no code edit is authorized while the head is held.
  - The receipt-specific dated engineering pin and appended receipt tests move out of 9.4. A nondated refusal-to-unknown safety assertion remains. This assertion is not byte parity or landing clearance.
- **Owned-content recovery:** Rust returns empty only for proven-empty reads. Potentially populated `listOwnedContentRows` reads refuse `engine_capability_missing` rather than invent empty results. SQL returns real owned-content rows. This is a named loss, not positive parity.
  - Owner: part 5 recovery owner.
  - Follow-up: preserve SQL NULL versus JSON null recovery presence and implement one coherent source/receipt/owner/work snapshot; prove populated three-engine parity and remove the pin.
  - Engineering-only pin: `test/fixtures/rust-loss-pins/owned-content.json`.
  - Expires: end of December 15, 2026 PST (`2026-12-16T07:59:59.999Z`). No auto-extension.

The remaining owned-content pin changes no gate, E1–E3 threshold or shadow override. No pin clears a doctor byte difference or authorizes landing.

## Measured source scope

Pinned master: `05ec8436a9bde6ae72a18e6aea8e06f931b1a721`. Pushed 9.4: `4dd0af4b641e6d70fbe682122a923d971d47fa2c`.

Reproduced script: `/code/.plans/parts89-hub-attribution.mjs`. Canonical 9.1–9.4 ownership is +6,538/−1,083 = 7,621 changed source lines, including +95/−65 shared-hub atoms. Conservatively charging all post-8.7 residual and mixed-current lines gives +6,547/−1,085 = 7,632, 7,368 below the nominal 15K cap.

Inherited part 5 is separately +59,465/−12,176. Another +8,412/−916 is proved inherited through 8.7, but its exact part 5/6/7/8 owner remains unresolved. Mixed-owner lines remain separately accounted. The complete master source diff is +99,313/−27,643 = 126,956 lines. This is not a sub-15K master PR; accepted prerequisite landing still gates the final source comparison.

Receipt removal measured separately against c600: +5/−49 source lines across 11 files. Doctor source matches master; lifecycle files remain unchanged.

## Testing

- The unchanged `test/init-rust.test.ts` passes on 8.2 with a source-matching required addon. No flag implementation change was necessary.
- The non-Rust init parser and error strings match pinned master byte-for-byte.
- Populated nudge tests fail first for explicit NULL and omitted/undefined sources. The typed adapters now return safe empty results for absent sources on all three engines. Named-source controls and ordering remain populated.
- Full TypeScript and per-cut guard verification remain incomplete. Parallel compile processes received SIGKILL; native build verification now runs serially.
- Source cap remains provisional until accepted parts 5–7 land. No part 5 head was merged.
