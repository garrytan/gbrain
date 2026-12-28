/**
 * Lane H1a (Tier 1): the deterministic keyless agent journey, end to end.
 *
 * An agent with no provider keys, no TTY, and stdin either closed
 * (`</dev/null`) or an open pipe that never writes, drives the real CLI and
 * real stdio MCP sessions under hard timeouts:
 *
 *   init --pglite --no-embedding --json   one document carrying the first-run decision bundle
 *   doctor --json                          day zero: 0 WARN/FAIL, health >= 90, capped_by
 *   import <dir> --no-embed --json         3 pages, one document
 *   doctor --remediate (no authorization)  exit 3, consent payload, nothing mutated
 *                                          (also on a pending-migration brain: schema version unchanged)
 *   the user agrees → the fix argv verbatim → remediation runs, migrations apply after consent
 *   serve --surface verbs                  remember/recall with no degraded notice (keyless on purpose);
 *                                          a brain missing the key it is configured to use gets the
 *                                          degraded notice as a separate prefixed block +
 *                                          _meta.gbrain_notices, caller mistake → one-block
 *                                          envelope whose fix runs; a second serve on the locked brain
 *                                          completes the handshake in status-only mode naming the owner
 *   serve --surface full                   search with no degraded notice (with one on the missing-key
 *                                          brain), list_pages caller mistake → fix
 *   doctor --json                          health >= 90 with capped_by
 *
 * Machine timings (init, initialize, first remember, first recall) are printed
 * and written to .context/agent-journey-timings.json for Lane I.
 *
 * Existing lane tests cover the pieces in isolation (cli-json-guard D2 init,
 * doctor-day-zero E2, doctor-remediate-consent C1, observational-startup A4,
 * mcp-notice-channels F3, serve-status-mode F4); this file proves they compose
 * into one working journey through the real binary. Wire goldens:
 * test/fixtures/agent-contract/v1/journey/ (transcripts in AGENT_OPERATOR_v1.md).
 *
 * Serial: real subprocesses and PGLite datastores in temp homes. The journey is split across four serial files so
 * each stays well under the serial runner's per-file cap (GST-3002): this file runs the CLI journey with stdin
 * </dev/null, test/agent-journey-silent-stdin.serial.test.ts with an open silent pipe (both from
 * test/helpers/agent-journey-h1a.ts), test/agent-journey-mcp.serial.test.ts the MCP journey and its timings, and
 * test/agent-journey-missing-brain.serial.test.ts the H2 missing-brain journey.
 */
import { defineCliJourney } from './helpers/agent-journey-h1a.ts';

defineCliJourney('devnull');
