/**
 * Measurement 4: Concrete demonstration of schema/contract drift detection
 * in contract-backed digital twins vs naive hand-written mocks.
 *
 * Run: bun run scripts/dtu-spike/run-drift-demo.ts
 */

import { validateGmailThreadResponse, type ContractViolation } from '../../test/dtu/contracts/google-contract.ts';
import { createDefaultGoogleTwinState, startGoogleTwin } from '../../test/dtu/twins/google-twin.ts';

async function main() {
  const twin = startGoogleTwin(createDefaultGoogleTwinState());
  try {
    // Demo A1: Client sends JSON instead of RFC 6749 form-urlencoded to /oauth2/token
    const oauthRes = await fetch(`${twin.origin}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: twin.state.clientId, client_secret: twin.state.clientSecret, refresh_token: twin.state.refreshToken }),
    });
    const oauthBody = await oauthRes.json();

    // Demo A2: Client combines syncToken + timeMin on Calendar v3 events.list
    const calRes = await fetch(`${twin.origin}/calendar/v3/calendars/primary/events?syncToken=cal-sync-v1&timeMin=2026-11-01T00:00:00Z`, {
      headers: { authorization: 'Bearer ya29.twin-active-0' },
    });
    const calBody = await calRes.json();

    // Demo A3: Client omits required personFields on People v1 connections.list
    const peopleRes = await fetch(`${twin.origin}/v1/people/me/connections`, {
      headers: { authorization: 'Bearer ya29.twin-active-0' },
    });
    const peopleBody = await peopleRes.json();

    // Demo B: Fixture drift — parameterized mimeType that NEVER occurs in real Gmail API (google-clients.test.ts:38-44)
    const fixtureViolations: ContractViolation[] = [];
    validateGmailThreadResponse(
      {
        id: 't-drifted',
        messages: [{
          id: 'm-drifted',
          internalDate: '1764000000000',
          payload: {
            mimeType: 'multipart/mixed',
            parts: [{ mimeType: 'text/calendar; charset="UTF-8"; method=REQUEST' }],
          },
        }],
      },
      fixtureViolations,
    );

    console.log(JSON.stringify({
      demoA1_oauthJsonRejected: { status: oauthRes.status, error: oauthBody, violations: twin.requests[0]?.contractViolations },
      demoA2_calendarMutexRejected: { status: calRes.status, error: calBody, violations: twin.requests[1]?.contractViolations },
      demoA3_peopleMissingFieldsRejected: { status: peopleRes.status, error: peopleBody, violations: twin.requests[2]?.contractViolations },
      demoB_driftedGmailFixtureCaught: { violationCount: fixtureViolations.length, violations: fixtureViolations },
    }, null, 2));
  } finally {
    twin.stop();
  }
}

await main();
