import { describe, test, expect } from 'bun:test';
import { parseLoopsJson } from '../src/core/google/loops-extract.ts';

describe('parseLoopsJson — decision counterparty', () => {
  test('decisions_pending keeps counterparty name and lowercased email', () => {
    const r = parseLoopsJson(
      JSON.stringify({
        commitments: [],
        decisions_pending: [
          {
            text: 'Pick a kickoff week',
            counterparty_name: 'Alice Example',
            counterparty_email: 'Alice@Example.com',
            quote: 'Which week works?',
          },
          { text: 'Choose a venue', quote: 'Which venue?' },
        ],
      }),
    );
    expect(r).not.toBeNull();
    expect(r!.decisions_pending[0].counterparty_name).toBe('Alice Example');
    expect(r!.decisions_pending[0].counterparty_email).toBe('alice@example.com');
    expect(r!.decisions_pending[1].counterparty_email).toBe('');
  });
});
