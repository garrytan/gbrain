# RULE1 recall follow-up — independent nearest proof and authorized broad pins

## Outcome

This follow-up corrects the remaining own F22/23 slot candidate bytes and refreshes only the four authorized own-part7 broad expected literals:

- F22/F23 `listSlotRows` now has master `f.source != ALL($2::text[])` and the candidate `f.dimension = ANY($8::text[])` bound to the unique requested dimensions.
- Broad `facts-rest-sites-sql-pin` expectations for F22, F23, G26 and G27 now match the current master-candidate SQL and bind order. No I pool or held H ANN literal was refreshed.
- The independent master pin has three separate cases: slot, cue, and nearest. Nearest checks the retained prerequisite ANN wrapper independently from the master-required `f.value` projection.

## Exact equality

Compared against `d4ea2d097a:src/core/search/fact-relevance.ts`:

- Slot candidate SQL and binds match master: scoped slot arrays at `$3–$5`, bounded source/entity arrays at `$6–$7`, dimensions at `$8`, plus the source exclusion in the candidate CTE.
- Cue candidate SQL and binds match master: regex/pairs/sources/entities/depth at `$3–$8` after the shared pool parameters.
- Nearest keeps the current prerequisite-owned inner distance / outer `distance, id` ANN wrapper; both inner and outer projections include master `f.value`.

The complete broad statements retain prerequisite-owned shared pool-policy rendering, so equality is asserted for the owned master candidate portion and its binds, rather than claiming byte equality for held I/H policy/ANN behavior.

## Independent nearest fail-first / green / revert

| Stage | Command | Result |
|---|---|---|
| Pre-port source revert | temporarily restored `src/core/engine-sql/facts-recall.ts` from verified pre-port `1a32f59bf0`, ran `bun test test/facts-recall-master-candidate-pin.test.ts`, then restored current source | RED: nearest independently fails because both projections omit `f.value`. The same command also confirms slot/cue CTE absence. `/var/tmp/part7-recall-nearest-revert-red.log` |
| Restored source | `bun test test/facts-recall-master-candidate-pin.test.ts` | GREEN: 3 pass / 0 fail, with nearest now a separate test. `/var/tmp/part7-recall-followup-green.log` |

## Broad-pin validation

`bun test test/facts-rest-sites-sql-pin.test.ts --test-name-pattern 'listSlotRows|listCallOffCueFacts'` is green: 4 pass / 0 fail (59 filtered):

- F22 listSlotRows one source
- F23 listSlotRows remote/trust-floor/two-source
- G26 listCallOffCueFacts one source
- G27 listCallOffCueFacts remote/trust-floor/two-source

The full suite is intentionally still red only for the held I pool and H ANN cases: 54 pass / 9 fail. `/var/tmp/part7-recall-broad-authorized-green.log` and `/var/tmp/part7-recall-broad-held.log`

No broad I/H/prerequisite expectations changed.

## Commit

`1cc7f384541af77acd0b9c8d38cdb244749fb658` — `Pin master recall candidate SQL`
